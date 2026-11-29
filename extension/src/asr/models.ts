/**
 * SubTrans Extension — Danh mục Model Whisper cục bộ, Ngôn ngữ hỗ trợ & Ngưỡng hiệu năng
 */

import type { AsrLocalModel, AsrSourceLang } from "../shared/settings";

export interface LocalModelSpec {
  id: string;
  label: string;
  multilingual: boolean;
  approxDownloadMb: number;
  webgpuDtype: {
    encoder_model: "fp32" | "fp16" | "q8";
    decoder_model_merged: "q4" | "q8" | "fp16";
  };
  wasmDtype: {
    encoder_model: "q8";
    decoder_model_merged: "q8";
  };
}

export const LOCAL_WHISPER_MODELS: Record<string, LocalModelSpec> = {
  "onnx-community/whisper-base": {
    id: "onnx-community/whisper-base",
    label: "Whisper Base (Đa ngôn ngữ)",
    multilingual: true,
    approxDownloadMb: 145,
    webgpuDtype: {
      encoder_model: "fp32",
      decoder_model_merged: "q4",
    },
    wasmDtype: {
      encoder_model: "q8",
      decoder_model_merged: "q8",
    },
  },
  "onnx-community/whisper-base.en": {
    id: "onnx-community/whisper-base.en",
    label: "Whisper Base (Tiếng Anh nhanh)",
    multilingual: false,
    approxDownloadMb: 142,
    webgpuDtype: {
      encoder_model: "fp32",
      decoder_model_merged: "q4",
    },
    wasmDtype: {
      encoder_model: "q8",
      decoder_model_merged: "q8",
    },
  },
  "onnx-community/whisper-tiny": {
    id: "onnx-community/whisper-tiny",
    label: "Whisper Tiny (Đa ngôn ngữ gọn nhẹ)",
    multilingual: true,
    approxDownloadMb: 75,
    webgpuDtype: {
      encoder_model: "fp32",
      decoder_model_merged: "q4",
    },
    wasmDtype: {
      encoder_model: "q8",
      decoder_model_merged: "q8",
    },
  },
  "onnx-community/whisper-tiny.en": {
    id: "onnx-community/whisper-tiny.en",
    label: "Whisper Tiny (Tiếng Anh gọn nhẹ)",
    multilingual: false,
    approxDownloadMb: 73,
    webgpuDtype: {
      encoder_model: "fp32",
      decoder_model_merged: "q4",
    },
    wasmDtype: {
      encoder_model: "q8",
      decoder_model_merged: "q8",
    },
  },
};

/** Chọn model Whisper cục bộ tối ưu theo backend (webgpu/wasm), ngôn ngữ và lựa chọn của người dùng */
export function pickLocalWhisperModel(
  backend: "webgpu" | "wasm",
  pref: AsrLocalModel,
  lang: AsrSourceLang | string
): LocalModelSpec {
  const isEnglishOnly = lang === "en";
  const tier: "base" | "tiny" =
    pref === "base" ? "base" : pref === "tiny" ? "tiny" : backend === "webgpu" ? "base" : "tiny";

  const key =
    tier === "base"
      ? isEnglishOnly
        ? "onnx-community/whisper-base.en"
        : "onnx-community/whisper-base"
      : isEnglishOnly
      ? "onnx-community/whisper-tiny.en"
      : "onnx-community/whisper-tiny";

  return LOCAL_WHISPER_MODELS[key];
}

export const DEVICE_GATE_LIMITS = {
  WEBGPU_OK_MS: 2600,
  WEBGPU_SLOW_MS: 4800,
  WASM_OK_MS: 4600,
  WASM_SLOW_MS: 7500,
} as const;

export const SUPPORTED_ASR_LANGUAGES: ReadonlyArray<{
  code: AsrSourceLang;
  label: string;
}> = [
  { code: "auto", label: "Tự phát hiện ngôn ngữ" },
  { code: "en", label: "Tiếng Anh (English)" },
  { code: "zh", label: "Tiếng Trung (中文)" },
  { code: "ja", label: "Tiếng Nhật (日本語)" },
  { code: "ko", label: "Tiếng Hàn (한국어)" },
  { code: "fr", label: "Tiếng Pháp (Français)" },
  { code: "de", label: "Tiếng Đức (Deutsch)" },
  { code: "es", label: "Tiếng Tây Ban Nha (Español)" },
  { code: "ru", label: "Tiếng Nga (Русский)" },
  { code: "pt", label: "Tiếng Bồ Đào Nha (Português)" },
  { code: "th", label: "Tiếng Thái (ไทย)" },
  { code: "id", label: "Tiếng Indonesia" },
];

const LANG_NAME_TO_CODE: Record<string, string> = {
  english: "en",
  chinese: "zh",
  mandarin: "zh",
  cantonese: "zh",
  japanese: "ja",
  korean: "ko",
  french: "fr",
  german: "de",
  spanish: "es",
  russian: "ru",
  portuguese: "pt",
  thai: "th",
  indonesian: "id",
  vietnamese: "vi",
  italian: "it",
  hindi: "hi",
  arabic: "ar",
};

/** Chuẩn hóa tên ngôn ngữ Whisper trả về ("english" / "zh-CN" / "ja") sang mã ISO-639-1 cho bộ dịch */
export function normalizeDetectedLang(raw?: string | null): string {
  if (!raw) return "auto";
  const lower = raw.trim().toLowerCase();
  if (!lower || lower === "auto" || lower === "und") return "auto";
  if (LANG_NAME_TO_CODE[lower]) return LANG_NAME_TO_CODE[lower];
  const short = lower.split(/[-_]/)[0];
  if (short.length === 2 || short.length === 3) return short;
  return "auto";
}
