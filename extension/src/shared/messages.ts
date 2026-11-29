/**
 * SubTrans Extension — Hợp đồng thông điệp giao tiếp (Messages)
 * Phù hợp với Mục 6.2 của PLAN.md
 */

import type {
  Cue,
  EngineError,
  EngineId,
  LineResult,
  Priority,
  TrackRef
} from "./types";
import type { SidecarFailReason, SidecarFile, SidecarMode } from "./driveTypes";

export type TtsVoice = "vi-VN-HoaiMyNeural" | "vi-VN-NamMinhNeural";

export type AsrUiState = "off" | "confirm" | "loading" | "listening" | "paused_hidden" | "error";

// Content -> Background (qua Port "subtrans")
export type C2B =
  | {
      type: "translate";
      reqId: string;
      trackKey: string;
      srcLang: string;
      lines: string[];
      priority: Priority;
      prefer?: EngineId;
    }
  | { type: "cancel"; reqId: string }
  | { type: "cache.load"; reqId: string; trackKey: string; sourceHash: string }
  | { type: "cache.saveTrack"; track: TrackRef; cues: Cue[]; sourceHash: string }
  | {
      type: "cache.saveLines";
      trackKey: string;
      engineKey: string;
      sourceHash: string;
      total: number;
      updates: Array<[number, string]>;
    }
  | { type: "fetchText"; reqId: string; url: string } // chỉ http(s), tối đa 2MB
  | { type: "drive.sidecar"; reqId: string; videoDocId?: string }
  | {
      type: "tts.synthesize";
      reqId: string;
      text: string;
      voice: TtsVoice;
      rate: string; // ví dụ "+0%", "+15%", "-10%"
    }
  | { type: "asr.claim" }
  | { type: "asr.release" }
  | {
      type: "asr.transcribe";
      reqId: string;
      wavBase64: string;
      lang: string;
      provider: "auto" | "groq" | "gemini";
      promptHint?: string;
    }
  | {
      type: "asr.tabCapture.start";
      reqId: string;
      streamId?: string;
      muted?: boolean;
    }
  | { type: "asr.tabCapture.setMute"; muted: boolean }
  | { type: "asr.tabCapture.stop" }
  | {
      type: "asr.prebuffer.start";
      reqId: string;
      url: string;
      candidateHlsUrls?: string[];
      playheadSec: number;
      gen: number;
    }
  | {
      type: "asr.prebuffer.playhead";
      playheadSec: number;
      gen: number;
      queueDepth?: number;
    }
  | { type: "asr.prebuffer.stop" };

// Background -> Content
export type B2C =
  | {
      type: "translate.result";
      reqId: string;
      results: LineResult[];
      error?: EngineError;
    }
  | {
      type: "cache.loaded";
      reqId: string;
      hit: boolean;
      cues?: Cue[];
      lines?: Record<string /*engineKey*/, (string | null)[]>;
    }
  | {
      type: "fetchText.result";
      reqId: string;
      ok: boolean;
      text?: string;
      error?: string;
    }
  | {
      type: "status";
      breakers: { api: BreakerView; cloud: BreakerView; deepl?: BreakerView };
      geminiReady: boolean;
      cloudAsrReady?: boolean;
    }
  | {
      type: "drive.sidecar.result";
      reqId: string;
      ok: true;
      mode: SidecarMode;
      en?: SidecarFile;
      vi?: SidecarFile;
      bi?: SidecarFile;
    }
  | {
      type: "drive.sidecar.result";
      reqId: string;
      ok: false;
      reason: SidecarFailReason;
      indexed?: number;
    }
  | {
      type: "tts.result";
      reqId: string;
      ok: boolean;
      audioBase64?: string;
      mime?: "audio/mpeg";
      error?: string;
    }
  | { type: "asr.yield" }
  | {
      type: "asr.transcribe.result";
      reqId: string;
      ok: boolean;
      text?: string;
      detectedLang?: string;
      segments?: Array<{ start: number; end: number; text: string }>;
      providerUsed?: "groq" | "gemini";
      error?: EngineError;
    }
  | {
      type: "asr.tabCapture.started";
      reqId: string;
      ok: boolean;
      error?: string;
      needsPopupGesture?: boolean;
    }
  | {
      type: "asr.tabCapture.chunk";
      pcmBase64: string;
      rms: number;
    }
  | {
      type: "asr.tabCapture.stopped";
      reason?: string;
    }
  | {
      type: "asr.prebuffer.started";
      reqId: string;
      ok: boolean;
      mode?: "mp4" | "hls";
      durationSec?: number;
      reason?: string;
    }
  | {
      type: "asr.prebuffer.segment";
      pcmBase64: string;
      startMedia: number;
      endMedia: number;
      rms: number;
      hasLeadingOverlap: boolean;
      bufferedUntil: number;
      gen: number;
    }
  | {
      type: "asr.prebuffer.progress";
      bufferedUntil: number;
      gen: number;
    }
  | {
      type: "asr.prebuffer.ended";
      reason?: string;
      error?: boolean;
      gen: number;
    };

export interface BreakerView {
  blocked: boolean;
  until: number; /* epoch ms, 0 nếu không khóa */
}

// Popup/Options -> Background (chrome.runtime.sendMessage, có trả lời)
export type UiReq =
  | { type: "update.acknowledge"; version: string }
  | { type: "status" }
  | { type: "gemini.test"; apiKey: string; model: string }
  | { type: "gemini.listModels"; apiKey: string }
  | { type: "deepl.test"; apiKey: string }
  | { type: "groq.test"; apiKey: string; model?: string }
  | { type: "cache.stats" }
  | { type: "cache.listRecent"; limit?: number }
  | { type: "cache.clear"; trackKey?: string }
  | { type: "tts.test"; voice: TtsVoice; rate?: string; text?: string };

// Popup -> Content của tab đang mở (chrome.tabs.sendMessage)
export type PopupToTab =
  | { type: "tab.status" }
  | {
      type: "tab.export";
      format: "srt" | "vtt";
      mode: "source" | "target" | "bilingual";
    }
  | {
      type: "tab.asr.toggle";
      forceTabCapture?: boolean;
      streamId?: string;
    }
  | {
      type: "tab.asr.setMute";
      muted: boolean;
    };

export interface TabStatus {
  active: boolean;
  hasVideo?: boolean;
  platform?: string;
  title?: string;
  total: number;
  translated: number;
  byEngine: { api: number; cloud: number };
  message?: string;
  asrState?: AsrUiState;
  asrBackend?: string;
  asrCaptureMode?: "element" | "tab" | "prebuffer";
  asrOutputMuted?: boolean;
}
