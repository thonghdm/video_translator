/**
 * SubTrans Extension — Điểm vào nạp lười của hệ thống Nghe & Dịch trực tiếp (asrMain.ts)
 *
 * Chỉ được nạp qua `import("./asr/asrMain")` khi người dùng chủ động bấm nút "🎧 Nghe & dịch".
 * Điều phối kết hợp:
 * - Thu âm Hybrid: ưu tiên bắt trực tiếp `<video>` (`audioTap.ts`), tự chuyển sang `chrome.tabCapture`
 *   khi video phát từ CDN khác domain không có CORS hoặc bị câm do MSE nhiễm bẩn.
 * - Nhận diện giọng nói kép:
 *   1) Cloud siêu tốc (`Groq Whisper` / `Gemini Audio`) — đa ngôn ngữ, không tải model nặng.
 *   2) Whisper cục bộ trên trình duyệt (`WebGPU` / `WASM` qua `bridge.ts`) — miễn phí 100%, không cần key.
 * - Quản lý vòng đời an toàn: khóa 1 tab (`asr.claim`/`asr.yield`), tự nghỉ khi ẩn tab > 30s,
 *   tự dừng giải phóng tài nguyên khi pause/ẩn tab > 5 phút.
 */

import type { Settings } from "../../shared/settings";
import type { AsrUiState, B2C } from "../../shared/messages";
import type { BackgroundPort } from "../port";
import { newReqId } from "../port";
import type { OverlayStore, AsrOverlayView } from "../overlay/store";
import { verifyElementTapSafe, getOrCreateGraph, type AudioChunk } from "./audioTap";
import { AsrSubtitleSource } from "./asrSource";
import { createAsrHostBridge, type AsrHostBridge } from "./bridge";
import { SpeechSegmenter, type SpeechSegment } from "../../asr/segmenter";
import { encodeWav16kBase64, pcm16Base64ToFloat32 } from "../../asr/wav";
import { dedupeBoundaryOverlap, isAsrHallucination } from "../../asr/filter";
import { pickLocalWhisperModel } from "../../asr/models";
import { fnv1a32 } from "../../shared/hash";

export const HIDDEN_PAUSE_DELAY_MS = 30_000;
export const IDLE_STOP_TIMEOUT_MS = 5 * 60_000;
const MAX_CLOUD_QUEUE = 3;
const MAX_PREBUFFER_CLOUD_QUEUE = 12;
const PREBUFFER_PROBE_TIMEOUT_MS = 3200;

function resolvePrebufferCandidates(video: HTMLVideoElement): {
  primaryUrl: string;
  hlsUrls: string[];
} {
  let rawSrc = (video.currentSrc || video.getAttribute("src") || "").trim();
  if (!rawSrc) {
    const srcEl = video.querySelector?.("source[src]");
    rawSrc = (srcEl?.getAttribute("src") || "").trim();
  }

  let primaryUrl = "";
  if (
    rawSrc &&
    !rawSrc.startsWith("blob:") &&
    !rawSrc.startsWith("data:") &&
    !rawSrc.startsWith("mediastream:")
  ) {
    try {
      const resolved = new URL(rawSrc, location.href);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        primaryUrl = resolved.href;
      }
    } catch {
      // Ignored
    }
  }

  const hlsUrls: string[] = [];
  if (primaryUrl && /\.m3u8(\?|#|$)/i.test(primaryUrl)) {
    hlsUrls.push(primaryUrl);
  }

  // Nếu trang dùng HLS qua blob: MSE -> tìm URL .m3u8 mới nhất trong Resource Timing API
  if ((!primaryUrl || rawSrc.startsWith("blob:")) && typeof performance?.getEntriesByType === "function") {
    try {
      const entries = performance.getEntriesByType("resource") as Array<{ name?: string }>;
      for (let i = entries.length - 1; i >= 0 && hlsUrls.length < 4; i--) {
        const name = entries[i]?.name || "";
        if (/^https?:\/\//i.test(name) && /\.m3u8(\?|#|$)/i.test(name) && !hlsUrls.includes(name)) {
          hlsUrls.push(name);
        }
      }
    } catch {
      // Ignored
    }
  }

  return {
    primaryUrl: primaryUrl || hlsUrls[0] || "",
    hlsUrls,
  };
}

export interface StartLiveAsrParams {
  video: HTMLVideoElement;
  port: BackgroundPort;
  store: OverlayStore;
  getSettings: () => Settings;
  platform: "youtube" | "web";
  forceTabCapture?: boolean;
  explicitStreamId?: string;
  createBridge?: typeof createAsrHostBridge;
  onAttachSource: (source: AsrSubtitleSource) => void;
  onStopped: () => void;
}

export interface LiveAsrHandle {
  readonly source: AsrSubtitleSource;
  onSettingsChanged(next: Settings): void;
  setOutputMuted(muted: boolean): void;
  stop(silent?: boolean): void;
}

function deriveVideoKey(video: HTMLVideoElement): string {
  const raw = video.currentSrc || video.getAttribute("src") || location.href;
  try {
    const u = new URL(raw, location.href);
    // Bỏ token tạm thời trên query để giữ ổn định trong phiên
    return fnv1a32(`${location.hostname}${u.pathname}`);
  } catch {
    return fnv1a32(`${location.hostname}${location.pathname}`);
  }
}

export async function startLiveAsr(params: StartLiveAsrParams): Promise<LiveAsrHandle | null> {
  const {
    video,
    port,
    store,
    getSettings,
    platform,
    forceTabCapture = false,
    explicitStreamId,
    createBridge = createAsrHostBridge,
    onAttachSource,
    onStopped,
  } = params;

  const settings = getSettings();
  // Tối ưu độ trễ thấp cho phụ đề trực tiếp: chốt câu sau 300ms nghỉ, cắt mềm ở [3.0s..4.5s]
  const segmenter = new SpeechSegmenter({
    silenceCloseMs: 300,
    softSplitSec: 3.0,
    hardSplitSec: 4.5,
    overlapSec: 0.25,
  });
  const source = new AsrSubtitleSource({
    platform,
    videoId: deriveVideoKey(video),
    title: document.title ? `🎧 ${document.title}` : "🎧 Phụ đề trực tiếp",
    initialLang: settings.asr.sourceLang,
  });

  let stopped = false;
  let generation = 1;
  let stopAudioCapture: (() => void) | null = null;
  let captureModeUsed: "element" | "tab" | "prebuffer" = "element";
  let activeElementGraph: ReturnType<typeof getOrCreateGraph> | null = null;
  let outputMuted = Boolean(settings.asr.muteOutputWhileAsr);
  let savedVideoMutedBeforePrebuffer: boolean | null = null;
  let lastReportedBufferedSec = -1;
  let hostBridge: AsrHostBridge | null = null;
  let backendLabel = "";
  let perfTier: "ok" | "slow" = "ok";
  let droppedCount = 0;
  let hiddenPauseTimer: ReturnType<typeof setTimeout> | null = null;
  let idleStopTimer: ReturnType<typeof setTimeout> | null = null;
  let pausedForHidden = false;
  let localQueueDepth = 0;

  // Trạng thái Cloud ASR
  let useLocalEngine = settings.asr.provider === "local";
  let lastCloudText = "";
  const cloudQueue: Array<{ seg: SpeechSegment; gen: number }> = [];
  let cloudActiveWorkers = 0;
  const activeCloudReqIds = new Set<string>();

  const updateAsrView = (patch: Partial<AsrOverlayView>) => {
    if (stopped) return;
    const prev = store.getState().asr;
    store.setState({
      asr: {
        ...prev,
        ...patch,
      },
    });
  };

  const computeSpeedNote = (): string | undefined => {
    if (video.playbackRate > 1.25) {
      return `Tốc độ ${video.playbackRate}× > 1.25×, độ chính xác nghe có thể giảm`;
    }
    if (perfTier === "slow") {
      return "Máy hơi chậm, phụ đề có thể trễ nhẹ";
    }
    return undefined;
  };

  // Kiểm tra nhanh xem Background có sẵn key Cloud ASR không khi provider = "auto"
  if (settings.asr.provider === "auto") {
    try {
      const status = (await chrome.runtime.sendMessage({ type: "status" })) as {
        ok?: boolean;
        cloudAsrReady?: boolean;
      };
      if (!status?.cloudAsrReady) {
        useLocalEngine = true;
      }
    } catch {
      useLocalEngine = true;
    }
  }

  // Nếu dùng Whisper cục bộ lần đầu mà người dùng chưa xác nhận tải model từ huggingface.co -> hỏi xác nhận
  if (useLocalEngine && !settings.asr.modelConsentAccepted) {
    const estSpec = pickLocalWhisperModel("webgpu", settings.asr.localModel, settings.asr.sourceLang);
    updateAsrView({
      state: "confirm",
      confirmApproxMb: estSpec.approxDownloadMb,
      note: `Tải model ${estSpec.label} (~${estSpec.approxDownloadMb} MB) từ huggingface.co lần đầu (lưu đệm trên máy, lần sau dùng ngay). Hoặc nhập Groq/Gemini API key trong Popup để dùng Cloud không cần tải.`,
    });
    source.dispose();
    return null;
  }

  const cleanupTimers = () => {
    if (hiddenPauseTimer) {
      clearTimeout(hiddenPauseTimer);
      hiddenPauseTimer = null;
    }
    if (idleStopTimer) {
      clearTimeout(idleStopTimer);
      idleStopTimer = null;
    }
  };

  // Chiếm khóa 1 tab trên Service Worker
  port.send({ type: "asr.claim" });

  // Lắng nghe thông điệp chủ động từ Background (asr.yield, asr.tabCapture.*, asr.prebuffer.*)
  let tabChunkStartMedia: number | null = null;
  const updateBufferedAhead = (bufferedUntil: number) => {
    const ahead = Math.max(0, Math.round(bufferedUntil - (video.currentTime || 0)));
    if (ahead !== lastReportedBufferedSec) {
      lastReportedBufferedSec = ahead;
      updateAsrView({ bufferedAheadSec: ahead });
    }
  };

  const offPush = port.onPushMessage((msg: B2C) => {
    if (stopped) return;
    if (msg.type === "asr.yield") {
      store.flashToast("Đã dừng nghe ở tab này vì bạn vừa bật Nghe & Dịch ở tab khác");
      stopAll(true);
      return;
    }
    if (msg.type === "asr.tabCapture.stopped") {
      store.flashToast(msg.reason || "Đã dừng thu âm tab");
      stopAll(true);
      return;
    }
    if (msg.type === "asr.prebuffer.progress" && captureModeUsed === "prebuffer") {
      if (msg.gen === generation) updateBufferedAhead(msg.bufferedUntil);
      return;
    }
    if (msg.type === "asr.prebuffer.segment" && captureModeUsed === "prebuffer") {
      if (pausedForHidden || msg.gen !== generation) return;
      updateBufferedAhead(msg.bufferedUntil);
      const samples = pcm16Base64ToFloat32(msg.pcmBase64);
      if (samples.length === 0) return;
      dispatchSegment(
        {
          samples,
          startMedia: msg.startMedia,
          endMedia: msg.endMedia,
          rms: msg.rms,
          hasLeadingOverlap: msg.hasLeadingOverlap,
        },
        msg.gen
      );
      return;
    }
    if (msg.type === "asr.prebuffer.ended" && captureModeUsed === "prebuffer") {
      if (msg.error && !stopped) {
        // Nếu tải trước bị gián đoạn giữa chừng (vd link hết hạn/CDN đổi chính sách) -> lùi êm sang thu âm trực tiếp
        void startCapture(false, undefined, true).then((ok) => {
          if (!ok && !stopped) stopAll(true);
        });
      }
      return;
    }
    if (msg.type === "asr.tabCapture.chunk" && captureModeUsed === "tab") {
      if (pausedForHidden || video.paused || video.ended) {
        tabChunkStartMedia = null;
        return;
      }
      const samples = pcm16Base64ToFloat32(msg.pcmBase64);
      if (samples.length === 0) return;
      const nowTime = video.currentTime;
      const estSpan = (samples.length / 16000) * Math.max(0.25, video.playbackRate || 1);
      const startMedia =
        tabChunkStartMedia !== null && nowTime >= tabChunkStartMedia
          ? tabChunkStartMedia
          : Math.max(0, nowTime - estSpan);
      const endMedia = Math.max(startMedia, nowTime);
      tabChunkStartMedia = nowTime;

      handleAudioChunk({
        samples,
        mediaTime: startMedia,
        endMediaTime: endMedia,
        rms: msg.rms,
      });
    }
  });

  const handleAudioChunk = (chunk: AudioChunk) => {
    if (stopped || pausedForHidden) return;
    const segments = segmenter.push(chunk.samples, chunk.mediaTime, chunk.endMediaTime);
    for (const seg of segments) {
      dispatchSegment(seg, generation);
    }
  };

  const dispatchSegment = (seg: SpeechSegment, gen: number) => {
    if (stopped || gen !== generation) return;
    if (useLocalEngine) {
      localQueueDepth++;
      hostBridge?.send({
        t: "segment",
        samples: seg.samples,
        startMedia: seg.startMedia,
        endMedia: seg.endMedia,
        rms: seg.rms,
        hasLeadingOverlap: seg.hasLeadingOverlap,
        gen,
        prebuffer: captureModeUsed === "prebuffer",
      });
      return;
    }

    // Nhánh Cloud ASR (Groq Whisper / Gemini Audio)
    const maxCap = captureModeUsed === "prebuffer" ? MAX_PREBUFFER_CLOUD_QUEUE : MAX_CLOUD_QUEUE;
    if (cloudQueue.length >= maxCap) {
      cloudQueue.shift();
      droppedCount++;
      updateAsrView({ dropped: droppedCount });
    }
    cloudQueue.push({ seg, gen });
    void pumpCloudQueue();
  };

  const findPrevCueTextBefore = (startMedia: number): string => {
    const cues = source.getCues();
    let best = lastCloudText;
    let bestTime = -1;
    for (const c of cues) {
      if (c.start < startMedia && c.start >= bestTime) {
        bestTime = c.start;
        best = c.text;
      }
    }
    return best;
  };

  const pumpCloudQueue = async (): Promise<void> => {
    if (stopped) return;
    const maxWorkers = captureModeUsed === "prebuffer" ? 2 : 1;
    while (cloudActiveWorkers < maxWorkers && cloudQueue.length > 0 && !stopped) {
      void runCloudWorker();
    }
  };

  const runCloudWorker = async (): Promise<void> => {
    if (cloudActiveWorkers >= (captureModeUsed === "prebuffer" ? 2 : 1) || stopped) return;
    cloudActiveWorkers++;
    try {
      while (cloudQueue.length > 0 && !stopped) {
        const item = cloudQueue.shift()!;
        if (item.gen !== generation) continue;

        const curSettings = getSettings();
        const wavBase64 = encodeWav16kBase64(item.seg.samples);
        const reqId = newReqId();
        activeCloudReqIds.add(reqId);

        let res: Extract<B2C, { type: "asr.transcribe.result" }>;
        try {
          const cloudProvider =
            curSettings.asr.provider === "groq"
              ? "groq"
              : curSettings.asr.provider === "gemini"
              ? "gemini"
              : "auto";
          res = await port.request<Extract<B2C, { type: "asr.transcribe.result" }>>({
            type: "asr.transcribe",
            reqId,
            wavBase64,
            lang: curSettings.asr.sourceLang,
            provider: cloudProvider,
            promptHint: findPrevCueTextBefore(item.seg.startMedia),
          });
        } catch {
          continue;
        } finally {
          activeCloudReqIds.delete(reqId);
        }

        if (stopped || item.gen !== generation) continue;

        if (!res.ok) {
          if (res.error?.kind === "disabled") {
            updateAsrView({
              state: "error",
              note: res.error.message,
            });
            store.flashToast(res.error.message, 3500);
            stopAll(true);
            return;
          }
          if (res.error?.kind === "blocked") {
            updateAsrView({
              note: res.error.message || "Cloud ASR tạm giới hạn tốc độ, đang chờ...",
            });
          }
          continue;
        }

        const providerName = res.providerUsed === "groq" ? "Groq Whisper" : "Gemini Audio";
        if (backendLabel !== providerName) {
          backendLabel = providerName;
          updateAsrView({
            state: "listening",
            backend: backendLabel,
            note: computeSpeedNote(),
          });
        }

        const segStart = item.seg.startMedia;
        const segEnd = item.seg.endMedia;
        const audioDur = Math.max(0.1, item.seg.samples.length / 16000);
        const scale = Math.max(0.2, segEnd - segStart) / audioDur;

        const mapped: Array<{ start: number; end: number; text: string }> = [];
        const rawSegs = res.segments && res.segments.length > 0 ? res.segments : [];
        let isFirst = true;
        const prevAnchor = findPrevCueTextBefore(segStart);

        for (const s of rawSegs) {
          let txt = (s.text || "").trim();
          if (!txt) continue;
          if (isFirst && item.seg.hasLeadingOverlap && prevAnchor) {
            txt = dedupeBoundaryOverlap(prevAnchor, txt);
          }
          isFirst = false;
          if (!txt || isAsrHallucination(txt, item.seg.rms, prevAnchor)) continue;
          lastCloudText = txt;

          const hasRelTiming = s.end > s.start && s.end <= audioDur + 1.0;
          const start = hasRelTiming ? segStart + s.start * scale : segStart;
          const end = hasRelTiming ? segStart + s.end * scale : segEnd;
          mapped.push({ start, end: Math.max(start + 0.5, end), text: txt });
        }

        if (mapped.length > 0) {
          source.appendRecognizedSegments(mapped, res.detectedLang);
        }
      }
    } finally {
      cloudActiveWorkers--;
      if (cloudQueue.length > 0 && !stopped) {
        void pumpCloudQueue();
      }
    }
  };

  // Khởi tạo engine nhận diện (Local Iframe hoặc Cloud)
  if (useLocalEngine) {
    updateAsrView({
      state: "loading",
      pct: 0,
      backend: "Whisper",
      note: "Đang nạp model Whisper trên trình duyệt...",
    });

    try {
      hostBridge = await createBridge(video.ownerDocument, (msg) => {
        if (stopped) return;
        switch (msg.t) {
          case "progress": {
            updateAsrView({
              state: "loading",
              pct: msg.pct,
              note:
                msg.phase === "download"
                  ? `Đang tải model ${msg.pct}%...`
                  : "Đang khởi tạo WebGPU / WASM...",
            });
            break;
          }
          case "ready": {
            backendLabel = msg.backend === "webgpu" ? "WebGPU" : "WASM";
            perfTier = msg.perfTier ?? "ok";
            updateAsrView({
              state: "listening",
              pct: 100,
              backend: backendLabel,
              perfTier,
              captureMode: captureModeUsed,
              note:
                msg.backend === "wasm"
                  ? "Trình duyệt chưa bật WebGPU — đang chạy WASM (tốc độ chậm hơn)"
                  : computeSpeedNote(),
            });
            break;
          }
          case "segments": {
            localQueueDepth = Math.max(0, localQueueDepth - 1);
            if (msg.gen !== generation) return;
            source.appendRecognizedSegments(msg.items, msg.detectedLang);
            break;
          }
          case "dropped": {
            localQueueDepth = Math.max(0, localQueueDepth - 1);
            droppedCount = msg.total;
            updateAsrView({
              dropped: droppedCount,
              note: `⚠ Máy quá tải, đã bỏ qua ${droppedCount} đoạn`,
            });
            break;
          }
          case "error": {
            updateAsrView({
              state: "error",
              note: msg.message,
            });
            store.flashToast(msg.message, 4000);
            stopAll(true);
            break;
          }
        }
      });

      hostBridge.send({
        t: "init",
        model: settings.asr.localModel,
        lang: settings.asr.sourceLang,
        gen: generation,
      });
    } catch (err: unknown) {
      const msg = (err as Error)?.message || "Không khởi động được Whisper cục bộ";
      updateAsrView({ state: "error", note: msg });
      store.flashToast(msg, 4000);
      offPush();
      port.send({ type: "asr.release" });
      source.dispose();
      return null;
    }
  } else {
    backendLabel =
      settings.asr.provider === "groq"
        ? "Groq Whisper"
        : settings.asr.provider === "gemini"
        ? "Gemini Audio"
        : settings.asr.groqApiKey
        ? "Groq / Cloud"
        : "Cloud ASR";
    updateAsrView({
      state: "listening",
      backend: backendLabel,
      note: computeSpeedNote(),
    });
  }

  // Khởi tạo thu âm thanh: ưu tiên Pre-buffer Lookahead (0s trễ) -> Element Tap -> TabCapture
  const startCapture = async (
    preferTab: boolean,
    streamIdOverride?: string,
    skipPrebuffer = false
  ): Promise<boolean> => {
    // Luôn khôi phục tiếng loa bình thường khi dừng/đổi nhánh thu âm (L3)
    if (activeElementGraph) {
      activeElementGraph.setOutputMuted(false);
      activeElementGraph = null;
    }
    if (savedVideoMutedBeforePrebuffer !== null) {
      video.muted = savedVideoMutedBeforePrebuffer;
      savedVideoMutedBeforePrebuffer = null;
    }

    stopAudioCapture?.();
    stopAudioCapture = null;

    const curCapturePref = getSettings().asr.captureMode;

    // Nhánh 1: Pre-buffer Lookahead (đọc trước MP4/HLS 15-30s để phụ đề khớp ngang video 0s trễ)
    if (!skipPrebuffer && !preferTab && curCapturePref === "auto") {
      const candidates = resolvePrebufferCandidates(video);
      if (candidates.primaryUrl) {
        try {
          const reqId = newReqId();
          const probeRes = await Promise.race([
            port.request<Extract<B2C, { type: "asr.prebuffer.started" }>>({
              type: "asr.prebuffer.start",
              reqId,
              url: candidates.primaryUrl,
              candidateHlsUrls: candidates.hlsUrls,
              playheadSec: Math.max(0, video.currentTime || 0),
              gen: generation,
            }),
            new Promise<null>((resolve) =>
              setTimeout(() => resolve(null), PREBUFFER_PROBE_TIMEOUT_MS)
            ),
          ]);

          if (stopped) return false;

          if (probeRes && probeRes.ok) {
            captureModeUsed = "prebuffer";
            source.setLiveLagSec(0.25);
            if (outputMuted) {
              savedVideoMutedBeforePrebuffer = video.muted;
              video.muted = true;
            }
            const playheadTimer = setInterval(() => {
              if (stopped || pausedForHidden || captureModeUsed !== "prebuffer") return;
              const qDepth = useLocalEngine
                ? localQueueDepth
                : cloudQueue.length + cloudActiveWorkers;
              port.send({
                type: "asr.prebuffer.playhead",
                playheadSec: Math.max(0, video.currentTime || 0),
                gen: generation,
                queueDepth: qDepth,
              });
            }, 1200);

            stopAudioCapture = () => {
              clearInterval(playheadTimer);
              port.send({ type: "asr.prebuffer.stop" });
            };

            updateAsrView({
              captureMode: "prebuffer",
              outputMuted,
              bufferedAheadSec: 0,
              state: useLocalEngine && !backendLabel ? "loading" : "listening",
            });
            return true;
          }
        } catch {
          // Lùi êm sang thu âm trực tiếp bên dưới
        }
      }
    }

    // Các nhánh nghe trực tiếp: bật liveLagSec = 2.8s để bù thời gian chờ hết câu
    source.setLiveLagSec(2.8);

    const mustUseTab = preferTab || curCapturePref === "tab";
    const eligibility = mustUseTab
      ? ({ ok: false, reason: "cross-origin" } as const)
      : await verifyElementTapSafe(video, location.origin);

    if (!mustUseTab && eligibility.ok) {
      try {
        const graph = getOrCreateGraph(video);
        activeElementGraph = graph;
        graph.setOutputMuted(outputMuted);
        captureModeUsed = "element";
        stopAudioCapture = graph.startTap(handleAudioChunk, {
          targetChunkSamples: 4000, // 0.25s @ 16 kHz -> giảm độ trễ gom audio
          onSilentTap: () => {
            if (stopped) return;
            if (getSettings().asr.captureMode === "element") {
              const msg = "Không thu được âm thanh từ thẻ video (CORS/DRM)";
              updateAsrView({ state: "error", note: msg });
              store.flashToast(msg, 3500);
              stopAll(true);
              return;
            }
            // Tự động chuyển sang TabCapture khi thẻ <video> bị câm do MSE khác domain!
            void startCapture(true).then((ok) => {
              if (!ok && !stopped) stopAll(true);
            });
          },
        });
        updateAsrView({ captureMode: "element", outputMuted });
        return true;
      } catch {
        if (curCapturePref === "element") {
          updateAsrView({
            state: "error",
            note: "Không thể gắn bộ thu âm vào thẻ video này",
          });
          return false;
        }
      }
    } else if (curCapturePref === "element" && !eligibility.ok) {
      const msg =
        "Video tải từ tên miền khác không bật CORS. Hãy đổi Chế độ thu âm sang 'Tự động' hoặc 'Thu âm Tab'.";
      updateAsrView({ state: "error", note: msg });
      store.flashToast(msg, 4000);
      return false;
    }

    // Nhánh TabCapture qua Background + Offscreen
    captureModeUsed = "tab";
    activeElementGraph = null;
    tabChunkStartMedia = null;
    try {
      const res = await port.request<Extract<B2C, { type: "asr.tabCapture.started" }>>({
        type: "asr.tabCapture.start",
        reqId: newReqId(),
        streamId: streamIdOverride,
        muted: outputMuted,
      });
      if (!res.ok) {
        updateAsrView({
          state: "error",
          note: res.error || "Không bật được thu âm tab",
        });
        store.flashToast(
          res.error || "Không bật được thu âm tab — hãy bấm từ biểu tượng SubTrans trên thanh công cụ",
          4500
        );
        return false;
      }
      stopAudioCapture = () => {
        port.send({ type: "asr.tabCapture.stop" });
      };
      updateAsrView({
        captureMode: "tab",
        outputMuted,
        state: useLocalEngine && !backendLabel ? "loading" : "listening",
      });
      return true;
    } catch (err: unknown) {
      const msg = (err as Error)?.message || "Lỗi kết nối thu âm tab";
      updateAsrView({ state: "error", note: msg });
      store.flashToast(msg, 3500);
      return false;
    }
  };

  const captureOk = await startCapture(forceTabCapture, explicitStreamId);
  if (!captureOk) {
    hostBridge?.dispose();
    hostBridge = null;
    offPush();
    port.send({ type: "asr.release" });
    source.dispose();
    return null;
  }

  // Gắn Session hiển thị & dịch
  onAttachSource(source);

  // Gắn các sự kiện vòng đời của thẻ <video> & tab
  const onSeeking = () => {
    if (stopped) return;
    generation++;
    tabChunkStartMedia = null;
    localQueueDepth = 0;
    lastReportedBufferedSec = -1;
    segmenter.reset();
    cloudQueue.length = 0;
    for (const reqId of activeCloudReqIds) {
      port.cancel(reqId);
    }
    activeCloudReqIds.clear();
    hostBridge?.send({ t: "reset", gen: generation });
    if (captureModeUsed === "prebuffer") {
      updateAsrView({ bufferedAheadSec: 0 });
      port.send({
        type: "asr.prebuffer.playhead",
        playheadSec: Math.max(0, video.currentTime || 0),
        gen: generation,
        queueDepth: 0,
      });
    }
  };

  const onPause = () => {
    if (stopped) return;
    for (const seg of segmenter.flush()) {
      dispatchSegment(seg, generation);
    }
    if (!idleStopTimer) {
      idleStopTimer = setTimeout(() => {
        if (!stopped && video.paused) {
          store.flashToast("Đã tự dừng Nghe & Dịch sau 5 phút tạm dừng video");
          stopAll(true);
        }
      }, IDLE_STOP_TIMEOUT_MS);
    }
  };

  const onPlay = () => {
    if (idleStopTimer && !document.hidden) {
      clearTimeout(idleStopTimer);
      idleStopTimer = null;
    }
  };

  const onRateChange = () => {
    if (stopped) return;
    updateAsrView({ note: computeSpeedNote() });
  };

  const onVisibilityChange = () => {
    if (stopped) return;
    if (document.hidden) {
      if (!hiddenPauseTimer) {
        hiddenPauseTimer = setTimeout(() => {
          hiddenPauseTimer = null;
          if (stopped || !document.hidden) return;
          pausedForHidden = true;
          for (const seg of segmenter.flush()) {
            dispatchSegment(seg, generation);
          }
          stopAudioCapture?.();
          stopAudioCapture = null;
          updateAsrView({
            state: "paused_hidden" as AsrUiState,
            note: "Đang tạm ngưng nghe khi ẩn tab (tự tiếp tục khi quay lại)",
          });
        }, HIDDEN_PAUSE_DELAY_MS);
      }
      if (!idleStopTimer) {
        idleStopTimer = setTimeout(() => {
          if (!stopped && document.hidden) {
            stopAll(true);
          }
        }, IDLE_STOP_TIMEOUT_MS);
      }
    } else {
      if (hiddenPauseTimer) {
        clearTimeout(hiddenPauseTimer);
        hiddenPauseTimer = null;
      }
      if (idleStopTimer && !video.paused) {
        clearTimeout(idleStopTimer);
        idleStopTimer = null;
      }
      if (pausedForHidden) {
        pausedForHidden = false;
        updateAsrView({
          state: "listening",
          note: computeSpeedNote(),
        });
        void startCapture(captureModeUsed === "tab").then((ok) => {
          if (!ok && !stopped) stopAll(true);
        });
      }
    }
  };

  const onPageHide = () => {
    stopAll(true);
  };

  video.addEventListener("seeking", onSeeking);
  video.addEventListener("pause", onPause);
  video.addEventListener("play", onPlay);
  video.addEventListener("playing", onPlay);
  video.addEventListener("ratechange", onRateChange);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onPageHide);

  function stopAll(notifyController: boolean): void {
    if (stopped) return;
    stopped = true;
    cleanupTimers();
    video.removeEventListener("seeking", onSeeking);
    video.removeEventListener("pause", onPause);
    video.removeEventListener("play", onPlay);
    video.removeEventListener("playing", onPlay);
    video.removeEventListener("ratechange", onRateChange);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", onPageHide);

    // Luôn khôi phục tiếng loa bình thường khi dừng dịch sub (L3)
    if (activeElementGraph) {
      activeElementGraph.setOutputMuted(false);
      activeElementGraph = null;
    }
    if (savedVideoMutedBeforePrebuffer !== null) {
      video.muted = savedVideoMutedBeforePrebuffer;
      savedVideoMutedBeforePrebuffer = null;
    }

    stopAudioCapture?.();
    stopAudioCapture = null;

    cloudQueue.length = 0;
    for (const reqId of activeCloudReqIds) {
      port.cancel(reqId);
    }
    activeCloudReqIds.clear();

    hostBridge?.dispose();
    hostBridge = null;

    offPush();
    port.send({ type: "asr.release" });

    // Nếu không phải vừa chuyển sang trạng thái lỗi thì đưa UI về off
    const curState = store.getState().asr.state;
    if (curState !== "error") {
      store.setState({
        asr: { state: "off" },
      });
    }

    if (notifyController) {
      onStopped();
    }
  }

  const applyOutputMute = (muted: boolean) => {
    outputMuted = muted;
    if (stopped) return;
    if (captureModeUsed === "element" && activeElementGraph) {
      activeElementGraph.setOutputMuted(muted);
    } else if (captureModeUsed === "tab") {
      port.send({ type: "asr.tabCapture.setMute", muted });
    } else if (captureModeUsed === "prebuffer") {
      if (muted) {
        if (savedVideoMutedBeforePrebuffer === null) {
          savedVideoMutedBeforePrebuffer = video.muted;
        }
        video.muted = true;
      } else {
        video.muted = savedVideoMutedBeforePrebuffer ?? false;
        savedVideoMutedBeforePrebuffer = null;
      }
    }
    updateAsrView({ outputMuted: muted });
  };

  return {
    source,
    onSettingsChanged(next: Settings): void {
      if (stopped) return;
      if (typeof next.asr?.muteOutputWhileAsr === "boolean" && next.asr.muteOutputWhileAsr !== outputMuted) {
        applyOutputMute(next.asr.muteOutputWhileAsr);
      }
      updateAsrView({ note: computeSpeedNote() });
    },
    setOutputMuted(muted: boolean): void {
      applyOutputMute(muted);
    },
    stop(silent = false): void {
      if (!silent) {
        store.setState({ asr: { state: "off" } });
      }
      stopAll(false);
    },
  };
}
