/**
 * SubTrans Extension — Giao thức MessagePort giữa Content Script và trang ASR Host (Whisper cục bộ)
 */

import type { AsrLocalModel, AsrSourceLang } from "../shared/settings";

export type ToHost =
  | {
      t: "init";
      model: AsrLocalModel;
      lang: AsrSourceLang | string;
      gen?: number;
    }
  | {
      t: "segment";
      samples: Float32Array;
      startMedia: number;
      endMedia: number;
      rms: number;
      hasLeadingOverlap: boolean;
      gen: number;
      prebuffer?: boolean;
    }
  | { t: "reset"; gen: number }
  | { t: "stop" };

export type FromHost =
  | { t: "progress"; phase: "download" | "load"; pct: number; modelId?: string }
  | {
      t: "ready";
      backend: "webgpu" | "wasm";
      model: string;
      benchMs?: number;
      perfTier?: "ok" | "slow";
    }
  | {
      t: "segments";
      items: Array<{ start: number; end: number; text: string }>;
      detectedLang?: string;
      gen: number;
    }
  | { t: "dropped"; total: number }
  | {
      t: "error";
      code:
        | "model-download"
        | "backend"
        | "no-webgpu"
        | "device-too-slow"
        | "oom"
        | "unknown";
      message: string;
    };
