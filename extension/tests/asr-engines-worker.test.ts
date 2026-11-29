import { describe, it, expect, vi, afterEach } from "vitest";
import { GroqAsrEngine } from "../src/background/engines/groqAsr";
import { GeminiAsrEngine } from "../src/background/engines/geminiAsr";
import { AsrCoordinatorService } from "../src/background/asr/tabCaptureService";
import { attachHostBridge } from "../src/asr/host";
import { AsrWorkerController } from "../src/asr/worker";
import { evaluateDeviceGate, type Transcriber } from "../src/asr/transcriber";
import type { FromHost } from "../src/asr/protocol";
import { encodeWav16kBase64 } from "../src/asr/wav";

describe("Cloud ASR Engines, 1-Tab Coordinator, Host Protocol & Worker Queue", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("GroqAsrEngine: gửi WAV qua apiFetch (credentials: omit), nhận diện đa ngôn ngữ và che API key khi lỗi", async () => {
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      capturedInit = init;
      return new Response(
        JSON.stringify({
          language: "japanese",
          segments: [
            { start: 0.1, end: 2.3, text: " こんにちは、世界！ ", no_speech_prob: 0.05 },
            { start: 2.3, end: 3.0, text: "[Music]", no_speech_prob: 0.92 },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const engine = new GroqAsrEngine({ apiKey: "gsk_SuperSecretKey999" });
    const wavB64 = encodeWav16kBase64(new Float32Array(1600).fill(0.1));
    const out = await engine.transcribe({ wavBase64: wavB64, lang: "auto" });

    expect(capturedInit?.credentials).toBe("omit");
    expect(out.detectedLang).toBe("ja");
    expect(out.segments).toEqual([{ start: 0.1, end: 2.3, text: "こんにちは、世界！" }]);

    // Kiểm tra che key khi gặp HTTP 401
    globalThis.fetch = vi.fn(async () => {
      return new Response("Invalid key gsk_SuperSecretKey999 provided", { status: 401 });
    }) as unknown as typeof fetch;

    await expect(engine.transcribe({ wavBase64: wavB64 })).rejects.toThrow(
      /\[REDACTED_API_KEY\]/
    );
  });

  it("GeminiAsrEngine: trích xuất văn bản và mã ngôn ngữ từ phản hồi JSON của Gemini", async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: '```json\n{"text":"Bonjour tout le monde","lang":"french"}\n```' }],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const gemAsr = new GeminiAsrEngine(() => ({
      apiKey: "AIzaTestKey123456",
      model: "gemini-2.5-flash",
      endpoint: "https://generativelanguage.googleapis.com/v1beta/models",
    }));

    const out = await gemAsr.transcribe({
      wavBase64: encodeWav16kBase64(new Float32Array(800).fill(0.1)),
      lang: "auto",
    });
    expect(out.text).toBe("Bonjour tout le monde");
    expect(out.detectedLang).toBe("fr");
  });

  it("AsrCoordinatorService: khóa 1 tab (bật tab 2 tự gửi asr.yield cho tab 1) và báo needsPopupGesture khi vướng quyền", async () => {
    const coordinator = new AsrCoordinatorService();
    const tab1Msgs: unknown[] = [];
    const tab2Msgs: unknown[] = [];

    const port1 = {
      sender: { tab: { id: 101 } },
      postMessage: (m: unknown) => tab1Msgs.push(m),
    } as unknown as chrome.runtime.Port;
    const port2 = {
      sender: { tab: { id: 202 } },
      postMessage: (m: unknown) => tab2Msgs.push(m),
    } as unknown as chrome.runtime.Port;

    coordinator.claim(port1);
    expect(tab1Msgs).toHaveLength(0);

    coordinator.claim(port2);
    expect(tab1Msgs).toEqual([{ type: "asr.yield" }]);

    // Giả lập Chrome từ chối getMediaStreamId vì chưa mở Popup
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        lastError: { message: "Extension has not been invoked for the current page (see activeTab)" },
      },
      offscreen: { createDocument: vi.fn() },
      tabCapture: {
        getMediaStreamId: (_opts: unknown, cb: (id: string) => void) => cb(""),
      },
    };

    await coordinator.startTabCapture(port2, "req-tc-1");
    expect(tab2Msgs).toHaveLength(1);
    expect(tab2Msgs[0]).toMatchObject({
      type: "asr.tabCapture.started",
      reqId: "req-tc-1",
      ok: false,
      needsPopupGesture: true,
    });
  });

  it("attachHostBridge: chỉ nhận MessagePort đầu tiên từ window.parent, từ chối frame lạ và port thứ 2", () => {
    const parentWin = {} as Window;
    const listeners = new Set<(ev: MessageEvent) => void>();
    const fakeWin = {
      parent: parentWin,
      addEventListener: (_t: string, cb: (ev: MessageEvent) => void) => listeners.add(cb),
      removeEventListener: (_t: string, cb: (ev: MessageEvent) => void) => listeners.delete(cb),
    };

    let workerCreated = 0;
    let terminated = 0;
    const detach = attachHostBridge(
      fakeWin as unknown as Window,
      () => {
        workerCreated++;
        return {
          postMessage: vi.fn(),
          terminate: () => {
            terminated++;
          },
          onmessage: null,
          onerror: null,
        };
      },
      () => "chrome-extension://id/ort/"
    );

    const chStranger = new MessageChannel();
    const chValid1 = new MessageChannel();
    const chValid2 = new MessageChannel();

    // 1. Frame lạ (ev.source !== parent) -> bị từ chối
    for (const fn of listeners) {
      fn({ source: {} as Window, data: { t: "hello" }, ports: [chStranger.port2] } as unknown as MessageEvent);
    }
    expect(workerCreated).toBe(0);

    // 2. Parent gửi port đầu tiên -> nhận
    for (const fn of listeners) {
      fn({ source: parentWin, data: { t: "hello" }, ports: [chValid1.port2] } as unknown as MessageEvent);
    }
    expect(workerCreated).toBe(1);

    // 3. Gửi thêm port thứ hai -> bị bỏ qua
    for (const fn of listeners) {
      fn({ source: parentWin, data: { t: "hello" }, ports: [chValid2.port2] } as unknown as MessageEvent);
    }
    expect(workerCreated).toBe(1);

    detach();
    expect(terminated).toBe(1);
  });

  it("AsrWorkerController & DeviceGate: gộp hàng đợi <= 8s, báo dropped khi quá tải, và hủy kết quả gen cũ khi reset", async () => {
    expect(evaluateDeviceGate("webgpu", 1200)).toEqual({ ok: true, perfTier: "ok" });
    expect(evaluateDeviceGate("webgpu", 3500)).toEqual({ ok: true, perfTier: "slow" });
    expect(evaluateDeviceGate("webgpu", 6000).ok).toBe(false);

    let pendingResolvers: Array<(text: string) => void> = [];
    const mockTranscriber: Transcriber = {
      init: async () => ({
        backend: "webgpu",
        modelId: "onnx-community/whisper-base",
        multilingual: true,
        benchMs: 900,
        perfTier: "ok",
      }),
      getCapabilities: () => ({
        backend: "webgpu",
        modelId: "onnx-community/whisper-base",
        multilingual: true,
        perfTier: "ok",
      }),
      transcribe: (samples) =>
        new Promise((resolve) => {
          pendingResolvers.push((txt) =>
            resolve({
              text: txt,
              chunks: [{ timestamp: [0, samples.length / 16000], text: txt }],
              detectedLang: "en",
            })
          );
        }),
      dispose: vi.fn(),
    };

    const emitted: FromHost[] = [];
    const worker = new AsrWorkerController(mockTranscriber, (m) => emitted.push(m));
    await worker.handleMessage({ t: "init", model: "auto", lang: "auto", ortBaseUrl: "ext://ort/" });

    const fiveSec = new Float32Array(16000 * 5).fill(0.1);
    // Đẩy 1 segment đang chạy + 3 segment 5s chờ (> 8s nên không gộp được 2 cái đầu -> phải drop 1)
    void worker.handleMessage({
      t: "segment",
      samples: fiveSec,
      startMedia: 0,
      endMedia: 5,
      rms: 0.1,
      hasLeadingOverlap: false,
      gen: 0,
    });
    void worker.handleMessage({
      t: "segment",
      samples: fiveSec,
      startMedia: 5,
      endMedia: 10,
      rms: 0.1,
      hasLeadingOverlap: false,
      gen: 0,
    });
    void worker.handleMessage({
      t: "segment",
      samples: fiveSec,
      startMedia: 10,
      endMedia: 15,
      rms: 0.1,
      hasLeadingOverlap: false,
      gen: 0,
    });
    void worker.handleMessage({
      t: "segment",
      samples: fiveSec,
      startMedia: 15,
      endMedia: 20,
      rms: 0.1,
      hasLeadingOverlap: false,
      gen: 0,
    });

    expect(emitted.some((e) => e.t === "dropped" && e.total === 1)).toBe(true);

    // Người dùng tua video sang gen = 1 trước khi segment đầu chạy xong -> kết quả gen = 0 phải bị bỏ!
    await worker.handleMessage({ t: "reset", gen: 1 });
    pendingResolvers[0]("Stale sentence from before seek");
    await new Promise((r) => setTimeout(r, 10));
    expect(emitted.some((e) => e.t === "segments")).toBe(false);

    // Segment mới thuộc gen = 1 được phát bình thường
    pendingResolvers = [];
    void worker.handleMessage({
      t: "segment",
      samples: new Float32Array(16000 * 2).fill(0.1),
      startMedia: 40,
      endMedia: 42,
      rms: 0.1,
      hasLeadingOverlap: false,
      gen: 1,
    });
    pendingResolvers[0]("Fresh sentence after seek.");
    await new Promise((r) => setTimeout(r, 10));

    const segMsg = emitted.find((e) => e.t === "segments") as Extract<FromHost, { t: "segments" }>;
    expect(segMsg).toBeDefined();
    expect(segMsg.gen).toBe(1);
    expect(segMsg.items[0].text).toBe("Fresh sentence after seek.");
  });

  it("AsrWorkerController: nhận init.gen = 1 và tự xả segment đã xếp hàng trước khi model init xong", async () => {
    let resolveInit!: () => void;
    const mockTranscriber: Transcriber = {
      init: () =>
        new Promise((resolve) => {
          resolveInit = () =>
            resolve({
              backend: "webgpu",
              modelId: "onnx-community/whisper-base",
              multilingual: true,
              benchMs: 700,
              perfTier: "ok",
            });
        }),
      getCapabilities: () =>
        resolveInitCalled
          ? {
              backend: "webgpu",
              modelId: "onnx-community/whisper-base",
              multilingual: true,
              perfTier: "ok",
            }
          : null,
      transcribe: async (samples) => ({
        text: "Queued before ready",
        chunks: [{ timestamp: [0, samples.length / 16000], text: "Queued before ready" }],
        detectedLang: "ja",
      }),
      dispose: vi.fn(),
    };

    let resolveInitCalled = false;
    const emitted: FromHost[] = [];
    const worker = new AsrWorkerController(mockTranscriber, (m) => emitted.push(m));

    const initPromise = worker.handleMessage({
      t: "init",
      model: "auto",
      lang: "ja",
      gen: 1,
      ortBaseUrl: "ext://ort/",
    });

    // Segment gửi đến ngay trong lúc model đang nạp (gen = 1, prebuffer = true)
    await worker.handleMessage({
      t: "segment",
      samples: new Float32Array(16000 * 2).fill(0.1),
      startMedia: 4.0,
      endMedia: 6.0,
      rms: 0.1,
      hasLeadingOverlap: false,
      gen: 1,
      prebuffer: true,
    });

    resolveInitCalled = true;
    resolveInit();
    await initPromise;
    await new Promise((r) => setTimeout(r, 15));

    const segMsg = emitted.find((e) => e.t === "segments") as Extract<FromHost, { t: "segments" }>;
    expect(segMsg).toBeDefined();
    expect(segMsg.gen).toBe(1);
    expect(segMsg.items[0].text).toBe("Queued before ready");
  });
});
