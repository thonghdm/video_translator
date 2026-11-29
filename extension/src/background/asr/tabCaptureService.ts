/**
 * SubTrans Extension — Quản lý khóa 1 Tab ASR & điều phối TabCapture qua Offscreen Document
 *
 * - Đảm bảo toàn trình duyệt chỉ có TỐI ĐA 1 tab chạy nhận dạng giọng nói cùng lúc (tránh ngốn RAM/GPU/API).
 * - Khi tab mới bật ASR (`claim`), tự gửi `asr.yield` để tab cũ dừng ngay lập tức.
 * - Khi video trên web thường tải từ CDN khác domain (vướng CORS), thu âm thanh toàn Tab qua
 *   `chrome.tabCapture.getMediaStreamId` + Offscreen Document rồi chuyển tiếp chunk PCM 16 kHz về Content Script.
 */

import type { B2C } from "../../shared/messages";
import { ensureSharedOffscreenDocument } from "../offscreenManager";

function postSafe(port: chrome.runtime.Port, msg: B2C): boolean {
  try {
    port.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

export interface OffscreenBgAsrMessage {
  target: "subtrans-bg-asr";
  type: "offscreen.asr.chunk" | "offscreen.asr.ended";
  tabId: number;
  pcmBase64?: string;
  rms?: number;
}

export interface OffscreenBgPrebufferMessage {
  target: "subtrans-bg-prebuffer";
  type: "offscreen.prebuffer.segment" | "offscreen.prebuffer.progress" | "offscreen.prebuffer.ended";
  tabId: number;
  pcmBase64?: string;
  startMedia?: number;
  endMedia?: number;
  rms?: number;
  hasLeadingOverlap?: boolean;
  bufferedUntil?: number;
  gen?: number;
  reason?: string;
  error?: boolean;
}

export class AsrCoordinatorService {
  private activeOwnerPort: chrome.runtime.Port | null = null;
  private activeCapturePort: chrome.runtime.Port | null = null;
  private activeCaptureTabId: number | null = null;
  private activePrebufferPort: chrome.runtime.Port | null = null;
  private activePrebufferTabId: number | null = null;

  /** Chiếm quyền chạy ASR cho `port` hiện tại; nếu port khác đang giữ thì bắt nhường (`asr.yield`) */
  public claim(port: chrome.runtime.Port): void {
    if (this.activeOwnerPort && this.activeOwnerPort !== port) {
      const prev = this.activeOwnerPort;
      if (this.activeCapturePort === prev) {
        void this.stopTabCapture(prev);
      }
      if (this.activePrebufferPort === prev) {
        void this.stopPrebuffer(prev);
      }
      postSafe(prev, { type: "asr.yield" });
    }
    this.activeOwnerPort = port;
  }

  /** Nhả khóa ASR khi người dùng bấm dừng hoặc đóng tab */
  public release(port: chrome.runtime.Port): void {
    if (this.activeCapturePort === port) {
      void this.stopTabCapture(port);
    }
    if (this.activePrebufferPort === port) {
      void this.stopPrebuffer(port);
    }
    if (this.activeOwnerPort === port) {
      this.activeOwnerPort = null;
    }
  }

  public onPortDisconnect(port: chrome.runtime.Port): void {
    this.release(port);
  }

  /** Xử lý chunk PCM gửi lên từ Offscreen Document */
  public handleOffscreenMessage(msg: OffscreenBgAsrMessage): void {
    if (!this.activeCapturePort) return;
    if (this.activeCaptureTabId !== null && msg.tabId !== this.activeCaptureTabId) return;

    if (msg.type === "offscreen.asr.chunk" && msg.pcmBase64) {
      const ok = postSafe(this.activeCapturePort, {
        type: "asr.tabCapture.chunk",
        pcmBase64: msg.pcmBase64,
        rms: msg.rms ?? 0,
      });
      if (!ok) {
        void this.stopTabCapture(this.activeCapturePort);
      }
    } else if (msg.type === "offscreen.asr.ended") {
      const p = this.activeCapturePort;
      this.activeCapturePort = null;
      this.activeCaptureTabId = null;
      postSafe(p, {
        type: "asr.tabCapture.stopped",
        reason: "Luồng thu âm tab đã kết thúc",
      });
    }
  }

  /** Khởi động thu âm thanh Tab cho video vướng CORS CDN */
  public async startTabCapture(
    port: chrome.runtime.Port,
    reqId: string,
    explicitStreamId?: string,
    initialMuted = false
  ): Promise<void> {
    this.claim(port);

    const tabId = port.sender?.tab?.id;
    if (typeof tabId !== "number") {
      postSafe(port, {
        type: "asr.tabCapture.started",
        reqId,
        ok: false,
        error: "Không xác định được tab phát video",
      });
      return;
    }

    const tabCaptureApi = (
      chrome as unknown as {
        tabCapture?: {
          getMediaStreamId?: (
            options: { targetTabId: number },
            callback: (streamId: string) => void
          ) => void;
        };
      }
    ).tabCapture;

    if (
      !explicitStreamId &&
      (!tabCaptureApi?.getMediaStreamId || typeof chrome.offscreen?.createDocument !== "function")
    ) {
      postSafe(port, {
        type: "asr.tabCapture.started",
        reqId,
        ok: false,
        error:
          "Trình duyệt này không hỗ trợ thu âm tab (TabCapture) cho video khác tên miền CDN. Hãy thử trên Chrome, Edge hoặc Cốc Cốc.",
      });
      return;
    }

    try {
      // Nếu đang capture tab cũ thì dừng trước khi xin streamId mới
      if (this.activeCapturePort) {
        await this.stopOffscreenCaptureOnly();
      }

      const streamId = explicitStreamId || (await this.obtainStreamId(tabCaptureApi!, tabId));
      await ensureSharedOffscreenDocument();

      const res = await this.sendStartToOffscreen(streamId, tabId, initialMuted);
      if (!res.ok) {
        throw new Error(res.error || "Không khởi tạo được bộ thu âm Offscreen");
      }

      this.activeCapturePort = port;
      this.activeCaptureTabId = tabId;
      postSafe(port, {
        type: "asr.tabCapture.started",
        reqId,
        ok: true,
      });
    } catch (err: unknown) {
      const rawMsg = (err as Error)?.message || String(err);
      const needsPopupGesture =
        /not been invoked|activeTab|user gesture|permission/i.test(rawMsg);

      postSafe(port, {
        type: "asr.tabCapture.started",
        reqId,
        ok: false,
        needsPopupGesture,
        error: needsPopupGesture
          ? "Video từ CDN khác tên miền: hãy bấm biểu tượng SubTrans trên thanh trình duyệt → bấm 'Dịch sub' để cấp quyền thu âm tab."
          : rawMsg,
      });
    }
  }

  public async setTabCaptureMute(port: chrome.runtime.Port, muted: boolean): Promise<void> {
    if (this.activeCapturePort !== port) return;
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return;
    try {
      chrome.runtime.sendMessage(
        {
          target: "subtrans-offscreen-asr",
          type: "offscreen.asr.setMute",
          muted,
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // Ignored
    }
  }

  public async stopTabCapture(port?: chrome.runtime.Port): Promise<void> {
    if (port && this.activeCapturePort && this.activeCapturePort !== port) {
      return;
    }
    this.activeCapturePort = null;
    this.activeCaptureTabId = null;
    await this.stopOffscreenCaptureOnly();
  }

  private obtainStreamId(
    tabCaptureApi: {
      getMediaStreamId?: (
        options: { targetTabId: number },
        callback: (streamId: string) => void
      ) => void;
    },
    targetTabId: number
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      tabCaptureApi.getMediaStreamId!({ targetTabId }, (streamId) => {
        if (chrome.runtime.lastError || !streamId) {
          reject(
            new Error(
              chrome.runtime.lastError?.message || "Không lấy được MediaStreamId của tab"
            )
          );
          return;
        }
        resolve(streamId);
      });
    });
  }

  private sendStartToOffscreen(
    streamId: string,
    tabId: number,
    muted = false
  ): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(
        {
          target: "subtrans-offscreen-asr",
          type: "offscreen.asr.start",
          streamId,
          tabId,
          muted,
        },
        (res?: { ok?: boolean; error?: string }) => {
          if (chrome.runtime.lastError) {
            resolve({
              ok: false,
              error: chrome.runtime.lastError.message || "Lỗi gửi lệnh tới Offscreen",
            });
            return;
          }
          resolve({ ok: Boolean(res?.ok), error: res?.error });
        }
      );
    });
  }

  private stopOffscreenCaptureOnly(): Promise<void> {
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          {
            target: "subtrans-offscreen-asr",
            type: "offscreen.asr.stop",
          },
          () => {
            void chrome.runtime.lastError;
            resolve();
          }
        );
      } catch {
        resolve();
      }
    });
  }

  /** Khởi động tải & giải mã âm thanh Pre-buffer đi trước playhead trong Offscreen Document */
  public async startPrebuffer(
    port: chrome.runtime.Port,
    opts: {
      reqId: string;
      url: string;
      candidateHlsUrls?: string[];
      playheadSec: number;
      gen: number;
    }
  ): Promise<void> {
    this.claim(port);

    const tabId = port.sender?.tab?.id ?? 1;
    if (typeof chrome.offscreen?.createDocument !== "function") {
      postSafe(port, {
        type: "asr.prebuffer.started",
        reqId: opts.reqId,
        ok: false,
        reason: "no-offscreen",
      });
      return;
    }

    try {
      await this.stopOffscreenPrebufferOnly();
      await ensureSharedOffscreenDocument();

      const res = await new Promise<{
        ok?: boolean;
        mode?: "mp4" | "hls";
        durationSec?: number;
        reason?: string;
      }>((resolve) => {
        chrome.runtime.sendMessage(
          {
            target: "subtrans-offscreen-prebuffer",
            type: "offscreen.prebuffer.start",
            tabId,
            url: opts.url,
            candidateHlsUrls: opts.candidateHlsUrls,
            playheadSec: opts.playheadSec,
            gen: opts.gen,
          },
          (reply) => {
            if (chrome.runtime.lastError) {
              resolve({ ok: false, reason: chrome.runtime.lastError.message });
              return;
            }
            resolve((reply as typeof res) || { ok: false, reason: "no-reply" });
          }
        );
      });

      if (!res.ok) {
        postSafe(port, {
          type: "asr.prebuffer.started",
          reqId: opts.reqId,
          ok: false,
          reason: res.reason || "probe-failed",
        });
        return;
      }

      this.activePrebufferPort = port;
      this.activePrebufferTabId = tabId;
      postSafe(port, {
        type: "asr.prebuffer.started",
        reqId: opts.reqId,
        ok: true,
        mode: res.mode,
        durationSec: res.durationSec,
      });
    } catch (err: unknown) {
      postSafe(port, {
        type: "asr.prebuffer.started",
        reqId: opts.reqId,
        ok: false,
        reason: (err as Error)?.message || "prebuffer-error",
      });
    }
  }

  public updatePrebufferPlayhead(
    port: chrome.runtime.Port,
    playheadSec: number,
    gen: number,
    queueDepth = 0
  ): void {
    if (this.activePrebufferPort !== port) return;
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return;
    try {
      chrome.runtime.sendMessage(
        {
          target: "subtrans-offscreen-prebuffer",
          type: "offscreen.prebuffer.playhead",
          playheadSec,
          gen,
          queueDepth,
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // Ignored
    }
  }

  public async stopPrebuffer(port?: chrome.runtime.Port): Promise<void> {
    if (port && this.activePrebufferPort && this.activePrebufferPort !== port) {
      return;
    }
    this.activePrebufferPort = null;
    this.activePrebufferTabId = null;
    await this.stopOffscreenPrebufferOnly();
  }

  public handleOffscreenPrebufferMessage(msg: OffscreenBgPrebufferMessage): void {
    if (!this.activePrebufferPort) return;
    if (this.activePrebufferTabId !== null && msg.tabId !== this.activePrebufferTabId) return;

    if (msg.type === "offscreen.prebuffer.segment" && msg.pcmBase64) {
      const ok = postSafe(this.activePrebufferPort, {
        type: "asr.prebuffer.segment",
        pcmBase64: msg.pcmBase64,
        startMedia: msg.startMedia ?? 0,
        endMedia: msg.endMedia ?? 0,
        rms: msg.rms ?? 0,
        hasLeadingOverlap: Boolean(msg.hasLeadingOverlap),
        bufferedUntil: msg.bufferedUntil ?? 0,
        gen: msg.gen ?? 1,
      });
      if (!ok) void this.stopPrebuffer(this.activePrebufferPort);
    } else if (msg.type === "offscreen.prebuffer.progress") {
      postSafe(this.activePrebufferPort, {
        type: "asr.prebuffer.progress",
        bufferedUntil: msg.bufferedUntil ?? 0,
        gen: msg.gen ?? 1,
      });
    } else if (msg.type === "offscreen.prebuffer.ended") {
      const p = this.activePrebufferPort;
      this.activePrebufferPort = null;
      this.activePrebufferTabId = null;
      postSafe(p, {
        type: "asr.prebuffer.ended",
        reason: msg.reason,
        error: msg.error,
        gen: msg.gen ?? 1,
      });
    }
  }

  private stopOffscreenPrebufferOnly(): Promise<void> {
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          {
            target: "subtrans-offscreen-prebuffer",
            type: "offscreen.prebuffer.stop",
          },
          () => {
            void chrome.runtime.lastError;
            resolve();
          }
        );
      } catch {
        resolve();
      }
    });
  }
}
