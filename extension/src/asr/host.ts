/**
 * SubTrans Extension — Trang Iframe Host cho Whisper cục bộ (`src/asr/host.html`)
 *
 * Bảo mật L8:
 * - Chỉ nhận ĐÚNG MỘT MessagePort đầu tiên và CHỈ khi `event.source === win.parent`.
 * - Không đọc `chrome.storage` và không bao giờ giữ API key.
 * - Khi nhận lệnh `stop`, lập tức `worker.terminate()` để giải phóng RAM/WebGPU.
 */

import type { FromHost, ToHost } from "./protocol";
import type { WorkerInbound } from "./worker";

export interface MinimalWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((ev: MessageEvent<FromHost>) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
}

export function attachHostBridge(
  win: Pick<Window, "addEventListener" | "removeEventListener" | "parent">,
  createWorker: () => MinimalWorkerLike,
  getOrtBaseUrl: () => string
): () => void {
  let activePort: MessagePort | null = null;
  let worker: MinimalWorkerLike | null = null;

  const cleanupWorker = () => {
    if (!worker) return;
    const w = worker;
    worker = null;
    try {
      w.postMessage({ t: "stop" });
    } catch {
      // Ignored
    }
    try {
      w.terminate();
    } catch {
      // Ignored
    }
  };

  const onWindowMessage = (ev: MessageEvent) => {
    // Chỉ chấp nhận bắt tay từ frame cha trực tiếp và chỉ nhận port ĐẦU TIÊN
    if (activePort !== null) return;
    if (ev.source !== win.parent) return;
    if (!ev.data || ev.data.t !== "hello") return;
    const port = ev.ports?.[0];
    if (!port) return;

    activePort = port;
    worker = createWorker();

    worker.onmessage = (wEv: MessageEvent<FromHost>) => {
      try {
        activePort?.postMessage(wEv.data);
      } catch {
        // Ignored
      }
    };

    worker.onerror = (errEv: ErrorEvent) => {
      try {
        activePort?.postMessage({
          t: "error",
          code: "unknown",
          message: errEv.message || "Lỗi không xác định trong ASR Worker",
        } satisfies FromHost);
      } catch {
        // Ignored
      }
    };

    port.onmessage = (pEv: MessageEvent<ToHost>) => {
      const msg = pEv.data;
      if (!msg || typeof msg !== "object") return;

      if (msg.t === "stop") {
        cleanupWorker();
        try {
          port.close();
        } catch {
          // Ignored
        }
        return;
      }

      if (!worker) return;

      if (msg.t === "init") {
        const inbound: WorkerInbound = {
          ...msg,
          ortBaseUrl: getOrtBaseUrl(),
        };
        worker.postMessage(inbound);
      } else if (msg.t === "segment") {
        const transfer = msg.samples?.buffer ? [msg.samples.buffer] : [];
        worker.postMessage(msg, transfer);
      } else {
        worker.postMessage(msg);
      }
    };

    if (typeof port.start === "function") {
      port.start();
    }
  };

  win.addEventListener("message", onWindowMessage);
  return () => {
    win.removeEventListener("message", onWindowMessage);
    cleanupWorker();
    try {
      activePort?.close();
    } catch {
      // Ignored
    }
    activePort = null;
  };
}

if (
  typeof window !== "undefined" &&
  typeof chrome !== "undefined" &&
  typeof chrome.runtime?.getURL === "function"
) {
  attachHostBridge(
    window,
    () => new Worker(new URL("./worker.ts", import.meta.url), { type: "module" }),
    () => chrome.runtime.getURL("ort/")
  );
}
