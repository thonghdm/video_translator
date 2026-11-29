import { describe, it, expect, vi } from "vitest";
import {
  checkEligibility,
  verifyElementTapSafe,
  createResampleState,
  downsampleTo16k,
  getOrCreateGraph,
  type AudioChunk,
} from "../src/content/asr/audioTap";

function createFakeAudioEnv(sampleRate = 48000) {
  let mediaSourceCalls = 0;
  let closeCalls = 0;
  let sourceDisconnectedAll = false;
  const connectedToDest = new Set<unknown>();
  let lastProcessor: {
    onaudioprocess: ((ev: unknown) => void) | null;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  } | null = null;

  const destination = { kind: "destination" };
  let outputGainNode: { gain: { value: number }; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> } | null = null;

  const createCtx = () => {
    const sourceNode = {
      connect: vi.fn((target: unknown) => {
        if (target === destination || target === outputGainNode) connectedToDest.add(sourceNode);
      }),
      disconnect: vi.fn((target?: unknown) => {
        if (!target) {
          sourceDisconnectedAll = true;
          connectedToDest.delete(sourceNode);
        }
      }),
    };

    return {
      sampleRate,
      state: "suspended",
      destination,
      resume: vi.fn(async function (this: { state: string }) {
        this.state = "running";
      }),
      close: vi.fn(async () => {
        closeCalls++;
      }),
      createMediaElementSource: vi.fn(() => {
        mediaSourceCalls++;
        return sourceNode;
      }),
      createGain: vi.fn(() => {
        const g = {
          gain: { value: 1 },
          connect: vi.fn((target: unknown) => {
            if (target === destination && !outputGainNode) outputGainNode = g;
          }),
          disconnect: vi.fn(),
        };
        if (!outputGainNode) outputGainNode = g;
        return g;
      }),
      createScriptProcessor: vi.fn(() => {
        lastProcessor = {
          onaudioprocess: null,
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
        return lastProcessor;
      }),
    } as unknown as AudioContext;
  };

  return {
    createCtx,
    getMediaSourceCalls: () => mediaSourceCalls,
    getCloseCalls: () => closeCalls,
    getOutputGainValue: () => outputGainNode?.gain.value ?? -1,
    isSourceStillConnectedToDest: () => connectedToDest.size > 0 && !sourceDisconnectedAll,
    emitSamples: (samples: Float32Array) => {
      lastProcessor?.onaudioprocess?.({
        inputBuffer: {
          numberOfChannels: 1,
          length: samples.length,
          sampleRate,
          getChannelData: () => samples,
        },
      });
    },
  };
}

describe("AudioTap — Kiểm tra CORS & Bảo toàn âm thanh L3", () => {
  it("ma trận checkEligibility: blob:, cùng origin, khác origin không CORS và có crossOrigin", () => {
    const origAC = (globalThis as Record<string, unknown>).AudioContext;
    (globalThis as Record<string, unknown>).AudioContext = class {};

    try {
      const vBlob = document.createElement("video");
      Object.defineProperty(vBlob, "currentSrc", { value: "blob:https://site.example/123" });
      expect(checkEligibility(vBlob, "https://site.example")).toEqual({ ok: true });

      const vSame = document.createElement("video");
      Object.defineProperty(vSame, "currentSrc", { value: "https://site.example/media/lesson.mp4" });
      expect(checkEligibility(vSame, "https://site.example")).toEqual({ ok: true });

      const vCross = document.createElement("video");
      Object.defineProperty(vCross, "currentSrc", { value: "https://cdn-other.net/video.mp4" });
      expect(checkEligibility(vCross, "https://site.example")).toEqual({
        ok: false,
        reason: "cross-origin",
      });

      const vCrossCors = document.createElement("video");
      vCrossCors.crossOrigin = "anonymous";
      Object.defineProperty(vCrossCors, "currentSrc", { value: "https://cdn-other.net/video.mp4" });
      expect(checkEligibility(vCrossCors, "https://site.example")).toEqual({ ok: true });
    } finally {
      (globalThis as Record<string, unknown>).AudioContext = origAC;
    }
  });

  it("getOrCreateGraph chỉ gọi createMediaElementSource 1 lần và stop() không bao giờ đóng AudioContext hay ngắt loa", () => {
    const env = createFakeAudioEnv();
    const video = document.createElement("video");
    Object.defineProperty(video, "paused", { value: false, configurable: true });

    const g1 = getOrCreateGraph(video, env.createCtx);
    const g2 = getOrCreateGraph(video, env.createCtx);
    expect(g1).toBe(g2);
    expect(env.getMediaSourceCalls()).toBe(1);
    expect(env.isSourceStillConnectedToDest()).toBe(true);

    const stop = g1.startTap(() => {});
    // Tắt tiếng xuất ra loa (chỉ xem sub im lặng) rồi bật lại
    g1.setOutputMuted(true);
    expect(env.getOutputGainValue()).toBe(0);
    g1.setOutputMuted(false);
    expect(env.getOutputGainValue()).toBe(1);
    stop();

    expect(env.getCloseCalls()).toBe(0);
    expect(env.isSourceStillConnectedToDest()).toBe(true);
  });

  it("downsampleTo16k: 48kHz -> 16kHz giữ đúng độ dài, tần số sin 440Hz và nối mượt nhiều buffer", () => {
    const inRate = 48000;
    const totalSamples = 48000; // 1.0s
    const full = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) {
      full[i] = Math.sin((2 * Math.PI * 440 * i) / inRate);
    }

    const state = createResampleState();
    const parts: Float32Array[] = [];
    for (let offset = 0; offset < totalSamples; offset += 4096) {
      const slice = full.subarray(offset, Math.min(totalSamples, offset + 4096));
      parts.push(downsampleTo16k(slice, inRate, state));
    }

    const totalOut = parts.reduce((s, p) => s + p.length, 0);
    expect(totalOut).toBeGreaterThanOrEqual(15998);
    expect(totalOut).toBeLessThanOrEqual(16002);

    const merged = new Float32Array(totalOut);
    let p = 0;
    for (const part of parts) {
      merged.set(part, p);
      p += part.length;
    }

    // Đếm số lần đổi dấu của sóng sin 440 Hz trong 1 giây (~880 lần qua trục 0)
    let zeroCrossings = 0;
    for (let i = 1; i < merged.length; i++) {
      if ((merged[i - 1] >= 0 && merged[i] < 0) || (merged[i - 1] < 0 && merged[i] >= 0)) {
        zeroCrossings++;
      }
    }
    expect(zeroCrossings).toBeGreaterThanOrEqual(870);
    expect(zeroCrossings).toBeLessThanOrEqual(890);
  });

  it("gắn đúng mediaTime theo tốc độ 1.5x, xóa buffer khi seeking, bỏ qua khi paused/waiting và phát hiện silent-tap", () => {
    const env = createFakeAudioEnv(16000);
    const video = document.createElement("video");
    let currentTime = 10.0;
    let paused = false;
    Object.defineProperty(video, "currentTime", {
      get: () => currentTime,
      configurable: true,
    });
    Object.defineProperty(video, "paused", {
      get: () => paused,
      configurable: true,
    });
    video.playbackRate = 1.5;

    const chunks: AudioChunk[] = [];
    let silentDetected = false;
    const graph = getOrCreateGraph(video, env.createCtx);
    const stop = graph.startTap((c) => chunks.push(c), {
      targetChunkSamples: 8000,
      silentTimeoutSec: 1.0,
      onSilentTap: () => {
        silentDetected = true;
      },
    });

    const tone = new Float32Array(4000).fill(0.2);
    env.emitSamples(tone); // Mở đầu chunk tại t = 10.0
    currentTime = 10.75; // 0.5s thực ở tốc độ 1.5x -> video trôi 0.75s
    env.emitSamples(tone);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].mediaTime).toBeCloseTo(10.0, 2);
    expect(chunks[0].endMediaTime).toBeCloseTo(10.75, 2);

    // Seeking xóa nửa chunk đang gom dở
    currentTime = 11.0;
    env.emitSamples(tone);
    video.dispatchEvent(new Event("seeking"));
    currentTime = 50.0;
    env.emitSamples(tone);
    currentTime = 50.6;
    env.emitSamples(tone);
    expect(chunks).toHaveLength(2);
    expect(chunks[1].mediaTime).toBeCloseTo(50.0, 2);

    // Đang buffering (waiting) hoặc paused thì bỏ qua
    video.dispatchEvent(new Event("waiting"));
    env.emitSamples(tone);
    env.emitSamples(tone);
    expect(chunks).toHaveLength(2);
    video.dispatchEvent(new Event("playing"));

    paused = true;
    env.emitSamples(tone);
    expect(chunks).toHaveLength(2);
    paused = false;

    // Silent-tap khi MSE bị chặn CORS (mẫu = 0 nhưng currentTime vẫn tăng)
    const silence = new Float32Array(8000).fill(0);
    currentTime = 60.0;
    env.emitSamples(silence);
    currentTime = 60.6;
    env.emitSamples(silence);
    currentTime = 61.2;
    env.emitSamples(silence);
    expect(silentDetected).toBe(true);

    stop();
  });

  it("verifyElementTapSafe chặn URL cùng domain trả 302 redirect (opaqueredirect) để không làm câm tiếng video", async () => {
    const origAC = (globalThis as Record<string, unknown>).AudioContext;
    const origFetch = globalThis.fetch;
    (globalThis as Record<string, unknown>).AudioContext = class {};

    try {
      const vRedirect = document.createElement("video");
      Object.defineProperty(vRedirect, "currentSrc", {
        value: "https://site.example/vi/media/video/123/720p?signature=abc",
      });

      // Server trả 302 redirect sang CDN khác domain -> fetch(redirect: "manual") trả type = "opaqueredirect"
      globalThis.fetch = vi.fn(async () => ({
        ok: false,
        status: 0,
        type: "opaqueredirect",
      })) as unknown as typeof fetch;

      expect(await verifyElementTapSafe(vRedirect, "https://site.example")).toEqual({
        ok: false,
        reason: "cross-origin",
      });

      // Server trả 200 OK cùng origin (type = "basic") -> an toàn để gắn element tap
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        type: "basic",
      })) as unknown as typeof fetch;

      expect(await verifyElementTapSafe(vRedirect, "https://site.example")).toEqual({ ok: true });

      // blob: bỏ qua fetch hoàn toàn và trả ok ngay
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as unknown as typeof fetch;
      const vBlob = document.createElement("video");
      Object.defineProperty(vBlob, "currentSrc", { value: "blob:https://site.example/xyz" });
      expect(await verifyElementTapSafe(vBlob, "https://site.example")).toEqual({ ok: true });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      (globalThis as Record<string, unknown>).AudioContext = origAC;
      globalThis.fetch = origFetch;
    }
  });
});
