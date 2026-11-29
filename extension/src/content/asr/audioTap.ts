/**
 * SubTrans Extension — AudioTap phía Content Script (nạp lười qua import() động)
 *
 * Luật bất biến L3 (bắt buộc):
 * 1. Mỗi thẻ <video> chỉ tạo ĐÚNG MỘT MediaElementAudioSourceNode lưu trong WeakMap.
 * 2. Nhánh source -> ctx.destination LUÔN được nối ngay khi khởi tạo và KHÔNG BAO GIỜ bị ngắt.
 * 3. KHÔNG BAO GIỜ gọi AudioContext.close() khi thẻ <video> còn sống (sẽ làm video câm vĩnh viễn).
 * 4. Video khác origin mà không có thuộc tính crossOrigin hợp lệ -> trả "cross-origin" và KHÔNG tạo source node
 *    (để tránh trình duyệt làm câm thẻ <video>; khi đó hệ thống tự động chuyển sang chrome.tabCapture).
 */

import { computeRms } from "../../asr/wav";

export type TapEligibility =
  | { ok: true }
  | { ok: false; reason: "cross-origin" | "no-audio-ctx" | "no-src" };

export interface AudioChunk {
  samples: Float32Array; // 16 kHz mono
  mediaTime: number;
  endMediaTime: number;
  rms: number;
}

export interface ResampleState {
  /** Vị trí đọc phân số còn dư sang buffer kế tiếp (tính theo chỉ số mẫu đầu vào) */
  offset: number;
  /** Mẫu cuối của buffer trước để nội suy mượt giữa hai callback liên tiếp */
  prevSample: number;
  hasPrev: boolean;
}

export function createResampleState(): ResampleState {
  return { offset: 0, prevSample: 0, hasPrev: false };
}

export interface StartTapOptions {
  /** Ngưỡng số giây liên tiếp RMS ~ 0 khi video đang phát có tiếng -> báo silent-tap (mặc định 2.2s) */
  silentTimeoutSec?: number;
  onSilentTap?: () => void;
  /** Tuỳ chỉnh kích thước chunk đầu ra (mặc định 8000 mẫu = 0.5s ở 16 kHz) */
  targetChunkSamples?: number;
}

export interface VideoGraph {
  readonly ctx: AudioContext;
  startTap(onChunk: (c: AudioChunk) => void, opts?: StartTapOptions): () => void;
  /** Tắt/bật âm thanh xuất ra loa trong khi nhánh thu âm cho AI vẫn hoạt động 100% */
  setOutputMuted(muted: boolean): void;
}

const TARGET_SAMPLE_RATE = 16000;
const DEFAULT_CHUNK_SAMPLES = 8000; // ~0.5 giây ở 16 kHz
const SILENT_RMS_EPSILON = 1e-6;

const videoGraphMap = new WeakMap<HTMLVideoElement, VideoGraph>();

function getAudioContextConstructor(): (new () => AudioContext) | null {
  const g = globalThis as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  return g.AudioContext ?? g.webkitAudioContext ?? null;
}

/**
 * Kiểm tra thẻ <video> có thể gắn createMediaElementSource trực tiếp mà không làm câm âm thanh do CORS không.
 */
export function checkEligibility(
  video: HTMLVideoElement,
  pageOrigin: string = typeof location !== "undefined" ? location.origin : ""
): TapEligibility {
  if (!getAudioContextConstructor()) {
    return { ok: false, reason: "no-audio-ctx" };
  }

  const rawSrc = (video.currentSrc || video.getAttribute("src") || "").trim();

  // Trường hợp thẻ <video> dùng MediaStream trực tiếp (srcObject) -> hợp lệ
  if (!rawSrc && video.srcObject) {
    return { ok: true };
  }

  // Nếu chưa có currentSrc nhưng có thẻ <source> con -> kiểm tra thẻ <source> đầu tiên có src
  let effectiveSrc = rawSrc;
  if (!effectiveSrc) {
    const sourceEl = video.querySelector?.("source[src]");
    effectiveSrc = (sourceEl?.getAttribute("src") || "").trim();
  }

  if (!effectiveSrc) {
    return { ok: false, reason: "no-src" };
  }

  // blob: (MSE như HLS.js, YouTube, Drive, Dash.js) và data: chạy trong origin của trang
  if (
    effectiveSrc.startsWith("blob:") ||
    effectiveSrc.startsWith("data:") ||
    effectiveSrc.startsWith("mediastream:")
  ) {
    return { ok: true };
  }

  // Nếu thẻ <video> đã khai báo thuộc tính crossOrigin ("anonymous" / "use-credentials") và tải thành công
  if (video.crossOrigin && video.crossOrigin.trim() !== "") {
    return { ok: true };
  }

  try {
    const resolved = new URL(effectiveSrc, pageOrigin || "https://localhost");
    if (resolved.origin === pageOrigin) {
      return { ok: true };
    }
    return { ok: false, reason: "cross-origin" };
  } catch {
    return { ok: false, reason: "cross-origin" };
  }
}

/**
 * Xác minh bất đồng bộ xem thẻ `<video>` có thực sự an toàn để gắn `createMediaElementSource` hay không.
 *
 * Nhiều trang xem phim đặt `src` cùng domain (vd `/vi/media/video/...?...&signature=...`) rồi trả HTTP 302
 * chuyển hướng sang CDN khác tên miền KHÔNG có CORS. Nếu gọi `createMediaElementSource` trong trường hợp đó,
 * Chrome sẽ lập tức làm CÂM vĩnh viễn tiếng của thẻ `<video>` (`MediaElementAudioSource outputs zeroes`).
 *
 * Hàm này gửi `HEAD` với `redirect: "manual"` cho các URL `http(s):` cùng origin chưa bật `crossOrigin`:
 * chỉ khi phản hồi là `type === "basic"` và `ok` (200 cùng origin, KHÔNG redirect) mới cho phép gắn element tap;
 * còn lại trả `"cross-origin"` để tự động chuyển sang `chrome.tabCapture` mà KHÔNG bao giờ làm mất tiếng video.
 */
export async function verifyElementTapSafe(
  video: HTMLVideoElement,
  pageOrigin: string = typeof location !== "undefined" ? location.origin : ""
): Promise<TapEligibility> {
  const syncElig = checkEligibility(video, pageOrigin);
  if (!syncElig.ok) return syncElig;

  const rawSrc = (video.currentSrc || video.getAttribute("src") || "").trim();
  if (!rawSrc && video.srcObject) return { ok: true };

  let effectiveSrc = rawSrc;
  if (!effectiveSrc) {
    const sourceEl = video.querySelector?.("source[src]");
    effectiveSrc = (sourceEl?.getAttribute("src") || "").trim();
  }

  if (
    effectiveSrc.startsWith("blob:") ||
    effectiveSrc.startsWith("data:") ||
    effectiveSrc.startsWith("mediastream:")
  ) {
    return { ok: true };
  }

  if (video.crossOrigin && video.crossOrigin.trim() !== "") {
    return { ok: true };
  }

  if (typeof fetch !== "function") {
    return { ok: false, reason: "cross-origin" };
  }

  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 1800) : null;
  try {
    const res = await fetch(effectiveSrc, {
      method: "HEAD",
      redirect: "manual",
      signal: ctrl?.signal,
    });
    if (res.type === "opaqueredirect" || res.type !== "basic" || !res.ok) {
      return { ok: false, reason: "cross-origin" };
    }
    return { ok: true };
  } catch {
    // Nếu không xác minh được (timeout, chặn HEAD, lỗi mạng) -> chọn an toàn, không chạm vào <video> để tránh làm câm tiếng
    return { ok: false, reason: "cross-origin" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Downsample mảng mono từ inRate (vd 48000 / 44100 Hz) về 16000 Hz bằng lọc trung bình cửa sổ (anti-aliasing)
 * kết hợp nội suy tuyến tính có giữ trạng thái biên giữa các buffer liên tiếp.
 */
export function downsampleTo16k(
  input: Float32Array,
  inRate: number,
  state: ResampleState
): Float32Array {
  if (input.length === 0) return new Float32Array(0);
  if (!Number.isFinite(inRate) || inRate <= 0 || inRate === TARGET_SAMPLE_RATE) {
    return input.slice();
  }

  const ratio = inRate / TARGET_SAMPLE_RATE;
  if (ratio < 1) {
    // Trường hợp hiếm inRate < 16 kHz: nội suy tuyến tính lên 16 kHz
    const outLen = Math.max(0, Math.floor((input.length - state.offset) / ratio));
    const out = new Float32Array(outLen);
    let pos = state.offset;
    for (let i = 0; i < outLen; i++) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx < 0 ? state.prevSample : input[Math.min(idx, input.length - 1)];
      const s1 = input[Math.min(idx + 1, input.length - 1)];
      out[i] = s0 + (s1 - s0) * frac;
      pos += ratio;
    }
    state.offset = pos - input.length;
    state.prevSample = input[input.length - 1];
    state.hasPrev = true;
    return out;
  }

  // Lọc thông thấp boxcar cỡ ~ratio kết hợp nội suy tại tâm để khử răng cưa (aliasing)
  const capacity = Math.ceil((input.length + 1) / ratio);
  const temp = new Float32Array(capacity);
  let outIdx = 0;
  let pos = state.offset;
  const halfWindow = Math.max(0.5, ratio * 0.5);

  while (pos < input.length) {
    const start = Math.floor(pos - halfWindow + 0.5);
    const end = Math.floor(pos + halfWindow + 0.5);
    let sum = 0;
    let count = 0;

    for (let k = start; k <= end; k++) {
      if (k < 0) {
        if (state.hasPrev) {
          sum += state.prevSample;
          count++;
        }
      } else if (k < input.length) {
        sum += input[k];
        count++;
      }
    }

    if (count > 0) {
      temp[outIdx++] = sum / count;
    } else {
      const idx = Math.min(Math.max(0, Math.floor(pos)), input.length - 1);
      temp[outIdx++] = input[idx];
    }
    pos += ratio;
  }

  state.offset = pos - input.length;
  state.prevSample = input[input.length - 1];
  state.hasPrev = true;

  return outIdx === temp.length ? temp : temp.subarray(0, outIdx);
}

/** Trộn đa kênh từ AudioBuffer về 1 kênh mono Float32Array */
export function mixToMono(inputBuffer: AudioBuffer): Float32Array {
  const channels = inputBuffer.numberOfChannels;
  const length = inputBuffer.length;
  if (channels <= 0 || length <= 0) return new Float32Array(0);
  if (channels === 1) {
    return inputBuffer.getChannelData(0).slice();
  }
  const ch0 = inputBuffer.getChannelData(0);
  const ch1 = inputBuffer.getChannelData(1);
  const out = new Float32Array(length);
  if (channels === 2) {
    for (let i = 0; i < length; i++) {
      out[i] = (ch0[i] + ch1[i]) * 0.5;
    }
    return out;
  }
  const inv = 1 / channels;
  for (let c = 0; c < channels; c++) {
    const data = inputBuffer.getChannelData(c);
    for (let i = 0; i < length; i++) {
      out[i] += data[i] * inv;
    }
  }
  return out;
}

/**
 * Lấy hoặc khởi tạo đồ thị Web Audio duy nhất cho thẻ <video> (WeakMap).
 * Không bao giờ đóng AudioContext và không bao giờ ngắt nhánh source -> destination.
 */
export function getOrCreateGraph(
  video: HTMLVideoElement,
  createCtx?: () => AudioContext
): VideoGraph {
  const existing = videoGraphMap.get(video);
  if (existing) return existing;

  const Ctor = getAudioContextConstructor();
  if (!createCtx && !Ctor) {
    throw new Error("Trình duyệt không hỗ trợ Web Audio API");
  }
  const ctx = createCtx ? createCtx() : new Ctor!();
  const source = ctx.createMediaElementSource(video);
  // Nối vĩnh viễn qua outputGain -> loa đầu ra (L3): giữ nguyên âm thanh mặc định (1.0)
  // và cho phép tắt tiếng loa (0.0) khi người dùng chỉ muốn xem sub im lặng mà AI vẫn thu đủ tiếng gốc!
  const outputGain = ctx.createGain();
  outputGain.gain.value = 1;
  source.connect(outputGain);
  outputGain.connect(ctx.destination);

  const graph: VideoGraph = {
    ctx,
    setOutputMuted(muted: boolean): void {
      outputGain.gain.value = muted ? 0 : 1;
    },
    startTap(onChunk: (c: AudioChunk) => void, opts: StartTapOptions = {}): () => void {
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => {});
      }

      const targetSamples = opts.targetChunkSamples ?? DEFAULT_CHUNK_SAMPLES;
      const silentTimeoutSec = opts.silentTimeoutSec ?? 2.2;

      const processor = ctx.createScriptProcessor(4096, 2, 1);
      const zeroGain = ctx.createGain();
      zeroGain.gain.value = 0;

      source.connect(processor);
      processor.connect(zeroGain);
      zeroGain.connect(ctx.destination);

      const resampleState = createResampleState();
      let accumChunks: Float32Array[] = [];
      let accumLength = 0;
      let chunkStartMediaTime: number | null = null;
      let isWaiting = false;
      let silentDurationSec = 0;
      let silentReported = false;
      let lastVideoTime = video.currentTime;
      let stopped = false;

      const clearAccumulator = () => {
        accumChunks = [];
        accumLength = 0;
        chunkStartMediaTime = null;
      };

      const onSeeking = () => {
        clearAccumulator();
        silentDurationSec = 0;
      };
      const onWaiting = () => {
        isWaiting = true;
      };
      const onPlaying = () => {
        isWaiting = false;
        if (ctx.state === "suspended") {
          void ctx.resume().catch(() => {});
        }
      };
      const onPause = () => {
        // Không xóa hết nếu cần, nhưng đánh dấu để bỏ qua callback lúc đang pause
        silentDurationSec = 0;
      };

      video.addEventListener("seeking", onSeeking);
      video.addEventListener("waiting", onWaiting);
      video.addEventListener("stalled", onWaiting);
      video.addEventListener("playing", onPlaying);
      video.addEventListener("canplay", onPlaying);
      video.addEventListener("pause", onPause);

      processor.onaudioprocess = (ev: AudioProcessingEvent) => {
        if (stopped) return;
        if (video.paused || video.ended || isWaiting) return;

        const nowMediaTime = video.currentTime;
        const mono = mixToMono(ev.inputBuffer);
        if (mono.length === 0) return;

        const rawRms = computeRms(mono);
        const callbackSec = mono.length / (ev.inputBuffer.sampleRate || ctx.sampleRate || 48000);

        // Phát hiện câm do MSE nhiễm bẩn CORS (video đang thực sự trôi currentTime, không mute, volume > 0)
        if (!silentReported && !video.muted && video.volume > 0.01) {
          const timeAdvanced = Math.abs(nowMediaTime - lastVideoTime) > 0.01;
          lastVideoTime = nowMediaTime;
          if (rawRms < SILENT_RMS_EPSILON && timeAdvanced) {
            silentDurationSec += callbackSec;
            if (silentDurationSec >= silentTimeoutSec) {
              silentReported = true;
              opts.onSilentTap?.();
              return;
            }
          } else if (rawRms >= SILENT_RMS_EPSILON) {
            silentDurationSec = 0;
          }
        } else {
          lastVideoTime = nowMediaTime;
          silentDurationSec = 0;
        }

        const resampled = downsampleTo16k(
          mono,
          ev.inputBuffer.sampleRate || ctx.sampleRate || 48000,
          resampleState
        );
        if (resampled.length === 0) return;

        if (chunkStartMediaTime === null) {
          chunkStartMediaTime = nowMediaTime;
        }
        // Bảo vệ khi người dùng tua lùi ngay giữa 2 callback trước khi sự kiện seeking kịp bắn
        if (nowMediaTime < chunkStartMediaTime - 0.25) {
          clearAccumulator();
          chunkStartMediaTime = nowMediaTime;
        }

        accumChunks.push(resampled);
        accumLength += resampled.length;

        if (accumLength >= targetSamples) {
          const merged = new Float32Array(accumLength);
          let offset = 0;
          for (const part of accumChunks) {
            merged.set(part, offset);
            offset += part.length;
          }
          const startMedia = chunkStartMediaTime;
          const endMedia = Math.max(startMedia, nowMediaTime);
          clearAccumulator();

          onChunk({
            samples: merged,
            mediaTime: startMedia,
            endMediaTime: endMedia,
            rms: computeRms(merged),
          });
        }
      };

      return () => {
        if (stopped) return;
        stopped = true;
        processor.onaudioprocess = null;
        video.removeEventListener("seeking", onSeeking);
        video.removeEventListener("waiting", onWaiting);
        video.removeEventListener("stalled", onWaiting);
        video.removeEventListener("playing", onPlaying);
        video.removeEventListener("canplay", onPlaying);
        video.removeEventListener("pause", onPause);
        try {
          source.disconnect(processor);
        } catch {
          // Một số fake AudioNode trong test chỉ cài disconnect() không tham số — không gọi disconnect() trần lên source!
        }
        try {
          processor.disconnect();
        } catch {
          // Ignored
        }
        try {
          zeroGain.disconnect();
        } catch {
          // Ignored
        }
        clearAccumulator();
      };
    },
  };

  videoGraphMap.set(video, graph);
  return graph;
}
