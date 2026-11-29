/**
 * SubTrans Extension — Xử lý kết nối và thông điệp trong Background (Messaging)
 * Phù hợp với Mục 6.2 và Phase 2, Phase 3 & Phase 10 (ASR) của PLAN.md
 */

import type { B2C, BreakerView, C2B, UiReq } from "../shared/messages";
import type { TranslationRouter } from "./router";
import { GeminiEngine } from "./engines/gemini";
import { DeepLEngine } from "./engines/deepl";
import { GroqAsrEngine, type AsrTranscriptionOutput } from "./engines/groqAsr";
import type { GeminiAsrEngine } from "./engines/geminiAsr";
import {
  CanceledError,
  DisabledError,
  classifyErr,
  retryAfterOf,
} from "./engines/errors";
import { synthesizeEdgeTts } from "./engines/edgeTts";
import type { CircuitBreaker } from "../shared/breaker";
import type { StateManager } from "./state";
import { apiFetch, createTimeoutSignal } from "./engines/http";
import type { SubtransDB } from "./cache/db";
import type { DriveSidecarService } from "./drive/sidecarService";
import type {
  AsrCoordinatorService,
  OffscreenBgAsrMessage,
  OffscreenBgPrebufferMessage,
} from "./asr/tabCaptureService";
import { acknowledgeUpdate } from "./updates";

/** postMessage an toàn: port có thể đã ngắt (tab đóng, content reload) → bỏ qua, không ném lỗi */
export function safePost(port: chrome.runtime.Port, msg: B2C): boolean {
  try {
    port.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

export interface MessagingAsrDeps {
  groq: GroqAsrEngine;
  geminiAsr: GeminiAsrEngine;
  coordinator: AsrCoordinatorService;
}

export class MessagingHub {
  /** Resolve khi SW đã restore state + nạp settings; handler luôn chờ promise này trước khi xử lý */
  private ready: Promise<void> = Promise.resolve();
  private activePorts = new Set<chrome.runtime.Port>();
  private inFlightByPort = new Map<chrome.runtime.Port, Map<string, AbortController>>();

  constructor(
    private router: TranslationRouter,
    private gtxBreaker: CircuitBreaker,
    private geminiBreaker: CircuitBreaker,
    private geminiEngine: GeminiEngine,
    private stateManager: StateManager,
    private db: SubtransDB,
    private getCachePolicy?: () => Promise<{ maxTracks: number; maxAgeDays: number }>,
    private driveSidecar?: DriveSidecarService,
    private deeplBreaker?: CircuitBreaker,
    private asrDeps?: MessagingAsrDeps
  ) {}

  public init(ready: Promise<void> = Promise.resolve()): void {
    this.ready = ready.catch((err) => {
      if (import.meta.env.DEV) console.warn("[SubTrans] SW init lỗi:", err);
    });
    if (typeof chrome === "undefined" || !chrome.runtime) {
      return;
    }

    // 1. Quản lý kết nối Port "subtrans" giữa Content Script và Background
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== "subtrans") {
        return;
      }

      this.activePorts.add(port);
      const portInFlight = new Map<string, AbortController>();
      this.inFlightByPort.set(port, portInFlight);

      void this.ready.then(() => this.sendPortStatus(port));

      port.onMessage.addListener((msg: C2B) => {
        void this.ready.then(() => {
          if (this.activePorts.has(port)) this.handlePortMessage(port, msg, portInFlight);
        });
      });

      port.onDisconnect.addListener(() => {
        this.activePorts.delete(port);
        this.asrDeps?.coordinator.onPortDisconnect(port);
        for (const controller of portInFlight.values()) {
          controller.abort(new Error("Port disconnected"));
        }
        portInFlight.clear();
        this.inFlightByPort.delete(port);
      });
    });

    // 2. Lắng nghe thông điệp từ Popup/Options (UiReq) và Offscreen ASR
    chrome.runtime.onMessage.addListener(
      (
        msg: UiReq | OffscreenBgAsrMessage | OffscreenBgPrebufferMessage,
        _sender,
        sendResponse: (response: unknown) => void
      ) => {
        if (!msg || typeof msg !== "object") {
          return false;
        }
        const target = (msg as { target?: string }).target;
        if (
          target === "subtrans-offscreen-tts" ||
          target === "subtrans-offscreen-asr" ||
          target === "subtrans-offscreen-prebuffer"
        ) {
          return false;
        }
        if (target === "subtrans-bg-asr") {
          this.asrDeps?.coordinator.handleOffscreenMessage(msg as OffscreenBgAsrMessage);
          return false;
        }
        if (target === "subtrans-bg-prebuffer") {
          this.asrDeps?.coordinator.handleOffscreenPrebufferMessage(
            msg as OffscreenBgPrebufferMessage
          );
          return false;
        }

        this.ready
          .then(() => this.handleUiMessage(msg as UiReq))
          .then((res) => sendResponse(res))
          .catch((err) => sendResponse({ ok: false, error: String(err) }));
        return true;
      }
    );
  }

  private handlePortMessage(
    port: chrome.runtime.Port,
    msg: C2B,
    portInFlight: Map<string, AbortController>
  ): void {
    switch (msg.type) {
      case "translate": {
        const controller = new AbortController();
        portInFlight.set(msg.reqId, controller);

        this.router
          .translate({
            lines: msg.lines,
            srcLang: msg.srcLang,
            priority: msg.priority,
            prefer: msg.prefer,
            signal: controller.signal,
          })
          .then(({ results, error }) => {
            const resMsg: B2C = {
              type: "translate.result",
              reqId: msg.reqId,
              results,
              error,
            };
            safePost(port, resMsg);
            this.stateManager.scheduleSave();
            this.broadcastStatus();
          })
          .catch((err: unknown) => {
            const resMsg: B2C = {
              type: "translate.result",
              reqId: msg.reqId,
              results: msg.lines.map(() => ({ text: "", engine: null })),
              error: {
                kind: "other",
                message: (err as Error)?.message || String(err),
              },
            };
            safePost(port, resMsg);
          })
          .finally(() => {
            portInFlight.delete(msg.reqId);
          });
        break;
      }

      case "cancel": {
        const controller = portInFlight.get(msg.reqId);
        if (controller) {
          controller.abort(new Error("Canceled by content script"));
          portInFlight.delete(msg.reqId);
        }
        break;
      }

      case "fetchText": {
        void this.handleFetchText(msg.reqId, msg.url, port);
        break;
      }

      case "cache.load": {
        this.db
          .getTrack(msg.trackKey)
          .then(async (track) => {
            if (track && track.sourceHash === msg.sourceHash) {
              await this.db.touchTrack(msg.trackKey);
              const lines = await this.db.getLines(msg.trackKey, msg.sourceHash);
              safePost(port, {
                type: "cache.loaded",
                reqId: msg.reqId,
                hit: true,
                cues: track.cues,
                lines,
              });
            } else {
              safePost(port, {
                type: "cache.loaded",
                reqId: msg.reqId,
                hit: false,
              });
            }
          })
          .catch((err) => {
            console.warn("[SubTrans] cache.load error:", err);
            safePost(port, {
              type: "cache.loaded",
              reqId: msg.reqId,
              hit: false,
            });
          });
        break;
      }

      case "cache.saveTrack": {
        this.db
          .putTrack(msg.track, msg.cues, msg.sourceHash)
          .then(async () => {
            if (this.getCachePolicy) {
              const policy = await this.getCachePolicy();
              await this.db.evict(policy);
            }
          })
          .catch((err) => {
            console.warn("[SubTrans] cache.saveTrack error:", err);
          });
        break;
      }

      case "cache.saveLines": {
        this.db
          .mergeLines(
            msg.trackKey,
            msg.engineKey,
            msg.sourceHash,
            msg.total,
            msg.updates
          )
          .catch((err) => {
            console.warn("[SubTrans] cache.saveLines error:", err);
          });
        break;
      }

      case "drive.sidecar": {
        const promise = this.driveSidecar
          ? this.driveSidecar.handle(port.sender, msg.videoDocId)
          : Promise.resolve({ ok: false as const, reason: "disabled" as const });
        void promise
          .then((outcome) => {
            safePost(port, {
              type: "drive.sidecar.result",
              reqId: msg.reqId,
              ...outcome,
            });
          })
          .catch(() => {
            safePost(port, {
              type: "drive.sidecar.result",
              reqId: msg.reqId,
              ok: false,
              reason: "index_unavailable",
            });
          });
        break;
      }

      case "tts.synthesize": {
        const controller = new AbortController();
        portInFlight.set(msg.reqId, controller);

        synthesizeEdgeTts({
          text: msg.text,
          voice: msg.voice,
          rate: msg.rate,
          signal: controller.signal,
        })
          .then((audioBase64) => {
            safePost(port, {
              type: "tts.result",
              reqId: msg.reqId,
              ok: true,
              audioBase64,
              mime: "audio/mpeg",
            });
          })
          .catch((err: unknown) => {
            safePost(port, {
              type: "tts.result",
              reqId: msg.reqId,
              ok: false,
              error: (err as Error)?.message || String(err),
            });
          })
          .finally(() => {
            portInFlight.delete(msg.reqId);
          });
        break;
      }

      case "asr.claim": {
        this.asrDeps?.coordinator.claim(port);
        break;
      }

      case "asr.release": {
        this.asrDeps?.coordinator.release(port);
        break;
      }

      case "asr.tabCapture.start": {
        if (!this.asrDeps) {
          safePost(port, {
            type: "asr.tabCapture.started",
            reqId: msg.reqId,
            ok: false,
            error: "Dịch vụ ASR chưa khởi tạo",
          });
          break;
        }
        void this.asrDeps.coordinator.startTabCapture(
          port,
          msg.reqId,
          msg.streamId,
          Boolean(msg.muted)
        );
        break;
      }

      case "asr.tabCapture.setMute": {
        void this.asrDeps?.coordinator.setTabCaptureMute(port, msg.muted);
        break;
      }

      case "asr.tabCapture.stop": {
        void this.asrDeps?.coordinator.stopTabCapture(port);
        break;
      }

      case "asr.prebuffer.start": {
        if (!this.asrDeps) {
          safePost(port, {
            type: "asr.prebuffer.started",
            reqId: msg.reqId,
            ok: false,
            reason: "Dịch vụ ASR chưa khởi tạo",
          });
          break;
        }
        void this.asrDeps.coordinator.startPrebuffer(port, {
          reqId: msg.reqId,
          url: msg.url,
          candidateHlsUrls: msg.candidateHlsUrls,
          playheadSec: msg.playheadSec,
          gen: msg.gen,
        });
        break;
      }

      case "asr.prebuffer.playhead": {
        this.asrDeps?.coordinator.updatePrebufferPlayhead(
          port,
          msg.playheadSec,
          msg.gen,
          msg.queueDepth ?? 0
        );
        break;
      }

      case "asr.prebuffer.stop": {
        void this.asrDeps?.coordinator.stopPrebuffer(port);
        break;
      }

      case "asr.transcribe": {
        const controller = new AbortController();
        portInFlight.set(msg.reqId, controller);
        void this.handleAsrTranscribe(port, msg, controller.signal).finally(() => {
          portInFlight.delete(msg.reqId);
        });
        break;
      }

      default:
        break;
    }
  }

  private async handleAsrTranscribe(
    port: chrome.runtime.Port,
    msg: Extract<C2B, { type: "asr.transcribe" }>,
    signal: AbortSignal
  ): Promise<void> {
    if (!this.asrDeps) {
      safePost(port, {
        type: "asr.transcribe.result",
        reqId: msg.reqId,
        ok: false,
        error: { kind: "disabled", message: "Chưa khởi tạo dịch vụ Cloud ASR" },
      });
      return;
    }

    const { groq, geminiAsr } = this.asrDeps;
    const providers: Array<"groq" | "gemini"> = [];

    if (msg.provider === "groq") {
      providers.push("groq");
    } else if (msg.provider === "gemini") {
      providers.push("gemini");
    } else {
      if (groq.hasKey()) providers.push("groq");
      if (geminiAsr.hasKey()) providers.push("gemini");
    }

    if (providers.length === 0) {
      safePost(port, {
        type: "asr.transcribe.result",
        reqId: msg.reqId,
        ok: false,
        error: {
          kind: "disabled",
          message:
            msg.provider === "groq"
              ? "Chưa nhập Groq API key trong Popup SubTrans"
              : msg.provider === "gemini"
              ? "Chưa nhập Gemini API key trong Popup SubTrans"
              : "Chưa có Groq hoặc Gemini API key",
        },
      });
      return;
    }

    let lastErr: unknown = null;
    for (const p of providers) {
      if (signal.aborted) {
        safePost(port, {
          type: "asr.transcribe.result",
          reqId: msg.reqId,
          ok: false,
          error: { kind: "canceled", message: "Đã hủy nhận dạng" },
        });
        return;
      }
      try {
        let out: AsrTranscriptionOutput;
        if (p === "groq") {
          out = await groq.transcribe({
            wavBase64: msg.wavBase64,
            lang: msg.lang,
            promptHint: msg.promptHint,
            signal,
          });
        } else {
          out = await geminiAsr.transcribe({
            wavBase64: msg.wavBase64,
            lang: msg.lang,
            signal,
          });
        }
        safePost(port, {
          type: "asr.transcribe.result",
          reqId: msg.reqId,
          ok: true,
          text: out.text,
          detectedLang: out.detectedLang,
          segments: out.segments,
          providerUsed: p,
        });
        return;
      } catch (err: unknown) {
        if (err instanceof CanceledError || signal.aborted) {
          safePost(port, {
            type: "asr.transcribe.result",
            reqId: msg.reqId,
            ok: false,
            error: { kind: "canceled", message: "Đã hủy nhận dạng" },
          });
          return;
        }
        lastErr = err;
      }
    }

    const errObj = lastErr ?? new DisabledError("Không thể nhận dạng giọng nói");
    safePost(port, {
      type: "asr.transcribe.result",
      reqId: msg.reqId,
      ok: false,
      error: {
        kind: classifyErr(errObj),
        message: (errObj as Error)?.message || String(errObj),
        retryAfterMs: retryAfterOf(errObj),
      },
    });
  }

  private async handleFetchText(
    reqId: string,
    url: string,
    port: chrome.runtime.Port
  ): Promise<void> {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("Chỉ hỗ trợ giao thức HTTP/HTTPS");
      }

      const { signal, cleanup } = createTimeoutSignal(10000);
      try {
        const res = await apiFetch(url, { method: "GET", signal });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }

        const text = await res.text();
        if (text.length > 2 * 1024 * 1024) {
          throw new Error("Dung lượng vượt quá giới hạn 2MB");
        }

        safePost(port, {
          type: "fetchText.result",
          reqId,
          ok: true,
          text,
        });
      } finally {
        cleanup();
      }
    } catch (err: unknown) {
      safePost(port, {
        type: "fetchText.result",
        reqId,
        ok: false,
        error: (err as Error)?.message || String(err),
      });
    }
  }

  private async handleUiMessage(msg: UiReq): Promise<unknown> {
    switch (msg.type) {
      case "update.acknowledge":
        return acknowledgeUpdate(msg.version);
      case "status": {
        const breakers: { api: BreakerView; cloud: BreakerView; deepl?: BreakerView } = {
          api: {
            blocked: this.gtxBreaker.blocked(),
            until: this.gtxBreaker.getBlockedUntil(),
          },
          cloud: {
            blocked: this.geminiBreaker.blocked(),
            until: this.geminiBreaker.getBlockedUntil(),
          },
        };
        if (this.deeplBreaker) {
          breakers.deepl = {
            blocked: this.deeplBreaker.blocked(),
            until: this.deeplBreaker.getBlockedUntil(),
          };
        }
        return {
          ok: true,
          breakers,
          geminiReady: this.geminiEngine.isAvailable(),
          cloudAsrReady: Boolean(
            this.asrDeps?.groq.hasKey() ||
              (typeof this.geminiEngine.hasKey === "function"
                ? this.geminiEngine.hasKey()
                : this.geminiEngine.isAvailable())
          ),
        };
      }
      case "deepl.test": {
        return await DeepLEngine.testConnection(msg.apiKey);
      }
      case "groq.test": {
        return await GroqAsrEngine.testConnection(msg.apiKey);
      }
      case "gemini.test": {
        return await GeminiEngine.testConnection(
          msg.apiKey,
          msg.model,
          this.geminiEngine.getEndpoint()
        );
      }
      case "gemini.listModels": {
        return await GeminiEngine.listModels(msg.apiKey, this.geminiEngine.getEndpoint());
      }
      case "cache.stats": {
        return await this.db.stats();
      }
      case "cache.listRecent": {
        return await this.db.listRecent(msg.limit || 50);
      }
      case "cache.clear": {
        await this.db.clear(msg.trackKey);
        if (!msg.trackKey) this.router.clearPhraseCache?.();
        return { ok: true };
      }
      case "tts.test": {
        const t0 = performance.now();
        try {
          const audioBase64 = await synthesizeEdgeTts({
            text:
              msg.text ||
              "Xin chào, đây là giọng thuyết minh phụ đề tiếng Việt tự động.",
            voice: msg.voice,
            rate: msg.rate ?? "+0%",
          });
          return {
            ok: true,
            latencyMs: Math.round(performance.now() - t0),
            audioBase64,
            mime: "audio/mpeg" as const,
          };
        } catch (err: unknown) {
          return {
            ok: false,
            error: (err as Error)?.message || String(err),
          };
        }
      }
      default:
        return { ok: false, error: "Unknown UiReq" };
    }
  }

  public broadcastStatus(): void {
    for (const port of this.activePorts) {
      this.sendPortStatus(port);
    }
  }

  private sendPortStatus(port: chrome.runtime.Port): void {
    const breakers: { api: BreakerView; cloud: BreakerView; deepl?: BreakerView } = {
      api: {
        blocked: this.gtxBreaker.blocked(),
        until: this.gtxBreaker.getBlockedUntil(),
      },
      cloud: {
        blocked: this.geminiBreaker.blocked(),
        until: this.geminiBreaker.getBlockedUntil(),
      },
    };
    if (this.deeplBreaker) {
      breakers.deepl = {
        blocked: this.deeplBreaker.blocked(),
        until: this.deeplBreaker.getBlockedUntil(),
      };
    }

    safePost(port, {
      type: "status",
      breakers,
      geminiReady: this.geminiEngine.isAvailable(),
      cloudAsrReady: Boolean(
        this.asrDeps?.groq.hasKey() ||
          (typeof this.geminiEngine.hasKey === "function"
            ? this.geminiEngine.hasKey()
            : this.geminiEngine.isAvailable())
      ),
    });
  }
}
