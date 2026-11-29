/**
 * SubTrans Extension — Bộ giải mã âm thanh Pre-buffer Lookahead (Offscreen Document)
 *
 * Nguyên lý 0 giây trễ ("ngang video"):
 * - Khi người dùng bật "Dịch sub" trên video MP4 / HLS thông thường, module này đọc trước dữ liệu âm thanh
 *   nằm phía trước vị trí đang phát tối đa `PREBUFFER_AHEAD_SEC` (30 giây) thông qua HTTP `Range` request.
 * - Giải mã nhanh bằng trình giải mã gốc của Chrome (`AudioContext.decodeAudioData` hoặc WebCodecs `AudioDecoder`),
 *   hạ tần số về 16 kHz mono, tách câu qua `SpeechSegmenter` với mốc thời gian khớp 100% timeline video.
 * - Nhờ đó khi video phát tới câu nào thì bản dịch tiếng Việt đã hoàn tất từ trước — hiện phụ đề đúng mili-giây.
 */

import {
  buildAdtsStreamFromAacFrames,
  fetchByteRange,
  fetchMp4AudioSamplesForWindow,
  probeMp4AudioTrack,
  type Mp4AudioTrackInfo,
} from "../asr/mp4Audio";
import {
  extractAudioFromMpegTs,
  probeHlsAudioPlaylist,
  type HlsSegmentItem,
} from "../asr/hlsAudio";
import { SpeechSegmenter, type SpeechSegment } from "../asr/segmenter";
import { float32ToPcm16Base64 } from "../asr/wav";
import { createResampleState, downsampleTo16k, mixToMono } from "../content/asr/audioTap";

const PREBUFFER_AHEAD_SEC = 30.0;
const FIRST_MP4_WINDOW_SEC = 5.0;
const MP4_WINDOW_SEC = 7.0;
const MAX_QUEUE_BACKPRESSURE = 6;

export interface StartPrebufferParams {
  tabId: number;
  url: string;
  candidateHlsUrls?: string[];
  playheadSec: number;
  gen: number;
}

export interface StartPrebufferResult {
  ok: boolean;
  mode?: "mp4" | "hls";
  durationSec?: number;
  reason?: string;
}

type SourcePlan =
  | {
      kind: "mp4";
      url: string;
      track: Mp4AudioTrackInfo;
    }
  | {
      kind: "fmp4";
      url: string;
      track: Mp4AudioTrackInfo;
      initBytes: Uint8Array;
    }
  | {
      kind: "hls";
      segments: HlsSegmentItem[];
      totalDurationSec: number;
      ended: boolean;
      initCache: Map<string, Uint8Array>;
    };

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Trộn AudioBuffer sang mono Float32Array */
function audioBufferToMono(ab: AudioBuffer): Float32Array {
  return mixToMono(ab);
}

/** Giải mã chuỗi các audio sample thô (Opus, MP3, hoặc AAC fallback) qua WebCodecs AudioDecoder */
async function decodeSamplesWithWebCodecs(
  samples: ReadonlyArray<{ data: Uint8Array; startSec: number; endSec: number }>,
  track: Mp4AudioTrackInfo
): Promise<{ mono: Float32Array; sampleRate: number } | null> {
  const g = globalThis as unknown as {
    AudioDecoder?: {
      isConfigSupported(cfg: unknown): Promise<{ supported: boolean }>;
      new (init: {
        output: (frame: {
          sampleRate: number;
          numberOfFrames: number;
          numberOfChannels: number;
          format?: string;
          copyTo(dest: BufferSource, opts: { planeIndex: number; format?: string }): void;
          close(): void;
        }) => void;
        error: (err: unknown) => void;
      }): {
        configure(cfg: unknown): void;
        decode(chunk: unknown): void;
        flush(): Promise<void>;
        close(): void;
      };
    };
    EncodedAudioChunk?: new (init: {
      type: "key";
      timestamp: number;
      duration?: number;
      data: BufferSource;
    }) => unknown;
  };

  if (!g.AudioDecoder || !g.EncodedAudioChunk || samples.length === 0) return null;

  const config: Record<string, unknown> = {
    codec: track.codec || "mp4a.40.2",
    sampleRate: track.sampleRate || 44100,
    numberOfChannels: Math.max(1, track.channelCount || 2),
  };
  if (track.audioConfig.byteLength > 0) {
    config.description = track.audioConfig;
  }

  try {
    const support = await g.AudioDecoder.isConfigSupported(config);
    if (!support.supported) return null;
  } catch {
    return null;
  }

  const pcmChunks: Float32Array[] = [];
  let outRate = track.sampleRate || 44100;
  let decodeFailed = false;

  const decoder = new g.AudioDecoder({
    output: (frame) => {
      try {
        outRate = frame.sampleRate || outRate;
        const nFrames = frame.numberOfFrames;
        const nCh = Math.max(1, frame.numberOfChannels);
        const buf = new Float32Array(nFrames * nCh);
        frame.copyTo(buf, { planeIndex: 0, format: "f32" });
        if (nCh === 1) {
          pcmChunks.push(buf);
        } else {
          const mono = new Float32Array(nFrames);
          const isPlanar = typeof frame.format === "string" && frame.format.includes("planar");
          if (isPlanar) {
            for (let ch = 0; ch < nCh; ch++) {
              const chSlice = new Float32Array(nFrames);
              frame.copyTo(chSlice, { planeIndex: ch, format: "f32-planar" });
              for (let i = 0; i < nFrames; i++) mono[i] += chSlice[i] / nCh;
            }
          } else {
            for (let i = 0; i < nFrames; i++) {
              let sum = 0;
              for (let ch = 0; ch < nCh; ch++) sum += buf[i * nCh + ch];
              mono[i] = sum / nCh;
            }
          }
          pcmChunks.push(mono);
        }
      } catch {
        decodeFailed = true;
      } finally {
        frame.close();
      }
    },
    error: () => {
      decodeFailed = true;
    },
  });

  try {
    decoder.configure(config);
    for (const s of samples) {
      decoder.decode(
        new g.EncodedAudioChunk({
          type: "key",
          timestamp: Math.round(s.startSec * 1_000_000),
          duration: Math.max(1, Math.round((s.endSec - s.startSec) * 1_000_000)),
          data: s.data as unknown as BufferSource,
        })
      );
    }
    await decoder.flush();
  } catch {
    decodeFailed = true;
  } finally {
    try {
      decoder.close();
    } catch {
      // Ignored
    }
  }

  if (decodeFailed || pcmChunks.length === 0) return null;
  let total = 0;
  for (const c of pcmChunks) total += c.length;
  const merged = new Float32Array(total);
  let offset = 0;
  for (const c of pcmChunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  return { mono: merged, sampleRate: outRate };
}

class PrebufferController {
  private active = false;
  private tabId = 0;
  private gen = 1;
  private playheadSec = 0;
  private queueDepth = 0;
  private bufferedUntilSec = 0;
  private decodeCtx: AudioContext | null = null;
  private abortCtrl: AbortController | null = null;
  private fetchCtrl: AbortController | null = null;
  private segmenter = new SpeechSegmenter({
    silenceCloseMs: 300,
    softSplitSec: 3.4,
    hardSplitSec: 4.8,
    overlapSec: 0.25,
  });
  private plan: SourcePlan | null = null;
  private seekTargetSec: number | null = null;
  private loopRunning = false;

  public async start(params: StartPrebufferParams): Promise<StartPrebufferResult> {
    this.stop();

    const probeCtrl = new AbortController();
    this.abortCtrl = probeCtrl;

    let plan: SourcePlan | null = null;
    let mode: "mp4" | "hls" = "mp4";
    let durationSec = 0;
    let lastReason = "unsupported-source";

    // 1) Thử thăm dò danh sách HLS (.m3u8) trước nếu có (tải riêng audio track hoặc biến thể nhẹ cực nhanh)
    const hlsCandidates = (params.candidateHlsUrls ?? []).filter((u) => /^https?:\/\//i.test(u));
    if (/\.m3u8(\?|#|$)/i.test(params.url)) {
      hlsCandidates.unshift(params.url);
    }

    for (const hlsUrl of hlsCandidates) {
      if (probeCtrl.signal.aborted) break;
      const hls = await probeHlsAudioPlaylist(hlsUrl, probeCtrl.signal);
      if (hls.ok) {
        plan = {
          kind: "hls",
          segments: hls.segments,
          totalDurationSec: hls.totalDurationSec,
          ended: hls.ended,
          initCache: new Map(),
        };
        mode = "hls";
        durationSec = hls.totalDurationSec;
        break;
      }
      lastReason = hls.reason;
    }

    // 2) Nếu không phải HLS -> thăm dò trực tiếp MP4 qua HTTP Range
    if (!plan && /^https?:\/\//i.test(params.url) && !/\.m3u8(\?|#|$)/i.test(params.url)) {
      const mp4 = await probeMp4AudioTrack(params.url, probeCtrl.signal);
      if (mp4.ok) {
        if (mp4.track.fragmented && mp4.track.initRange && mp4.track.fragments) {
          const initRes = await fetchByteRange(
            params.url,
            mp4.track.initRange.start,
            mp4.track.initRange.end,
            probeCtrl.signal
          );
          if (initRes.ok) {
            plan = {
              kind: "fmp4",
              url: params.url,
              track: mp4.track,
              initBytes: initRes.data,
            };
            mode = "mp4";
            durationSec = mp4.track.durationSec;
          } else {
            lastReason = initRes.reason;
          }
        } else {
          plan = {
            kind: "mp4",
            url: params.url,
            track: mp4.track,
          };
          mode = "mp4";
          durationSec = mp4.track.durationSec;
        }
      } else {
        lastReason = mp4.reason;
      }
    }

    if (!plan || probeCtrl.signal.aborted) {
      return { ok: false, reason: lastReason };
    }

    this.active = true;
    this.tabId = params.tabId;
    this.gen = params.gen;
    this.playheadSec = Math.max(0, params.playheadSec);
    this.bufferedUntilSec = this.playheadSec;
    this.queueDepth = 0;
    this.plan = plan;
    this.seekTargetSec = null;
    this.segmenter.reset();

    if (!this.decodeCtx) {
      const Ctor =
        globalThis.AudioContext ||
        (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) {
        this.stop();
        return { ok: false, reason: "no-audio-context" };
      }
      this.decodeCtx = new Ctor();
    }

    void this.runLoop();
    return {
      ok: true,
      mode,
      durationSec,
    };
  }

  public updatePlayhead(playheadSec: number, gen: number, queueDepth = 0): void {
    if (!this.active) return;
    this.queueDepth = Math.max(0, queueDepth);

    const cleanPlayhead = Math.max(0, playheadSec);
    const jumpedFar =
      gen !== this.gen ||
      cleanPlayhead < this.playheadSec - 1.5 ||
      cleanPlayhead > this.bufferedUntilSec + 4.0;

    this.playheadSec = cleanPlayhead;
    if (jumpedFar) {
      this.gen = gen;
      this.seekTargetSec = cleanPlayhead;
      this.bufferedUntilSec = cleanPlayhead;
      this.segmenter.reset();
      try {
        this.fetchCtrl?.abort();
      } catch {
        // Ignored
      }
    }
  }

  public stop(): void {
    this.active = false;
    this.plan = null;
    this.seekTargetSec = null;
    try {
      this.fetchCtrl?.abort();
    } catch {
      // Ignored
    }
    this.fetchCtrl = null;
    try {
      this.abortCtrl?.abort();
    } catch {
      // Ignored
    }
    this.abortCtrl = null;
    this.segmenter.reset();
    if (this.decodeCtx) {
      const c = this.decodeCtx;
      this.decodeCtx = null;
      void c.close().catch(() => {});
    }
  }

  private emitSegments(segs: SpeechSegment[], bufferedUntil: number): void {
    for (const seg of segs) {
      if (!this.active) return;
      try {
        chrome.runtime.sendMessage({
          target: "subtrans-bg-prebuffer",
          type: "offscreen.prebuffer.segment",
          tabId: this.tabId,
          pcmBase64: float32ToPcm16Base64(seg.samples),
          startMedia: seg.startMedia,
          endMedia: seg.endMedia,
          rms: seg.rms,
          hasLeadingOverlap: seg.hasLeadingOverlap,
          bufferedUntil,
          gen: this.gen,
        });
      } catch {
        // SW tạm nghỉ hoặc tab đã đóng
      }
    }
  }

  private emitProgress(bufferedUntil: number): void {
    if (!this.active) return;
    try {
      chrome.runtime.sendMessage({
        target: "subtrans-bg-prebuffer",
        type: "offscreen.prebuffer.progress",
        tabId: this.tabId,
        bufferedUntil,
        gen: this.gen,
      });
    } catch {
      // Ignored
    }
  }

  private emitEnded(reason: string, isError: boolean): void {
    try {
      chrome.runtime.sendMessage({
        target: "subtrans-bg-prebuffer",
        type: "offscreen.prebuffer.ended",
        tabId: this.tabId,
        reason,
        error: isError,
        gen: this.gen,
      });
    } catch {
      // Ignored
    }
  }

  private async decodeAudioBytes(bytes: Uint8Array): Promise<{ mono: Float32Array; sampleRate: number }> {
    const ctx = this.decodeCtx;
    if (!ctx) throw new Error("No AudioContext");
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const ab = await ctx.decodeAudioData(copy);
    return { mono: audioBufferToMono(ab), sampleRate: ab.sampleRate };
  }

  private async runLoop(): Promise<void> {
    if (this.loopRunning || !this.abortCtrl) return;
    this.loopRunning = true;

    const rootSignal = this.abortCtrl.signal;
    let cursorSec = this.playheadSec;
    let hlsIdx = 0;
    let fmp4Idx = 0;
    let firstWindow = true;
    let consecutiveDecodeErrors = 0;
    let resampler = createResampleState();

    const syncCursorsTo = (t: number) => {
      cursorSec = Math.max(0, t);
      if (this.plan?.kind === "hls") {
        const found = this.plan.segments.findIndex((s) => s.endSec > cursorSec + 0.05);
        hlsIdx = found >= 0 ? found : this.plan.segments.length;
      } else if (this.plan?.kind === "fmp4" && this.plan.track.fragments) {
        const found = this.plan.track.fragments.findIndex((f) => f.endSec > cursorSec + 0.05);
        fmp4Idx = found >= 0 ? found : this.plan.track.fragments.length;
      }
    };

    syncCursorsTo(cursorSec);

    try {
      while (this.active && !rootSignal.aborted && this.plan) {
        if (this.seekTargetSec !== null) {
          syncCursorsTo(this.seekTargetSec);
          this.seekTargetSec = null;
          firstWindow = true;
          consecutiveDecodeErrors = 0;
          resampler = createResampleState();
        }

        // Giữ đệm tối đa 30 giây đi trước playhead và tôn trọng backpressure nếu queue đang bận
        const targetAhead = this.playheadSec + PREBUFFER_AHEAD_SEC;
        if (cursorSec >= targetAhead || this.queueDepth >= MAX_QUEUE_BACKPRESSURE) {
          await sleepAbortable(250, rootSignal);
          continue;
        }

        const winCtrl = new AbortController();
        this.fetchCtrl = winCtrl;
        const onRootAbort = () => winCtrl.abort();
        rootSignal.addEventListener("abort", onRootAbort, { once: true });

        try {
          let mono: Float32Array | null = null;
          let sampleRate = 48000;
          let winStart = cursorSec;
          let winEnd = cursorSec;
          let reachedEof = false;

          if (this.plan.kind === "mp4") {
            const track = this.plan.track;
            if (track.durationSec > 0 && cursorSec >= track.durationSec - 0.1) {
              reachedEof = true;
            } else {
              const span = firstWindow ? FIRST_MP4_WINDOW_SEC : MP4_WINDOW_SEC;
              winStart = cursorSec;
              winEnd =
                track.durationSec > 0
                  ? Math.min(track.durationSec, cursorSec + span)
                  : cursorSec + span;

              const fetched = await fetchMp4AudioSamplesForWindow(
                this.plan.url,
                track,
                winStart,
                winEnd,
                winCtrl.signal
              );

              if (fetched.samples.length === 0) {
                if (track.durationSec > 0 && winEnd >= track.durationSec - 0.1) {
                  reachedEof = true;
                } else {
                  cursorSec = winEnd;
                  this.bufferedUntilSec = cursorSec;
                  this.emitProgress(cursorSec);
                  firstWindow = false;
                  continue;
                }
              } else {
                winStart = fetched.samples[0].startSec;
                winEnd = fetched.samples[fetched.samples.length - 1].endSec;

                // Giải mã AAC bằng ADTS + decodeAudioData (cực nhanh & chuẩn Chrome), fallback WebCodecs
                if (track.codec.startsWith("mp4a")) {
                  try {
                    const adts = buildAdtsStreamFromAacFrames(
                      fetched.samples.map((s) => s.data),
                      track.audioConfig,
                      track.sampleRate,
                      track.channelCount
                    );
                    const decoded = await this.decodeAudioBytes(adts);
                    mono = decoded.mono;
                    sampleRate = decoded.sampleRate;
                  } catch {
                    const wc = await decodeSamplesWithWebCodecs(fetched.samples, track);
                    if (wc) {
                      mono = wc.mono;
                      sampleRate = wc.sampleRate;
                    }
                  }
                } else if (track.codec === "mp3") {
                  let len = 0;
                  for (const s of fetched.samples) len += s.data.byteLength;
                  const joined = new Uint8Array(len);
                  let off = 0;
                  for (const s of fetched.samples) {
                    joined.set(s.data, off);
                    off += s.data.byteLength;
                  }
                  try {
                    const decoded = await this.decodeAudioBytes(joined);
                    mono = decoded.mono;
                    sampleRate = decoded.sampleRate;
                  } catch {
                    const wc = await decodeSamplesWithWebCodecs(fetched.samples, track);
                    if (wc) {
                      mono = wc.mono;
                      sampleRate = wc.sampleRate;
                    }
                  }
                } else {
                  const wc = await decodeSamplesWithWebCodecs(fetched.samples, track);
                  if (wc) {
                    mono = wc.mono;
                    sampleRate = wc.sampleRate;
                  }
                }
              }
            }
          } else if (this.plan.kind === "fmp4") {
            const frags = this.plan.track.fragments ?? [];
            if (fmp4Idx >= frags.length) {
              reachedEof = true;
            } else {
              const frag = frags[fmp4Idx++];
              winStart = frag.startSec;
              winEnd = frag.endSec;
              const res = await fetchByteRange(
                this.plan.url,
                frag.byteOffset,
                frag.byteOffset + frag.byteSize - 1,
                winCtrl.signal
              );
              if (!res.ok) throw new Error(`fMP4 HTTP ${res.status}`);
              const merged = new Uint8Array(this.plan.initBytes.byteLength + res.data.byteLength);
              merged.set(this.plan.initBytes, 0);
              merged.set(res.data, this.plan.initBytes.byteLength);
              const decoded = await this.decodeAudioBytes(merged);
              mono = decoded.mono;
              sampleRate = decoded.sampleRate;
            }
          } else if (this.plan.kind === "hls") {
            if (hlsIdx >= this.plan.segments.length) {
              reachedEof = true;
            } else {
              const seg = this.plan.segments[hlsIdx++];
              winStart = seg.startSec;
              winEnd = seg.endSec;
              const segRes = await fetch(seg.uri, {
                method: "GET",
                credentials: "omit",
                cache: "no-store",
                referrerPolicy: "no-referrer",
                signal: winCtrl.signal,
              });
              if (!segRes.ok) throw new Error(`HLS segment HTTP ${segRes.status}`);
              const rawBytes = new Uint8Array(await segRes.arrayBuffer());

              if (seg.initUri) {
                let initBytes = this.plan.initCache.get(seg.initUri);
                if (!initBytes) {
                  const initRes = await fetch(seg.initUri, {
                    method: "GET",
                    credentials: "omit",
                    cache: "no-store",
                    referrerPolicy: "no-referrer",
                    signal: winCtrl.signal,
                  });
                  if (!initRes.ok) throw new Error(`HLS init HTTP ${initRes.status}`);
                  initBytes = new Uint8Array(await initRes.arrayBuffer());
                  this.plan.initCache.set(seg.initUri, initBytes);
                }
                const combined = new Uint8Array(initBytes.byteLength + rawBytes.byteLength);
                combined.set(initBytes, 0);
                combined.set(rawBytes, initBytes.byteLength);
                const decoded = await this.decodeAudioBytes(combined);
                mono = decoded.mono;
                sampleRate = decoded.sampleRate;
              } else {
                // MPEG-TS (.ts) hoặc file .aac/.mp3 trực tiếp
                const audioPayload =
                  rawBytes[0] === 0x47 || /\.ts(\?|$)/i.test(seg.uri)
                    ? extractAudioFromMpegTs(rawBytes)
                    : rawBytes;
                const decoded = await this.decodeAudioBytes(
                  audioPayload.byteLength > 0 ? audioPayload : rawBytes
                );
                mono = decoded.mono;
                sampleRate = decoded.sampleRate;
              }
            }
          }

          if (!this.active || rootSignal.aborted) break;

          if (reachedEof) {
            const flushed = this.segmenter.flush();
            if (flushed.length > 0) this.emitSegments(flushed, cursorSec);
            this.emitEnded("eof", false);
            break;
          }

          // Nếu có seek mới trong lúc đang tải window cũ -> bỏ kết quả cũ
          if (this.seekTargetSec !== null || winCtrl.signal.aborted) {
            continue;
          }

          if (!mono || mono.length === 0) {
            consecutiveDecodeErrors++;
            if (consecutiveDecodeErrors >= 3) {
              this.emitEnded("Không giải mã được định dạng âm thanh khi tải trước", true);
              break;
            }
            cursorSec = winEnd;
            continue;
          }

          consecutiveDecodeErrors = 0;
          firstWindow = false;
          cursorSec = winEnd;
          this.bufferedUntilSec = Math.max(this.bufferedUntilSec, cursorSec);

          const pcm16k = downsampleTo16k(mono, sampleRate, resampler);
          const segs = this.segmenter.push(pcm16k, winStart, winEnd);

          if (segs.length > 0) {
            this.emitSegments(segs, this.bufferedUntilSec);
          } else {
            this.emitProgress(this.bufferedUntilSec);
          }
        } catch (err: unknown) {
          if (rootSignal.aborted || !this.active) break;
          if ((err as Error)?.name === "AbortError" && this.seekTargetSec !== null) {
            continue;
          }
          consecutiveDecodeErrors++;
          if (consecutiveDecodeErrors >= 2) {
            this.emitEnded((err as Error)?.message || "Lỗi tải trước âm thanh", true);
            break;
          }
          await sleepAbortable(400, rootSignal);
        } finally {
          rootSignal.removeEventListener("abort", onRootAbort);
          if (this.fetchCtrl === winCtrl) this.fetchCtrl = null;
        }
      }
    } finally {
      this.loopRunning = false;
    }
  }
}

export const prebufferController = new PrebufferController();
