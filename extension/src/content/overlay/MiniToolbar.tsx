/**
 * SubTrans Extension — MiniToolbar trong Shadow DOM overlay
 * Phù hợp với Mục 7 (Phase 8) & Phase 10 (Nghe & dịch video không có phụ đề)
 */

import React, { useState, useRef, useEffect } from "react";
import {
  Upload,
  Download,
  ChevronDown,
  Keyboard,
  Info,
  Plus,
  Minus,
  Volume2,
  VolumeX,
  Subtitles,
  Loader2,
  Square,
} from "lucide-react";
import type { AsrOverlayView } from "./store";

export interface MiniToolbarProps {
  /** Hiện toolbar (chuột trên video hoặc có thông báo). Ẩn thì không chặn click của trang. */
  revealed?: boolean;
  offset: number;
  message: string | null;
  hasTrack: boolean;
  ttsEnabled?: boolean;
  asrAvailable?: boolean;
  asr?: AsrOverlayView;
  onOffsetChange: (delta: number) => void;
  onOffsetReset: () => void;
  onImportFile: (file: File) => void;
  onExport: (format: "srt" | "vtt", mode: "bilingual" | "target" | "source") => void;
  onToggleTts?: () => void;
  onToggleAsr?: () => void;
  onToggleAsrMuteOutput?: () => void;
  onConfirmModelDownload?: (accepted: boolean) => void;
}

export function MiniToolbar({
  revealed = true,
  offset,
  message,
  hasTrack,
  ttsEnabled = false,
  asrAvailable = false,
  asr = { state: "off" },
  onOffsetChange,
  onOffsetReset,
  onImportFile,
  onExport,
  onToggleTts,
  onToggleAsr,
  onToggleAsrMuteOutput,
  onConfirmModelDownload,
}: MiniToolbarProps) {
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [showShortcutsHelp, setShowShortcutsHelp] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!showExportMenu && !showShortcutsHelp) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setShowExportMenu(false);
        setShowShortcutsHelp(false);
      }
    };
    window.addEventListener("mousedown", handleClickOutside);
    return () => window.removeEventListener("mousedown", handleClickOutside);
  }, [showExportMenu, showShortcutsHelp]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onImportFile(file);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const formattedOffset = `${offset > 0 ? "+" : ""}${offset.toFixed(1)}s`;
  const isAsrBusyOrRunning =
    asr.state === "loading" || asr.state === "listening" || asr.state === "paused_hidden";
  const showAsrButton = asrAvailable || isAsrBusyOrRunning || asr.state === "confirm" || asr.state === "error";
  const forceReveal =
    revealed ||
    showExportMenu ||
    showShortcutsHelp ||
    Boolean(message) ||
    asr.state === "confirm" ||
    asr.state === "loading";

  return (
    <div
      ref={menuRef}
      data-testid="st-toolbar"
      data-revealed={forceReveal ? "true" : "false"}
      className={`absolute top-3 right-3 z-30 flex flex-col items-end gap-1.5 select-none transition-opacity duration-200 ${
        forceReveal ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"
      }`}
    >
      {/* Thanh công cụ chính */}
      <div className="flex items-center gap-1.5 bg-black/85 hover:bg-black/95 backdrop-blur-md border border-white/15 rounded-lg px-2 py-1 shadow-2xl text-xs text-neutral-200 transition-all opacity-80 hover:opacity-100">
        <input
          ref={fileInputRef}
          type="file"
          accept=".srt,.vtt"
          style={{ display: "none" }}
          onChange={handleFileChange}
        />

        {/* Nút Dịch sub tách riêng cho video không có phụ đề (chỉ tạo & dịch chữ phụ đề) */}
        {showAsrButton && (
          <>
            <button
              onClick={() => onToggleAsr?.()}
              data-testid="st-asr-toggle"
              className={`flex items-center gap-1 px-1.5 py-0.5 rounded transition text-[11px] font-medium ${
                isAsrBusyOrRunning
                  ? "bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 hover:bg-rose-500/25 hover:text-rose-200 hover:border-rose-500/40"
                  : "bg-amber-500/15 text-amber-300 border border-amber-500/35 hover:bg-amber-500/25"
              }`}
              title={
                isAsrBusyOrRunning
                  ? "Đang dịch phụ đề trực tiếp — bấm để dừng"
                  : "Tạo và dịch phụ đề tiếng Việt trực tiếp cho video không có sub (không bật thuyết minh)"
              }
            >
              {asr.state === "loading" ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 text-cyan-400 animate-spin" />
                  <span>{typeof asr.pct === "number" ? `Nạp ${asr.pct}%` : "Đang nạp..."}</span>
                </>
              ) : isAsrBusyOrRunning ? (
                <>
                  <Square className="w-3 h-3 text-cyan-300 fill-current" />
                  <span>
                    {asr.state === "paused_hidden"
                      ? "Tạm ngưng"
                      : asr.captureMode === "prebuffer" &&
                        typeof asr.bufferedAheadSec === "number" &&
                        asr.bufferedAheadSec >= 1
                      ? `Dịch sub (⚡+${asr.bufferedAheadSec}s)`
                      : `Dịch sub${asr.backend ? ` (${asr.backend})` : ""}`}
                  </span>
                </>
              ) : (
                <>
                  <Subtitles className="w-3.5 h-3.5 text-amber-400" />
                  <span>Dịch sub</span>
                </>
              )}
            </button>

            {/* Nút tách riêng: Tắt tiếng loa gốc (chỉ xem sub im lặng, AI vẫn nhận diện bình thường) */}
            {isAsrBusyOrRunning && (
              <button
                onClick={() => onToggleAsrMuteOutput?.()}
                data-testid="st-asr-mute-output"
                className={`flex items-center gap-1 px-1.5 py-0.5 rounded transition text-[11px] font-medium ${
                  asr.outputMuted
                    ? "bg-rose-500/20 text-rose-300 border border-rose-500/40 hover:bg-rose-500/30"
                    : "hover:bg-white/10 text-neutral-300 hover:text-white"
                }`}
                title={
                  asr.outputMuted
                    ? "Đang tắt tiếng loa (chỉ xem sub im lặng) — bấm để bật lại tiếng video"
                    : "Tắt tiếng loa video để chỉ xem sub im lặng (phụ đề vẫn tiếp tục dịch bình thường)"
                }
              >
                {asr.outputMuted ? (
                  <VolumeX className="w-3.5 h-3.5 text-rose-400" />
                ) : (
                  <Volume2 className="w-3.5 h-3.5 text-neutral-400" />
                )}
                <span>{asr.outputMuted ? "Đang tắt loa" : "Tắt loa"}</span>
              </button>
            )}

            <div className="w-[1px] h-3.5 bg-white/20 my-auto" />
          </>
        )}

        {/* Nút Nhập File */}
        <button
          onClick={() => fileInputRef.current?.click()}
          className="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/10 hover:text-amber-300 transition text-[11px] font-medium"
          title="Nhập file phụ đề .srt hoặc .vtt cho video này"
        >
          <Upload className="w-3.5 h-3.5 text-amber-400" />
          <span>Nhập</span>
        </button>

        {/* Nút Xuất File */}
        <div className="relative">
          <button
            onClick={() => {
              setShowExportMenu(!showExportMenu);
              setShowShortcutsHelp(false);
            }}
            disabled={!hasTrack}
            className="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/10 hover:text-amber-300 disabled:opacity-40 transition text-[11px] font-medium"
            title={hasTrack ? "Xuất phụ đề video này" : "Chưa có phụ đề để xuất"}
          >
            <Download className="w-3.5 h-3.5 text-cyan-400" />
            <span>Xuất</span>
            <ChevronDown className="w-3 h-3 text-neutral-400" />
          </button>

          {showExportMenu && (
            <div className="absolute top-full right-0 mt-1.5 w-44 bg-neutral-900 border border-neutral-700 rounded-lg shadow-2xl p-1.5 z-40 text-xs space-y-1">
              <div className="px-1.5 py-0.5 text-[10px] uppercase font-bold text-neutral-400 border-b border-neutral-800">
                Định dạng SRT
              </div>
              <button
                onClick={() => {
                  onExport("srt", "bilingual");
                  setShowExportMenu(false);
                }}
                className="w-full text-left px-2 py-1 rounded hover:bg-white/10 text-neutral-200 transition"
              >
                SRT Song ngữ
              </button>
              <button
                onClick={() => {
                  onExport("srt", "target");
                  setShowExportMenu(false);
                }}
                className="w-full text-left px-2 py-1 rounded hover:bg-white/10 text-neutral-200 transition"
              >
                SRT Tiếng Việt
              </button>
              <button
                onClick={() => {
                  onExport("srt", "source");
                  setShowExportMenu(false);
                }}
                className="w-full text-left px-2 py-1 rounded hover:bg-white/10 text-neutral-200 transition"
              >
                SRT Bản gốc
              </button>

              <div className="px-1.5 py-0.5 text-[10px] uppercase font-bold text-neutral-400 border-b border-neutral-800 pt-1">
                Định dạng WebVTT
              </div>
              <button
                onClick={() => {
                  onExport("vtt", "bilingual");
                  setShowExportMenu(false);
                }}
                className="w-full text-left px-2 py-1 rounded hover:bg-white/10 text-neutral-200 transition"
              >
                VTT Song ngữ
              </button>
              <button
                onClick={() => {
                  onExport("vtt", "target");
                  setShowExportMenu(false);
                }}
                className="w-full text-left px-2 py-1 rounded hover:bg-white/10 text-neutral-200 transition"
              >
                VTT Tiếng Việt
              </button>
              <button
                onClick={() => {
                  onExport("vtt", "source");
                  setShowExportMenu(false);
                }}
                className="w-full text-left px-2 py-1 rounded hover:bg-white/10 text-neutral-200 transition"
              >
                VTT Bản gốc
              </button>
            </div>
          )}
        </div>

        <div className="w-[1px] h-3.5 bg-white/20 my-auto" />

        {/* Nút Bật/Tắt Thuyết minh tiếng Việt */}
        <button
          onClick={() => onToggleTts?.()}
          disabled={!hasTrack}
          data-testid="st-tts-toggle"
          className={`flex items-center gap-1 px-1.5 py-0.5 rounded transition text-[11px] font-medium disabled:opacity-40 ${
            ttsEnabled
              ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 hover:bg-emerald-500/30"
              : "hover:bg-white/10 text-neutral-300 hover:text-white"
          }`}
          title={
            ttsEnabled
              ? "Đang bật thuyết minh tiếng Việt (phím D để tắt)"
              : "Bật thuyết minh tiếng Việt (phím D)"
          }
        >
          {ttsEnabled ? (
            <Volume2 className="w-3.5 h-3.5 text-emerald-400" />
          ) : (
            <VolumeX className="w-3.5 h-3.5 text-neutral-400" />
          )}
          <span>Thuyết minh</span>
        </button>

        <div className="w-[1px] h-3.5 bg-white/20 my-auto" />

        {/* Chỉnh lệch thời gian (Offset) */}
        <div className="flex items-center gap-1">
          <button
            onClick={() => onOffsetChange(-0.1)}
            className="p-0.5 rounded hover:bg-white/10 text-neutral-300 hover:text-white transition"
            title="Lùi 0.1 giây (phím G)"
          >
            <Minus className="w-3 h-3" />
          </button>

          <button
            onClick={onOffsetReset}
            className={`font-mono text-[11px] px-1 py-0.5 rounded hover:bg-white/10 transition ${
              offset !== 0 ? "text-amber-300 font-bold" : "text-neutral-400"
            }`}
            title="Độ lệch thời gian hiện tại. Bấm để đặt lại về 0s (Phím G: -0.1s, H: +0.1s)"
          >
            {formattedOffset}
          </button>

          <button
            onClick={() => onOffsetChange(0.1)}
            className="p-0.5 rounded hover:bg-white/10 text-neutral-300 hover:text-white transition"
            title="Tiến 0.1 giây (phím H)"
          >
            <Plus className="w-3 h-3" />
          </button>
        </div>

        {/* Phím tắt trợ giúp */}
        <button
          onClick={() => {
            setShowShortcutsHelp(!showShortcutsHelp);
            setShowExportMenu(false);
          }}
          className="p-0.5 rounded hover:bg-white/10 text-neutral-400 hover:text-white transition ml-0.5"
          title="Phím tắt: V (chế độ phụ đề), D (thuyết minh), G/H (chỉnh lệch thời gian)"
        >
          <Keyboard className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Hộp xác nhận tải model Whisper cục bộ lần đầu */}
      {asr.state === "confirm" && (
        <div
          data-testid="st-asr-confirm"
          className="bg-neutral-900/95 border border-amber-500/40 rounded-lg shadow-2xl p-3 text-xs text-neutral-200 space-y-2 max-w-[300px]"
        >
          <div className="font-semibold text-amber-300 flex items-center gap-1.5">
            <Subtitles className="w-3.5 h-3.5 shrink-0" />
            <span>Tải model Whisper chạy trên máy?</span>
          </div>
          <p className="text-[11px] text-neutral-300 leading-relaxed">
            {asr.note ||
              `Lần đầu dùng chế độ miễn phí không cần API key, tiện ích sẽ tải model (~${asr.confirmApproxMb ?? 145} MB) từ huggingface.co và lưu đệm trên máy.`}
          </p>
          <div className="flex items-center justify-end gap-2 pt-0.5">
            <button
              onClick={() => onConfirmModelDownload?.(false)}
              data-testid="st-asr-confirm-cancel"
              className="px-2.5 py-1 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300 text-[11px] transition"
            >
              Hủy
            </button>
            <button
              onClick={() => onConfirmModelDownload?.(true)}
              data-testid="st-asr-confirm-ok"
              className="px-2.5 py-1 rounded bg-amber-500/25 hover:bg-amber-500/35 border border-amber-500/50 text-amber-200 font-medium text-[11px] transition"
            >
              Đồng ý tải & Nghe
            </button>
          </div>
        </div>
      )}

      {/* Popover trợ giúp phím tắt */}
      {showShortcutsHelp && (
        <div className="bg-neutral-900 border border-neutral-700 rounded-lg shadow-2xl p-2.5 text-xs text-neutral-300 space-y-1.5 w-56">
          <div className="font-semibold text-white border-b border-neutral-800 pb-1 flex items-center gap-1.5">
            <Keyboard className="w-3.5 h-3.5 text-amber-400" />
            <span>Phím tắt SubTrans</span>
          </div>
          <div className="flex justify-between items-center text-[11px]">
            <span className="font-mono bg-neutral-800 px-1.5 py-0.5 rounded text-amber-300 font-bold">
              V
            </span>
            <span>Chuyển chế độ phụ đề</span>
          </div>
          <div className="flex justify-between items-center text-[11px]">
            <span className="font-mono bg-neutral-800 px-1.5 py-0.5 rounded text-emerald-300 font-bold">
              D
            </span>
            <span>Bật/tắt thuyết minh tiếng Việt</span>
          </div>
          <div className="flex justify-between items-center text-[11px]">
            <span className="font-mono bg-neutral-800 px-1.5 py-0.5 rounded text-amber-300 font-bold">
              G
            </span>
            <span>Lùi phụ đề 0.1s</span>
          </div>
          <div className="flex justify-between items-center text-[11px]">
            <span className="font-mono bg-neutral-800 px-1.5 py-0.5 rounded text-amber-300 font-bold">
              H
            </span>
            <span>Tiến phụ đề 0.1s</span>
          </div>
        </div>
      )}

      {/* Ghi chú ASR (cảnh báo tốc độ > 1.25x, tiến trình tải, hoặc cảnh báo rớt đoạn) */}
      {asr.state !== "off" && asr.state !== "confirm" && asr.note && (
        <div
          data-testid="st-asr-note"
          className={`flex items-center gap-1.5 max-w-[300px] px-2.5 py-1 bg-black/90 rounded-lg text-[11px] shadow-lg border ${
            asr.state === "error"
              ? "text-rose-200 border-rose-500/40"
              : "text-cyan-200 border-cyan-500/30"
          }`}
        >
          <Info className="w-3 h-3 shrink-0 text-cyan-400" />
          <span className="line-clamp-2">{asr.note}</span>
        </div>
      )}

      {/* Vùng thông báo trạng thái chung */}
      {message && (
        <div className="flex items-center gap-1.5 max-w-[280px] px-2.5 py-1 bg-black/90 text-neutral-200 border border-amber-500/30 rounded-lg text-[11px] shadow-lg">
          <Info className="w-3 h-3 text-amber-400 shrink-0" />
          <span className="truncate">{message}</span>
        </div>
      )}
    </div>
  );
}
