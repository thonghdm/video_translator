/**
 * SubTrans Extension — Lớp trừu tượng Transcriber & triển khai Whisper cục bộ (@huggingface/transformers)
 *
 * CHỈ được import bên trong trang extension `src/asr/host.html` (`worker.ts`),
 * TUYỆT ĐỐI không import vào content script (bảo vệ bởi verify-dist.mjs).
 */

import type { AsrLocalModel, AsrSourceLang } from "../shared/settings";
import {
  DEVICE_GATE_LIMITS,
  normalizeDetectedLang,
  pickLocalWhisperModel,
} from "./models";

export interface TranscriberInitOptions {
  model: AsrLocalModel;
  lang: AsrSourceLang | string;
  ortBaseUrl: string;
  onProgress?: (phase: "download" | "load", pct: number, modelId: string) => void;
}

export interface TranscriberCapabilities {
  backend: "webgpu" | "wasm";
  modelId: string;
  multilingual: boolean;
  benchMs?: number;
  perfTier: "ok" | "slow";
}

export interface TranscribeChunkOutput {
  chunks: Array<{ timestamp: [number, number | null]; text: string }>;
  text: string;
  detectedLang?: string;
}

export interface Transcriber {
  init(opts: TranscriberInitOptions): Promise<TranscriberCapabilities>;
  transcribe(samples: Float32Array, lang: string): Promise<TranscribeChunkOutput>;
  getCapabilities(): TranscriberCapabilities | null;
  dispose(): Promise<void> | void;
}

export type DeviceGateVerdict =
  | { ok: true; perfTier: "ok" | "slow" }
  | { ok: false; code: "device-too-slow"; message: string };

/** Đánh giá thời gian xử lý benchmark clip ngắn ~2.2s theo ngưỡng Device Gate */
export function evaluateDeviceGate(
  backend: "webgpu" | "wasm",
  benchMs: number
): DeviceGateVerdict {
  const okLimit =
    backend === "webgpu" ? DEVICE_GATE_LIMITS.WEBGPU_OK_MS : DEVICE_GATE_LIMITS.WASM_OK_MS;
  const slowLimit =
    backend === "webgpu" ? DEVICE_GATE_LIMITS.WEBGPU_SLOW_MS : DEVICE_GATE_LIMITS.WASM_SLOW_MS;

  if (benchMs <= okLimit) {
    return { ok: true, perfTier: "ok" };
  }
  if (benchMs <= slowLimit) {
    return { ok: true, perfTier: "slow" };
  }
  return {
    ok: false,
    code: "device-too-slow",
    message:
      backend === "wasm"
        ? "Thiết bị chưa đủ nhanh để chạy Whisper cục bộ không có WebGPU — hãy chuyển sang chế độ Cloud (Groq / Gemini)."
        : "Thiết bị xử lý quá chậm cho nhận dạng trực tiếp — hãy chọn model Tiny hoặc dùng Cloud (Groq / Gemini).",
  };
}

/** Tạo mẫu âm thanh đa hài tổng hợp (~2.0s @ 16kHz) mô phỏng phổ giọng nói để warm-up & đo tốc độ thực */
export function buildBenchmarkSpeechLikeSignal(durationSec = 2.0, sampleRate = 16000): Float32Array {
  const len = Math.floor(durationSec * sampleRate);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    const env = 0.5 - 0.5 * Math.cos((2 * Math.PI * ((t * 3.2) % 1)));
    const f0 = 145 + 25 * Math.sin(2 * Math.PI * 1.7 * t);
    const sample =
      0.45 * Math.sin(2 * Math.PI * f0 * t) +
      0.3 * Math.sin(2 * Math.PI * 2.1 * f0 * t) +
      0.15 * Math.sin(2 * Math.PI * 4.3 * f0 * t);
    out[i] = sample * env * 0.25;
  }
  return out;
}

async function detectWebGpuAvailable(): Promise<boolean> {
  try {
    const nav = globalThis.navigator as Navigator & {
      gpu?: { requestAdapter?: () => Promise<unknown | null> };
    };
    if (!nav?.gpu?.requestAdapter) return false;
    const adapter = await nav.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

export class WhisperTransformersTranscriber implements Transcriber {
  private pipe: ((audio: Float32Array, opts?: Record<string, unknown>) => Promise<unknown>) | null =
    null;
  private caps: TranscriberCapabilities | null = null;

  public getCapabilities(): TranscriberCapabilities | null {
    return this.caps;
  }

  public async init(opts: TranscriberInitOptions): Promise<TranscriberCapabilities> {
    const { pipeline, env } = await import("@huggingface/transformers");

    env.allowLocalModels = false;
    env.useBrowserCache = true;
    if (env.backends?.onnx?.wasm) {
      env.backends.onnx.wasm.wasmPaths = opts.ortBaseUrl;
      // Iframe nhúng trên trang thường không có crossOriginIsolated -> chạy đơn luồng ổn định
      env.backends.onnx.wasm.numThreads = 1;
    }

    const hasWebGpu = await detectWebGpuAvailable();
    const candidates: Array<"webgpu" | "wasm"> = hasWebGpu ? ["webgpu", "wasm"] : ["wasm"];

    let lastErr: unknown = null;

    for (const backend of candidates) {
      const spec = pickLocalWhisperModel(backend, opts.model, opts.lang);
      const fileProgress = new Map<string, { loaded: number; total: number }>();

      try {
        opts.onProgress?.("download", 2, spec.id);

        const dtype = backend === "webgpu" ? spec.webgpuDtype : spec.wasmDtype;
        const asrPipe = await pipeline("automatic-speech-recognition", spec.id, {
          device: backend,
          dtype,
          progress_callback: (info: {
            status?: string;
            file?: string;
            loaded?: number;
            total?: number;
            progress?: number;
          }) => {
            if (info.file && typeof info.loaded === "number" && info.loaded >= 0) {
              const hasTotal = typeof info.total === "number" && Number.isFinite(info.total) && info.total > 0;
              if (hasTotal) {
                fileProgress.set(info.file, { loaded: info.loaded, total: info.total as number });
              } else {
                // Hugging Face nén gzip đôi khi không gửi header Content-Length -> dùng ước lượng hoặc kích thước đã tải
                const prev = fileProgress.get(info.file);
                const estTotal = Math.max(prev?.total ?? 0, info.loaded, spec.approxDownloadMb * 1024 * 1024);
                fileProgress.set(info.file, { loaded: info.loaded, total: estTotal });
              }
              let sumLoaded = 0;
              let sumTotal = 0;
              for (const v of fileProgress.values()) {
                sumLoaded += v.loaded;
                sumTotal += v.total;
              }
              const pct =
                sumTotal > 0 ? Math.max(2, Math.min(99, Math.round((sumLoaded / sumTotal) * 100))) : 2;
              opts.onProgress?.("download", pct, spec.id);
            } else if (typeof info.progress === "number" && Number.isFinite(info.progress)) {
              const pct = Math.max(2, Math.min(99, Math.round(info.progress)));
              opts.onProgress?.("download", pct, spec.id);
            } else if (info.status === "ready") {
              opts.onProgress?.("load", 100, spec.id);
            }
          },
        });

        this.pipe = asrPipe as unknown as (
          audio: Float32Array,
          opts?: Record<string, unknown>
        ) => Promise<unknown>;

        // 1) Warm-up ngắn loại bỏ chi phí biên dịch shader WebGPU lần đầu
        const warmSignal = buildBenchmarkSpeechLikeSignal(0.6);
        await this.runRawPipe(warmSignal, spec.multilingual, opts.lang);

        // 2) Đo tốc độ thực trên clip 2.0s
        const benchSignal = buildBenchmarkSpeechLikeSignal(2.0);
        const t0 = performance.now();
        await this.runRawPipe(benchSignal, spec.multilingual, opts.lang);
        const benchMs = Math.round(performance.now() - t0);

        const verdict = evaluateDeviceGate(backend, benchMs);
        if (!verdict.ok) {
          await this.dispose();
          const slowErr = new Error(verdict.message) as Error & { code?: string };
          slowErr.code = verdict.code;
          throw slowErr;
        }

        this.caps = {
          backend,
          modelId: spec.id,
          multilingual: spec.multilingual,
          benchMs,
          perfTier: verdict.perfTier,
        };
        return this.caps;
      } catch (err: unknown) {
        lastErr = err;
        if ((err as { code?: string })?.code === "device-too-slow") {
          throw err;
        }
        // Nếu WebGPU lỗi khởi tạo driver/shader thì tự động rơi xuống WASM ở vòng lặp kế tiếp
        await this.dispose();
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error("Không khởi tạo được model Whisper cục bộ");
  }

  public async transcribe(samples: Float32Array, lang: string): Promise<TranscribeChunkOutput> {
    if (!this.pipe || !this.caps) {
      throw new Error("Transcriber chưa được khởi tạo");
    }
    return this.runRawPipe(samples, this.caps.multilingual, lang);
  }

  public async dispose(): Promise<void> {
    const p = this.pipe as unknown as { dispose?: () => Promise<void> } | null;
    this.pipe = null;
    this.caps = null;
    if (p && typeof p.dispose === "function") {
      try {
        await p.dispose();
      } catch {
        // Ignored
      }
    }
  }

  private async runRawPipe(
    samples: Float32Array,
    multilingual: boolean,
    lang: string
  ): Promise<TranscribeChunkOutput> {
    const callOpts: Record<string, unknown> = {
      return_timestamps: true,
      chunk_length_s: 30,
    };
    // QUAN TRỌNG: Model .en của transformers.js sẽ ném lỗi nếu truyền task hoặc language!
    if (multilingual) {
      callOpts.task = "transcribe";
      const cleanLang = (lang || "").trim().toLowerCase();
      if (cleanLang && cleanLang !== "auto" && cleanLang !== "und") {
        callOpts.language = cleanLang.split(/[-_]/)[0];
      }
    }

    const raw = (await this.pipe!(samples, callOpts)) as {
      text?: string;
      chunks?: Array<{ timestamp?: [number, number | null]; text?: string }>;
      language?: string;
    };

    const chunks = Array.isArray(raw?.chunks)
      ? raw.chunks.map((c) => ({
          timestamp: (Array.isArray(c.timestamp) ? c.timestamp : [0, null]) as [
            number,
            number | null,
          ],
          text: (c.text || "").trim(),
        }))
      : [];

    return {
      text: (raw?.text || "").trim(),
      chunks,
      detectedLang: raw?.language
        ? normalizeDetectedLang(raw.language)
        : !multilingual
        ? "en"
        : lang !== "auto"
        ? normalizeDetectedLang(lang)
        : undefined,
    };
  }
}
