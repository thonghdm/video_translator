/**
 * SubTrans Extension — Groq Cloud Whisper ASR Engine (`whisper-large-v3-turbo`)
 *
 * - Tốc độ nhận dạng siêu nhanh (~0.2–0.5s), hỗ trợ 99+ ngôn ngữ tự động (`auto`) hoặc chỉ định mã ISO.
 * - Mọi request đi qua `apiFetch` (`credentials: "omit"`, `cache: "no-store"`, `referrerPolicy: "no-referrer"`).
 * - Tự động che API key trong mọi thông báo lỗi (`sanitizeApiKey`).
 */

import { base64ToUint8 } from "../../asr/wav";
import { isAsrHallucination } from "../../asr/filter";
import { normalizeDetectedLang } from "../../asr/models";
import { apiFetch, createTimeoutSignal } from "./http";
import {
  CanceledError,
  DisabledError,
  NetworkError,
  RateLimitedError,
} from "./errors";
import { parseRetryAfter, sanitizeApiKey } from "./gemini";

export const GROQ_TRANSCRIPTIONS_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
export const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models";
export const DEFAULT_GROQ_ASR_MODEL = "whisper-large-v3-turbo";
const GROQ_TIMEOUT_MS = 12_000;
const GROQ_DNR_RULE_ID = 9102;

/**
 * Gỡ header `Origin: chrome-extension://...` trên request tới `api.groq.com`
 * vì Cloudflare WAF của Groq thường chặn HTTP 403 khi thấy Origin của browser extension.
 */
export async function ensureGroqHeaderRules(): Promise<void> {
  if (
    typeof chrome === "undefined" ||
    !chrome.declarativeNetRequest?.updateDynamicRules
  ) {
    return;
  }

  const rule: chrome.declarativeNetRequest.Rule = {
    id: GROQ_DNR_RULE_ID,
    priority: 1,
    action: {
      type: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType,
      requestHeaders: [
        {
          header: "Origin",
          operation: "remove" as chrome.declarativeNetRequest.HeaderOperation,
        },
      ],
    },
    condition: {
      urlFilter: "||api.groq.com/openai/v1/",
      resourceTypes: [
        "xmlhttprequest",
        "other",
      ] as chrome.declarativeNetRequest.ResourceType[],
    },
  };

  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [GROQ_DNR_RULE_ID],
      addRules: [rule],
    });
  } catch {
    // Bỏ qua trên môi trường không hỗ trợ DNR
  }
}

function extractGroqErrorDetail(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as { error?: { message?: string; code?: string } };
    if (parsed?.error?.message) return parsed.error.message;
  } catch {
    // Không phải JSON (vd: trang HTML Cloudflare 403)
  }
  return trimmed.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

export interface GroqTranscribeOptions {
  wavBase64: string;
  lang?: string; // "auto" hoặc mã ISO-639-1 ("en", "zh", "ja", "ko"...)
  promptHint?: string;
  signal?: AbortSignal;
}

export interface AsrTranscriptionOutput {
  text: string;
  detectedLang: string;
  segments: Array<{ start: number; end: number; text: string }>;
}

interface GroqVerboseJsonSegment {
  start?: number;
  end?: number;
  text?: string;
  no_speech_prob?: number;
}

interface GroqVerboseJsonResponse {
  text?: string;
  language?: string;
  segments?: GroqVerboseJsonSegment[];
}

export class GroqAsrEngine {
  private apiKey: string;
  private model: string;

  constructor(cfg: { apiKey: string; model?: string }) {
    this.apiKey = (cfg.apiKey || "").trim();
    this.model = (cfg.model || DEFAULT_GROQ_ASR_MODEL).trim();
  }

  public updateConfig(cfg: { apiKey?: string; model?: string }): void {
    if (cfg.apiKey !== undefined) this.apiKey = cfg.apiKey.trim();
    if (cfg.model !== undefined && cfg.model.trim()) this.model = cfg.model.trim();
  }

  public hasKey(): boolean {
    return this.apiKey.length > 0;
  }

  public async transcribe(opts: GroqTranscribeOptions): Promise<AsrTranscriptionOutput> {
    if (!this.apiKey) {
      throw new DisabledError("Chưa cấu hình Groq API key");
    }
    if (!opts.wavBase64) {
      return { text: "", detectedLang: opts.lang || "auto", segments: [] };
    }

    await ensureGroqHeaderRules();

    const wavBytes = base64ToUint8(opts.wavBase64);
    const wavArrayBuf = wavBytes.buffer.slice(
      wavBytes.byteOffset,
      wavBytes.byteOffset + wavBytes.byteLength
    ) as ArrayBuffer;
    const blob = new Blob([wavArrayBuf], { type: "audio/wav" });

    const form = new FormData();
    form.append("file", blob, "speech.wav");
    form.append("model", this.model || DEFAULT_GROQ_ASR_MODEL);
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");

    const normalizedLang = (opts.lang || "").trim().toLowerCase();
    if (normalizedLang && normalizedLang !== "auto" && normalizedLang !== "und") {
      form.append("language", normalizedLang.split(/[-_]/)[0]);
    }
    if (opts.promptHint && opts.promptHint.trim()) {
      form.append("prompt", opts.promptHint.trim().slice(-180));
    }

    const { signal, cleanup } = createTimeoutSignal(GROQ_TIMEOUT_MS, opts.signal);
    try {
      let res: Response;
      try {
        res = await apiFetch(GROQ_TRANSCRIPTIONS_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: form,
          signal,
        });
      } catch (err: unknown) {
        if (signal.aborted) {
          if (opts.signal?.aborted) throw new CanceledError("Đã hủy yêu cầu nhận dạng Groq");
          throw new Error("Groq Whisper quá thời gian chờ (timeout)");
        }
        throw new NetworkError(
          sanitizeApiKey(`Lỗi mạng Groq: ${(err as Error)?.message || String(err)}`, this.apiKey)
        );
      }

      if (res.status === 401) {
        const body = await res.text().catch(() => "");
        const detail = extractGroqErrorDetail(body);
        throw new DisabledError(
          sanitizeApiKey(
            `Groq API key không hợp lệ (HTTP 401)${detail ? `: ${detail}` : ""}`,
            this.apiKey
          )
        );
      }

      if (res.status === 403) {
        const body = await res.text().catch(() => "");
        const detail = extractGroqErrorDetail(body);
        throw new DisabledError(
          sanitizeApiKey(
            `Groq từ chối truy cập (HTTP 403)${detail ? `: ${detail}` : ""}`,
            this.apiKey
          )
        );
      }

      if (res.status === 429) {
        const retryMs = parseRetryAfter(res.headers.get("Retry-After")) ?? 10_000;
        throw new RateLimitedError("Groq Whisper tạm giới hạn tần suất (HTTP 429)", retryMs);
      }

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(
          sanitizeApiKey(`Groq HTTP ${res.status}: ${body.slice(0, 160)}`, this.apiKey)
        );
      }

      const data = (await res.json()) as GroqVerboseJsonResponse;
      const detectedLang = normalizeDetectedLang(
        data.language || (normalizedLang !== "auto" ? normalizedLang : "auto")
      );

      const validSegments: Array<{ start: number; end: number; text: string }> = [];
      if (Array.isArray(data.segments) && data.segments.length > 0) {
        for (const seg of data.segments) {
          if (typeof seg.no_speech_prob === "number" && seg.no_speech_prob > 0.8) {
            continue;
          }
          const t = (seg.text || "").replace(/\s+/g, " ").trim();
          if (!t || isAsrHallucination(t, 0.03)) continue;
          validSegments.push({
            start: typeof seg.start === "number" && Number.isFinite(seg.start) ? Math.max(0, seg.start) : 0,
            end: typeof seg.end === "number" && Number.isFinite(seg.end) ? Math.max(0, seg.end) : 0,
            text: t,
          });
        }
      } else if (typeof data.text === "string") {
        const t = data.text.replace(/\s+/g, " ").trim();
        if (t && !isAsrHallucination(t, 0.03)) {
          validSegments.push({ start: 0, end: 0, text: t });
        }
      }

      const joinedText = validSegments.map((s) => s.text).join(" ").trim();
      return {
        text: joinedText,
        detectedLang,
        segments: validSegments,
      };
    } finally {
      cleanup();
    }
  }

  /** Kiểm tra kết nối Groq API key từ Popup */
  public static async testConnection(
    apiKey: string
  ): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
    const cleanKey = (apiKey || "").trim();
    if (!cleanKey) {
      return { ok: false, error: "Vui lòng nhập Groq API key" };
    }
    await ensureGroqHeaderRules();
    const t0 = performance.now();
    const { signal, cleanup } = createTimeoutSignal(8000);
    try {
      const res = await apiFetch(GROQ_MODELS_URL, {
        method: "GET",
        headers: { Authorization: `Bearer ${cleanKey}` },
        signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const detail = extractGroqErrorDetail(body);
        return {
          ok: false,
          error: sanitizeApiKey(
            res.status === 401
              ? `Groq API key không hợp lệ hoặc đã thu hồi${detail ? ` (${detail})` : ""}`
              : res.status === 403
              ? `Groq từ chối truy cập (HTTP 403${detail ? `: ${detail}` : ""})`
              : `HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
            cleanKey
          ),
        };
      }
      return {
        ok: true,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      };
    } catch (err: unknown) {
      return {
        ok: false,
        error: sanitizeApiKey((err as Error)?.message || "Lỗi kết nối Groq", cleanKey),
      };
    } finally {
      cleanup();
    }
  }
}
