import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { act } from "react";
import { ContentController } from "../src/content/index";
import { AsrSubtitleSource } from "../src/content/asr/asrSource";
import { Session } from "../src/content/pipeline/session";
import { OverlayStore } from "../src/content/overlay/store";
import type { SubtitleSource } from "../src/content/adapters/types";
import type { B2C, C2B } from "../src/shared/messages";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

function setupMockEnv(opts: { cloudAsrReady?: boolean; initialSettings?: Record<string, unknown> } = {}) {
  const storage: Record<string, unknown> = { ...(opts.initialSettings ?? {}) };
  const portSent: C2B[] = [];
  let portToContent: ((msg: B2C) => void) | null = null;

  (globalThis as unknown as { AudioContext: unknown }).AudioContext = class {
    public sampleRate = 16000;
    public state = "running";
    public destination = {};
    public resume = vi.fn(async () => {});
    public close = vi.fn(async () => {});
    public createMediaElementSource = vi.fn(() => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
    public createGain = vi.fn(() => ({
      gain: { value: 1 },
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
    public createScriptProcessor = vi.fn(() => ({
      onaudioprocess: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
  };

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      id: "ext-test",
      getURL: (p: string) => `chrome-extension://ext-test/${p}`,
      sendMessage: vi.fn(async (msg: { type: string }) => {
        if (msg.type === "status") {
          return { ok: true, cloudAsrReady: Boolean(opts.cloudAsrReady) };
        }
        return { ok: true };
      }),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      connect: () => ({
        postMessage: (m: C2B) => {
          portSent.push(m);
          if (m.type === "translate") {
            queueMicrotask(() => {
              portToContent?.({
                type: "translate.result",
                reqId: m.reqId,
                results: m.lines.map((l) => ({ text: `[VI] ${l}`, engine: "api" })),
              });
            });
          } else if (m.type === "cache.load") {
            queueMicrotask(() => {
              portToContent?.({ type: "cache.loaded", reqId: m.reqId, hit: false });
            });
          }
        },
        disconnect: vi.fn(),
        onMessage: {
          addListener: (cb: (m: B2C) => void) => {
            portToContent = cb;
          },
        },
        onDisconnect: { addListener: vi.fn() },
      }),
    },
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          const ks = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(ks.filter((k) => k in storage).map((k) => [k, storage[k]]));
        },
        set: async (obj: Record<string, unknown>) => Object.assign(storage, obj),
        remove: async () => {},
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  };

  return {
    storage,
    portSent,
    pushFromBg: (m: B2C) => portToContent?.(m),
  };
}

function makeVideo(src = "blob:https://localhost/video-1"): HTMLVideoElement {
  const v = document.createElement("video");
  Object.defineProperty(v, "currentSrc", { value: src, configurable: true });
  Object.defineProperty(v, "paused", { value: false, writable: true, configurable: true });
  Object.defineProperty(v, "currentTime", { value: 5.0, writable: true, configurable: true });
  v.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: 640,
      bottom: 360,
      width: 640,
      height: 360,
      x: 0,
      y: 0,
      toJSON() {},
    }) as DOMRect;
  document.body.appendChild(v);
  return v;
}

afterEach(() => {
  document.body.innerHTML = "";
  delete (globalThis as Record<string, unknown>).chrome;
  delete (globalThis as Record<string, unknown>).AudioContext;
});

describe("ASR End-to-End Integration: Session liveLagSec, Consent, Translation & L4 Priority", () => {
  it("liveLagSec: nguồn ASR hiển thị câu trễ nhẹ trong khoảng liveLagSec, còn nguồn thường giữ nguyên tuyệt đối", async () => {
    const video = makeVideo();
    const storeAsr = new OverlayStore();
    const asrSrc = new AsrSubtitleSource({
      platform: "web",
      videoId: "vid1",
      title: "Demo",
      initialLang: "ja",
      liveLagSec: 2.8,
    });
    asrSrc.appendRecognizedSegments([{ start: 10.0, end: 12.2, text: "おはようございます" }], "ja");

    const asrSession = new Session(video, asrSrc, storeAsr, null);
    await asrSession.start();

    // Tại t = 14.0 (đã qua 12.2s nhưng vẫn trong tầm liveLagSec 2.8s -> 14.0 - 2.8 = 11.2s) -> ASR vẫn hiện!
    Object.defineProperty(video, "currentTime", { value: 14.0, configurable: true });
    asrSession.setItems([...asrSession.getItems()]);
    expect(storeAsr.getState().item?.source_text).toBe("おはようございます");

    // Nguồn thường KHÔNG có liveLagSec ở cùng thời điểm t = 14.0 -> KHÔNG hiện (null)
    const normalStore = new OverlayStore();
    const normalSrc: SubtitleSource = {
      track: {
        trackKey: "html5:vid1",
        platform: "web",
        videoId: "vid1",
        title: "Normal",
        lang: "en",
        kind: "html5",
      },
      load: async () => [{ start: 10.0, end: 12.2, text: "Good morning" }],
      dispose: () => {},
    };
    const normalSession = new Session(video, normalSrc, normalStore, null);
    await normalSession.start();
    expect(normalStore.getState().item).toBeNull();

    asrSession.dispose();
    normalSession.dispose();
  });

  it("asr.enabled = false ẩn nút Nghe & dịch; bật ở chế độ Local lần đầu hiện hộp xác nhận (Hủy không tải)", async () => {
    setupMockEnv({
      cloudAsrReady: false,
      initialSettings: { settings: { asr: { enabled: false } } },
    });
    const video = makeVideo();
    const ctrlOff = new ContentController();
    await ctrlOff.init();
    ctrlOff.onVideoForTest(video);
    await act(async () => new Promise((r) => setTimeout(r, 30)));

    const shadowOff = document.querySelector("subtrans-overlay")!.shadowRoot!;
    expect(shadowOff.querySelector('[data-testid="st-asr-toggle"]')).toBeNull();
    ctrlOff.dispose();
    document.body.innerHTML = "";

    // Khi bật mặc định mà chưa có Cloud key -> bấm lần đầu hiện hộp xác nhận tải model
    setupMockEnv({ cloudAsrReady: false });
    const video2 = makeVideo();
    const ctrl = new ContentController();
    await ctrl.init();
    ctrl.onVideoForTest(video2);
    await act(async () => new Promise((r) => setTimeout(r, 30)));

    const shadow = document.querySelector("subtrans-overlay")!.shadowRoot!;
    const btn = shadow.querySelector('[data-testid="st-asr-toggle"]') as HTMLButtonElement;
    expect(btn).not.toBeNull();

    await act(async () => {
      btn.click();
      // Chờ import("./asr/asrMain") động lần đầu hoàn tất trong môi trường test
      for (let i = 0; i < 20; i++) {
        if (shadow.querySelector('[data-testid="st-asr-confirm"]')) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    });
    expect(shadow.querySelector('[data-testid="st-asr-confirm"]')).not.toBeNull();
    expect(document.querySelector("iframe[data-subtrans-asr-host]")).toBeNull();

    // Bấm Hủy -> đóng xác nhận, không tạo iframe host
    const cancelBtn = shadow.querySelector(
      '[data-testid="st-asr-confirm-cancel"]'
    ) as HTMLButtonElement;
    await act(async () => {
      cancelBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(ctrl.getStore()?.getState().asr.state).toBe("off");
    expect(ctrl.getSessionOrigin()).toBeNull();
    ctrl.dispose();
  });

  it("luồng Cloud ASR: hiện chữ gốc tức thì rồi cập nhật bản dịch tiếng Việt, và tự dừng khi nhập file .srt (L4)", async () => {
    const env = setupMockEnv({ cloudAsrReady: true });
    const video = makeVideo();
    const ctrl = new ContentController();
    await ctrl.init();
    ctrl.onVideoForTest(video);
    await act(async () => new Promise((r) => setTimeout(r, 30)));

    await act(async () => {
      await ctrl.toggleAsrForTest();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(ctrl.getSessionOrigin()).toBe("asr");
    expect(env.portSent.some((m) => m.type === "asr.claim")).toBe(true);

    // Đẩy 1 câu nhận dạng mới vào AsrSubtitleSource -> hiện gốc ngay lập tức và dịch sang tiếng Việt
    const session = ctrl.getSession()!;
    const asrSource = (session as unknown as { source: AsrSubtitleSource }).source;
    Object.defineProperty(video, "currentTime", { value: 5.5, configurable: true });

    await act(async () => {
      asrSource.appendRecognizedSegments(
        [{ start: 5.0, end: 7.5, text: "Hello from normal website" }],
        "en"
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    const item = ctrl.getStore()?.getState().item;
    expect(item?.source_text).toBe("Hello from normal website");
    expect(item?.target_text).toBe("[VI] Hello from normal website");

    // Luật L4: người dùng nhập file .srt -> ASR tự dừng ngay, chuyển sessionOrigin sang "user"
    const srtFile = new File(
      ["1\n00:00:04,000 --> 00:00:08,000\nManual line\nDòng thủ công\n\n"],
      "manual_bilingual.srt",
      { type: "text/plain" }
    );
    await act(async () => {
      await ctrl.handleImportFileForTest(srtFile);
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(ctrl.getSessionOrigin()).toBe("user");
    expect(ctrl.getStore()?.getState().asr.state).toBe("off");
    expect(ctrl.getStore()?.getState().item?.target_text).toBe("Dòng thủ công");

    ctrl.dispose();
  });

  it("chế độ Pre-buffer (0s trễ): giải mã và dịch sẵn trước playhead, hiện ngay khi video chạy tới đúng giây", async () => {
    const env = setupMockEnv({ cloudAsrReady: true });
    // Video MP4 thông thường -> asrMain tự kích hoạt asr.prebuffer.start trước element/tabCapture
    const video = makeVideo("https://cdn.example/movie.mp4");
    Object.defineProperty(video, "currentTime", { value: 2.0, writable: true, configurable: true });

    // Mở rộng mock port để trả lời asr.prebuffer.start và asr.transcribe
    const origConnect = chrome.runtime.connect;
    let pushToContent: ((m: B2C) => void) | null = null;
    chrome.runtime.connect = () => {
      const p = origConnect();
      const origAdd = p.onMessage.addListener;
      p.onMessage.addListener = (cb: (m: B2C) => void) => {
        pushToContent = cb;
        origAdd(cb);
      };
      const origPost = p.postMessage;
      p.postMessage = (m: C2B) => {
        origPost(m);
        if (m.type === "asr.prebuffer.start") {
          queueMicrotask(() => {
            pushToContent?.({
              type: "asr.prebuffer.started",
              reqId: m.reqId,
              ok: true,
              mode: "mp4",
              durationSec: 120,
            });
          });
        } else if (m.type === "asr.transcribe") {
          queueMicrotask(() => {
            pushToContent?.({
              type: "asr.transcribe.result",
              reqId: m.reqId,
              ok: true,
              detectedLang: "ja",
              providerUsed: "gemini",
              segments: [{ start: 0, end: 2.5, text: "こんにちは" }],
            });
          });
        }
      };
      return p;
    };

    const ctrl = new ContentController();
    await ctrl.init();
    ctrl.onVideoForTest(video);
    await act(async () => new Promise((r) => setTimeout(r, 30)));

    await act(async () => {
      await ctrl.toggleAsrForTest();
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(env.portSent.some((m) => m.type === "asr.prebuffer.start")).toBe(true);
    expect(ctrl.getStore()?.getState().asr.captureMode).toBe("prebuffer");

    // Pre-buffer gửi trước 1 segment tương lai [12.0s .. 14.5s] trong khi video mới ở 2.0s
    const samples = new Float32Array(16000 * 2).fill(0.1);
    const { float32ToPcm16Base64 } = await import("../src/asr/wav");
    await act(async () => {
      pushToContent?.({
        type: "asr.prebuffer.segment",
        pcmBase64: float32ToPcm16Base64(samples),
        startMedia: 12.0,
        endMedia: 14.5,
        rms: 0.1,
        hasLeadingOverlap: false,
        bufferedUntil: 22.0,
        gen: 1,
      });
      await new Promise((r) => setTimeout(r, 40));
    });

    // Video mới ở 2.0s -> thanh công cụ báo ⚡+20s; khi tua đúng tới 12.2s, phụ đề tiếng Việt hiện NGAY LẬP TỨC (0s trễ)
    expect(ctrl.getStore()?.getState().asr.bufferedAheadSec).toBe(20);
    Object.defineProperty(video, "currentTime", { value: 12.2, writable: true, configurable: true });
    await act(async () => {
      ctrl.getSession()!.setItems([...ctrl.getSession()!.getItems()]);
      await new Promise((r) => setTimeout(r, 20));
    });

    const item = ctrl.getStore()?.getState().item;
    expect(item?.source_text).toBe("こんにちは");
    expect(item?.target_text).toBe("[VI] こんにちは");

    ctrl.dispose();
  });
});
