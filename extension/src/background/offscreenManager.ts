/**
 * SubTrans Extension — Quản lý Offscreen Document dùng chung (Chromium MV3)
 *
 * Chrome MV3 chỉ cho phép TỐI ĐA 1 Offscreen Document tại một thời điểm trên mỗi extension.
 * Module này dùng chung một trang `src/offscreen/tts.html` cho cả:
 * - Edge Neural TTS WebSocket (cần RenderFrameHost cho declarativeNetRequest)
 * - Tab Audio Capture (`chrome.tabCapture` -> `getUserMedia` + phát lại ra loa & trích mẫu 16 kHz)
 */

let offscreenCreating: Promise<void> | null = null;
export const SHARED_OFFSCREEN_PATH = "src/offscreen/tts.html";

export async function ensureSharedOffscreenDocument(): Promise<void> {
  const runtimeWithContexts = chrome.runtime as typeof chrome.runtime & {
    getContexts?: (filter: {
      contextTypes: string[];
      documentUrls?: string[];
    }) => Promise<unknown[]>;
  };
  if (typeof runtimeWithContexts.getContexts === "function") {
    const existing = await runtimeWithContexts.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL(SHARED_OFFSCREEN_PATH)],
    });
    if (existing.length > 0) return;
  }

  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen
      .createDocument({
        url: SHARED_OFFSCREEN_PATH,
        reasons: [
          "BLOBS" as chrome.offscreen.Reason,
          "USER_MEDIA" as chrome.offscreen.Reason,
          "AUDIO_PLAYBACK" as chrome.offscreen.Reason,
        ],
        justification:
          "Run Edge TTS WebSocket with DNR headers and capture/play back tab audio for live subtitle translation",
      })
      .catch((err: unknown) => {
        const msg = (err as Error)?.message || "";
        if (!msg.includes("Only a single offscreen")) {
          throw err;
        }
      })
      .finally(() => {
        offscreenCreating = null;
      });
  }
  await offscreenCreating;
}
