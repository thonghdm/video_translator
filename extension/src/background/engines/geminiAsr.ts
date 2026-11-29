/**
 * SubTrans Extension — Gemini Multimodal Audio ASR Engine
 *
 * Cho phép người dùng đã có sẵn Gemini API key nhận diện giọng nói đa ngôn ngữ ngay lập tức
 * mà không bắt buộc phải tạo thêm key khác hay tải model nặng về máy.
 */

import { isAsrHallucination } from "../../asr/filter";
import { normalizeDetectedLang } from "../../asr/models";
import { apiFetch, createTimeoutSignal } from "./http";
import {
  CanceledError,
  DisabledError,
  NetworkError,
  RateLimitedError,
} from "./errors";
import { parseRetryAfter, parseRetryDelayFromBody, sanitizeApiKey } from "./gemini";
import type { AsrTranscriptionOutput } from "./groqAsr";

const GEMINI_ASR_TIMEOUT_MS = 12_000;

const GEMINI_ASR_PROMPT =
  'Transcribe the spoken words in this audio clip verbatim in its original spoken language. Do NOT translate. If there is no clear human speech (only silence, music, or noise), return {"text":"","lang":""}. Otherwise return strict JSON only: {"text":"...","lang":"<2-letter ISO-639-1 code>"}.';

export class GeminiAsrEngine {
  constructor(
    private getConfig: () => { apiKey: string; model: string; endpoint: string }
  ) {}

  public hasKey(): boolean {
    return Boolean(this.getConfig().apiKey.trim());
  }

  public async transcribe(opts: {
    wavBase64: string;
    lang?: string;
    signal?: AbortSignal;
  }): Promise<AsrTranscriptionOutput> {
    const cfg = this.getConfig();
    const apiKey = cfg.apiKey.trim();
    if (!apiKey) {
      throw new DisabledError("Chưa cấu hình Gemini API key");
    }
    if (!opts.wavBase64) {
      return { text: "", detectedLang: opts.lang || "auto", segments: [] };
    }

    const baseEndpoint = cfg.endpoint.replace(/\/+$/, "");
    const model = cfg.model.replace(/^models\//, "") || "gemini-2.5-flash";
    const url = `${baseEndpoint}/${encodeURIComponent(model)}:generateContent`;

    const langHint =
      opts.lang && opts.lang !== "auto"
        ? ` Expected spoken language code: "${opts.lang}".`
        : "";

    const body = {
      contents: [
        {
          role: "user",
          parts: [
            { text: GEMINI_ASR_PROMPT + langHint },
            {
              inlineData: {
                mimeType: "audio/wav",
                data: opts.wavBase64,
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
      },
    };

    const { signal, cleanup } = createTimeoutSignal(GEMINI_ASR_TIMEOUT_MS, opts.signal);
    try {
      let res: Response;
      try {
        res = await apiFetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (err: unknown) {
        if (signal.aborted) {
          if (opts.signal?.aborted) throw new CanceledError("Đã hủy yêu cầu Gemini ASR");
          throw new Error("Gemini ASR quá thời gian chờ");
        }
        throw new NetworkError(
          sanitizeApiKey(`Lỗi mạng Gemini ASR: ${(err as Error)?.message || String(err)}`, apiKey)
        );
      }

      if (res.status === 400 || res.status === 401 || res.status === 403) {
        const errText = await res.text().catch(() => "");
        if (res.status === 401 || res.status === 403 || /API_KEY_INVALID/i.test(errText)) {
          throw new DisabledError(sanitizeApiKey("Gemini API key không hợp lệ", apiKey));
        }
        throw new Error(sanitizeApiKey(`Gemini ASR HTTP ${res.status}: ${errText.slice(0, 140)}`, apiKey));
      }

      if (res.status === 429) {
        const errText = await res.text().catch(() => "");
        const retryMs =
          parseRetryAfter(res.headers.get("Retry-After")) ??
          parseRetryDelayFromBody(errText) ??
          15_000;
        throw new RateLimitedError("Gemini ASR vượt giới hạn quota (HTTP 429)", retryMs);
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(sanitizeApiKey(`Gemini ASR HTTP ${res.status}: ${errText.slice(0, 140)}`, apiKey));
      }

      const json = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const rawText = json.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
      let parsedText = "";
      let parsedLang = opts.lang || "auto";

      try {
        const cleaned = rawText
          .replace(/^```json\s*/i, "")
          .replace(/^```\s*/i, "")
          .replace(/\s*```$/, "")
          .trim();
        const obj = JSON.parse(cleaned) as { text?: string; lang?: string };
        parsedText = (obj.text || "").replace(/\s+/g, " ").trim();
        parsedLang = normalizeDetectedLang(obj.lang || opts.lang);
      } catch {
        parsedText = rawText.replace(/\s+/g, " ").trim();
      }

      if (!parsedText || isAsrHallucination(parsedText, 0.03)) {
        return { text: "", detectedLang: parsedLang, segments: [] };
      }

      return {
        text: parsedText,
        detectedLang: parsedLang,
        segments: [{ start: 0, end: 0, text: parsedText }],
      };
    } finally {
      cleanup();
    }
  }
}
