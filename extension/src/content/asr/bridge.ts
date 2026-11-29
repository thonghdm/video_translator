/**
 * SubTrans Extension — Cầu nối Iframe ẩn (`src/asr/host.html`) cho Whisper cục bộ
 *
 * Chỉ khởi tạo khi người dùng chạy chế độ Whisper cục bộ trên trình duyệt (`provider = "local"` hoặc `"auto"` không có Cloud key).
 * Khi gọi `dispose()`, gửi `{ t: "stop" }` để host terminate Worker ngay và gỡ hẳn thẻ `<iframe>` khỏi DOM.
 */

import type { FromHost, ToHost } from "../../asr/protocol";

export interface AsrHostBridge {
  send(msg: ToHost): void;
  dispose(): void;
}

export async function createAsrHostBridge(
  doc: Document,
  onMessage: (msg: FromHost) => void,
  timeoutMs = 8000
): Promise<AsrHostBridge> {
  const hostUrl = chrome.runtime.getURL("src/asr/host.html");
  const extOrigin = new URL(hostUrl).origin;

  const iframe = doc.createElement("iframe");
  iframe.src = hostUrl;
  iframe.setAttribute("aria-hidden", "true");
  iframe.setAttribute("tabindex", "-1");
  iframe.setAttribute("data-subtrans-asr-host", "");
  iframe.style.setProperty("position", "fixed", "important");
  iframe.style.setProperty("width", "0px", "important");
  iframe.style.setProperty("height", "0px", "important");
  iframe.style.setProperty("border", "0", "important");
  iframe.style.setProperty("opacity", "0", "important");
  iframe.style.setProperty("pointer-events", "none", "important");

  const parent = doc.body || doc.documentElement;
  if (!parent) {
    throw new Error("Trang chưa sẵn sàng DOM để gắn bộ nhận dạng");
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      iframe.remove();
      reject(
        new Error(
          "Không mở được khung nhận dạng Whisper cục bộ (trang web chặn CSP iframe). Hãy dùng chế độ Cloud (Groq / Gemini) trong Popup."
        )
      );
    }, timeoutMs);

    iframe.addEventListener(
      "load",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    iframe.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        iframe.remove();
        reject(new Error("Lỗi nạp trang nhận dạng Whisper cục bộ"));
      },
      { once: true }
    );

    parent.appendChild(iframe);
  });

  if (!iframe.contentWindow) {
    iframe.remove();
    throw new Error("Khung nhận dạng không có contentWindow");
  }

  const channel = new MessageChannel();
  const port1 = channel.port1;
  const port2 = channel.port2;
  let disposed = false;

  port1.onmessage = (ev: MessageEvent<FromHost>) => {
    if (disposed) return;
    onMessage(ev.data);
  };
  if (typeof port1.start === "function") {
    port1.start();
  }

  iframe.contentWindow.postMessage({ t: "hello" }, extOrigin, [port2]);

  return {
    send(msg: ToHost): void {
      if (disposed) return;
      if (msg.t === "segment" && msg.samples?.buffer) {
        port1.postMessage(msg, [msg.samples.buffer]);
      } else {
        port1.postMessage(msg);
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        port1.postMessage({ t: "stop" } satisfies ToHost);
      } catch {
        // Ignored
      }
      try {
        port1.close();
      } catch {
        // Ignored
      }
      iframe.remove();
    },
  };
}
