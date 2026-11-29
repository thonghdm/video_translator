/**
 * SubTrans Extension — Khu vực cài đặt Nghe & Dịch video không có phụ đề (ASR)
 * Dùng chung cho cả Popup (compact accordion) và trang Options đầy đủ.
 */

import { useState } from "react";
import {
  Headphones,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  ExternalLink,
  CheckCircle2,
  XCircle,
  Trash2,
} from "lucide-react";
import type {
  AsrCaptureMode,
  AsrLocalModel,
  AsrProvider,
  AsrSourceLang,
  Settings,
} from "./settings";
import type { UiReq } from "./messages";
import { SUPPORTED_ASR_LANGUAGES } from "../asr/models";

export interface AsrSettingsSectionProps {
  asr: Settings["asr"];
  hasGeminiKey?: boolean;
  onChange: (next: Settings["asr"]) => void;
  compact?: boolean;
}

/** Xóa các cache model Whisper của @huggingface/transformers trong Cache API của extension origin */
export async function clearDownloadedWhisperModels(): Promise<number> {
  if (typeof globalThis.caches === "undefined" || !globalThis.caches?.keys) {
    return 0;
  }
  const names = await globalThis.caches.keys();
  let removed = 0;
  for (const name of names) {
    if (/transformers|huggingface|onnx|whisper/i.test(name)) {
      const ok = await globalThis.caches.delete(name);
      if (ok) removed++;
    }
  }
  return removed;
}

export function AsrSettingsSection({
  asr,
  hasGeminiKey = false,
  onChange,
  compact = false,
}: AsrSettingsSectionProps) {
  const [expanded, setExpanded] = useState(!compact);
  const [showGroqKey, setShowGroqKey] = useState(false);
  const [groqTest, setGroqTest] = useState<{
    loading: boolean;
    ok?: boolean;
    latencyMs?: number;
    error?: string;
  } | null>(null);
  const [clearMsg, setClearMsg] = useState<string | null>(null);

  const handleTestGroq = async () => {
    if (!asr.groqApiKey) {
      setGroqTest({
        loading: false,
        ok: false,
        error: "Vui lòng nhập Groq API key trước",
      });
      return;
    }
    setGroqTest({ loading: true });
    try {
      const res = (await chrome.runtime.sendMessage({
        type: "groq.test",
        apiKey: asr.groqApiKey,
        model: asr.groqModel,
      } as UiReq)) as { ok: boolean; latencyMs?: number; error?: string };
      setGroqTest({
        loading: false,
        ok: res.ok,
        latencyMs: res.latencyMs,
        error: res.error,
      });
    } catch (err: unknown) {
      setGroqTest({
        loading: false,
        ok: false,
        error: (err as Error)?.message || "Lỗi kiểm tra kết nối",
      });
    }
  };

  const handleClearModels = async () => {
    try {
      const count = await clearDownloadedWhisperModels();
      onChange({ ...asr, modelConsentAccepted: false });
      setClearMsg(
        count > 0
          ? `Đã xóa bộ nhớ đệm model Whisper (${count} kho cache)`
          : "Đã đặt lại trạng thái model (chưa có model nào lưu trên máy)"
      );
      setTimeout(() => setClearMsg(null), 3500);
    } catch {
      setClearMsg("Không xóa được cache model");
    }
  };

  const activeBadge =
    asr.provider === "groq" || (asr.provider === "auto" && asr.groqApiKey)
      ? "Groq Cloud"
      : asr.provider === "gemini" || (asr.provider === "auto" && hasGeminiKey)
      ? "Gemini Audio"
      : "Whisper trên máy";

  const body = (
    <div className={compact ? "p-3 border-t border-player-border space-y-2.5" : "space-y-4"}>
      {/* Bật nút Dịch sub trên thanh công cụ video */}
      <label className="flex items-center justify-between cursor-pointer text-xs text-neutral-300 hover:text-white">
        <span>Hiện nút &ldquo;Dịch sub&rdquo; trên video không có phụ đề</span>
        <input
          type="checkbox"
          checked={asr.enabled}
          onChange={(e) => onChange({ ...asr, enabled: e.target.checked })}
          className="w-4 h-4 accent-amber-400 rounded cursor-pointer"
        />
      </label>

      {/* Tùy chọn tách riêng: Tắt tiếng loa khi dịch sub (chỉ xem phụ đề im lặng) */}
      <label className="flex items-center justify-between cursor-pointer text-xs text-neutral-300 hover:text-white">
        <span>Tắt tiếng loa khi dịch sub (chỉ xem phụ đề, không nghe tiếng gốc)</span>
        <input
          type="checkbox"
          checked={asr.muteOutputWhileAsr}
          onChange={(e) => onChange({ ...asr, muteOutputWhileAsr: e.target.checked })}
          className="w-4 h-4 accent-amber-400 rounded cursor-pointer"
        />
      </label>

      {/* Ngôn ngữ gốc của video */}
      <div className="space-y-1">
        <label className="block text-[11px] font-medium text-neutral-300">
          Ngôn ngữ gốc trong video
        </label>
        <select
          value={asr.sourceLang}
          onChange={(e) =>
            onChange({ ...asr, sourceLang: e.target.value as AsrSourceLang })
          }
          className="w-full bg-player-bg border border-player-border rounded px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-amber-400"
        >
          {SUPPORTED_ASR_LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>
              {l.label}
            </option>
          ))}
        </select>
      </div>

      {/* Engine nhận diện giọng nói */}
      <div className="space-y-1">
        <label className="block text-[11px] font-medium text-neutral-300">
          Engine nhận diện giọng nói (Speech-to-Text)
        </label>
        <select
          value={asr.provider}
          onChange={(e) =>
            onChange({ ...asr, provider: e.target.value as AsrProvider })
          }
          className="w-full bg-player-bg border border-player-border rounded px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-amber-400"
        >
          <option value="auto">
            Tự động (Groq / Gemini nếu có key → không có thì chạy Whisper trên máy)
          </option>
          <option value="groq">Groq Whisper Cloud (Siêu tốc, đa ngôn ngữ)</option>
          <option value="gemini">Gemini Audio Cloud (Dùng chung Gemini API key)</option>
          <option value="local">Whisper trên trình duyệt (WebGPU — Miễn phí, không cần key)</option>
        </select>
      </div>

      {/* Cấu hình Groq API Key (hiện khi auto hoặc groq) */}
      {(asr.provider === "auto" || asr.provider === "groq") && (
        <div className="space-y-1.5 p-2.5 rounded-lg bg-player-bg/80 border border-player-border">
          <div className="flex justify-between items-center text-[11px]">
            <span className="text-neutral-300 font-medium">Groq API Key (tùy chọn, siêu tốc)</span>
            <a
              href="https://console.groq.com/keys"
              target="_blank"
              rel="noreferrer"
              className="text-amber-400 hover:text-amber-300 inline-flex items-center gap-0.5 text-[10px]"
            >
              Lấy key miễn phí <ExternalLink className="w-2.5 h-2.5" />
            </a>
          </div>
          <div className="relative">
            <input
              type={showGroqKey ? "text" : "password"}
              value={asr.groqApiKey}
              onChange={(e) => {
                setGroqTest(null);
                onChange({ ...asr, groqApiKey: e.target.value.trim() });
              }}
              placeholder="gsk_..."
              className="w-full bg-player-surface border border-player-border rounded px-2.5 py-1 text-xs text-white focus:outline-none focus:border-amber-400 pr-8"
            />
            <button
              type="button"
              onClick={() => setShowGroqKey(!showGroqKey)}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-white"
            >
              {showGroqKey ? (
                <EyeOff className="w-3.5 h-3.5" />
              ) : (
                <Eye className="w-3.5 h-3.5" />
              )}
            </button>
          </div>

          <button
            type="button"
            onClick={handleTestGroq}
            disabled={groqTest?.loading || !asr.groqApiKey}
            className="w-full py-1 rounded bg-player-control border border-player-border text-xs text-neutral-200 hover:text-white disabled:opacity-40 font-medium transition"
          >
            {groqTest?.loading ? "Đang kiểm tra Groq..." : "Kiểm tra Groq Key"}
          </button>

          {groqTest && !groqTest.loading && (
            <div
              className={`p-1.5 rounded text-[11px] flex items-center gap-1.5 ${
                groqTest.ok
                  ? "bg-emerald-500/15 border border-emerald-500/30 text-emerald-300"
                  : "bg-rose-500/15 border border-rose-500/30 text-rose-300"
              }`}
            >
              {groqTest.ok ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>✓ Groq sẵn sàng ({groqTest.latencyMs}ms)</span>
                </>
              ) : (
                <>
                  <XCircle className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{groqTest.error || "Lỗi kết nối Groq"}</span>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tùy chọn thu âm & Whisper cục bộ */}
      <div className="grid grid-cols-1 gap-2.5">
        <div className="space-y-1">
          <label className="block text-[11px] font-medium text-neutral-300">
            Chế độ thu âm trang web (CORS CDN)
          </label>
          <select
            value={asr.captureMode}
            onChange={(e) =>
              onChange({ ...asr, captureMode: e.target.value as AsrCaptureMode })
            }
            className="w-full bg-player-bg border border-player-border rounded px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-amber-400"
          >
            <option value="auto">
              Tự động (Ưu tiên thẻ video, tự chuyển sang Thu âm Tab khi gặp CDN khác miền)
            </option>
            <option value="tab">Luôn thu âm toàn Tab (Bắt được mọi web trên Chrome/Edge/Cốc Cốc)</option>
            <option value="element">Chỉ bắt trực tiếp thẻ &lt;video&gt; (Tương thích Firefox)</option>
          </select>
        </div>

        {(asr.provider === "local" || asr.provider === "auto") && (
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-neutral-300">
              Kích thước model Whisper trên máy
            </label>
            <select
              value={asr.localModel}
              onChange={(e) =>
                onChange({ ...asr, localModel: e.target.value as AsrLocalModel })
              }
              className="w-full bg-player-bg border border-player-border rounded px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-amber-400"
            >
              <option value="auto">Tự động (WebGPU → Base ~145 MB, WASM → Tiny ~75 MB)</option>
              <option value="base">Whisper Base (~145 MB — Chính xác hơn)</option>
              <option value="tiny">Whisper Tiny (~75 MB — Nhẹ và nhanh hơn)</option>
            </select>
          </div>
        )}
      </div>

      {/* Nút xóa model đã tải trong Options (hoặc khi mở rộng) */}
      {!compact && (
        <div className="pt-2 border-t border-player-border flex items-center justify-between gap-3">
          <p className="text-[11px] text-neutral-400">
            Âm thanh khi dùng Whisper trên máy không bao giờ rời trình duyệt. Ở chế độ Cloud, chỉ đoạn giọng nói ngắn được gửi tới Groq/Gemini để nhận dạng.
          </p>
          <button
            type="button"
            data-testid="st-clear-whisper-models"
            onClick={() => void handleClearModels()}
            className="shrink-0 px-2.5 py-1.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30 hover:bg-rose-500/25 text-xs font-medium flex items-center gap-1.5 transition"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Xóa model đã tải</span>
          </button>
        </div>
      )}

      {clearMsg && (
        <div className="p-2 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[11px]">
          {clearMsg}
        </div>
      )}
    </div>
  );

  if (compact) {
    return (
      <div className="rounded-lg bg-player-surface border border-player-border overflow-hidden">
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="w-full flex items-center justify-between px-3 py-2 text-xs font-semibold text-neutral-300 hover:text-white transition"
        >
          <span className="flex items-center gap-1.5">
            <Headphones className="w-3.5 h-3.5 text-amber-400" />
            <span>Video không có sub (ASR)</span>
            <span className="text-[10px] px-1.5 py-0.2 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
              {activeBadge}
            </span>
          </span>
          {expanded ? (
            <ChevronUp className="w-3.5 h-3.5" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5" />
          )}
        </button>
        {expanded && body}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between border-b border-player-border pb-2.5">
        <div className="flex items-center gap-2 text-white font-semibold text-sm">
          <Headphones className="w-4 h-4 text-amber-400" />
          <span>Nghe &amp; Dịch Video Không Có Phụ Đề (ASR Đa Ngôn Ngữ)</span>
        </div>
        <span className="text-[11px] px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
          Đang chọn: {activeBadge}
        </span>
      </div>
      {body}
    </div>
  );
}
