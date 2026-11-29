/**
 * SubTrans Extension — Offscreen Document dùng chung trên Chromium:
 * 1) Edge Neural TTS (`target: "subtrans-offscreen-tts"`)
 * 2) Thu âm thanh Tab cho video vướng CORS CDN (`target: "subtrans-offscreen-asr"`):
 *    - Nhận streamId từ `chrome.tabCapture.getMediaStreamId`
 *    - Nối thẳng stream -> destination để tab VẪN PHÁT TIẾNG BÌNH THƯỜNG (không bị câm)
 *    - Nhánh phụ: trộn mono -> downsample 16 kHz -> gom ~0.5s -> gửi PCM16 Base64 về Service Worker
 */

import { synthesizeEdgeTtsLocal } from "../background/engines/edgeTts";
import type { TtsVoice } from "../shared/messages";
import { createResampleState, downsampleTo16k, mixToMono } from "../content/asr/audioTap";
import { computeRms, float32ToPcm16Base64 } from "../asr/wav";
import { prebufferController, type StartPrebufferParams } from "./prebuffer";

export interface OffscreenTtsRequest {
  target: "subtrans-offscreen-tts";
  type: "offscreen.tts.synthesize" | "offscreen.tts.cancel";
  reqId: string;
  text?: string;
  voice?: TtsVoice;
  rate?: string;
  timeoutMs?: number;
}

export interface OffscreenAsrRequest {
  target: "subtrans-offscreen-asr";
  type: "offscreen.asr.start" | "offscreen.asr.stop" | "offscreen.asr.setMute";
  streamId?: string;
  tabId?: number;
  muted?: boolean;
}

export interface OffscreenPrebufferRequest {
  target: "subtrans-offscreen-prebuffer";
  type: "offscreen.prebuffer.start" | "offscreen.prebuffer.playhead" | "offscreen.prebuffer.stop";
  tabId?: number;
  url?: string;
  candidateHlsUrls?: string[];
  playheadSec?: number;
  queueDepth?: number;
  gen?: number;
}

const inFlightTts = new Map<string, AbortController>();

interface ActiveTabCapture {
  tabId: number;
  stream: MediaStream;
  ctx: AudioContext;
  passthroughGain: GainNode;
  cleanup: () => void;
}

let activeCapture: ActiveTabCapture | null = null;
const TARGET_CHUNK_SAMPLES = 4000; // ~0.25s @ 16 kHz (giảm độ trễ phụ đề trực tiếp)

function stopActiveCapture(): void {
  if (!activeCapture) return;
  const current = activeCapture;
  activeCapture = null;
  try {
    current.cleanup();
  } catch {
    // Ignored
  }
}

async function startOffscreenTabCapture(
  streamId: string,
  tabId: number,
  initialMuted = false
): Promise<void> {
  stopActiveCapture();

  const constraints = {
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  } as unknown as MediaStreamConstraints;

  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  const ctx = new AudioContext();
  if (ctx.state === "suspended") {
    await ctx.resume().catch(() => {});
  }

  const source = ctx.createMediaStreamSource(stream);
  // Nối qua passthroughGain -> destination: 1.0 nghe bình thường, 0.0 tắt loa (chỉ xem sub im lặng)
  const passthroughGain = ctx.createGain();
  passthroughGain.gain.value = initialMuted ? 0 : 1.0;
  source.connect(passthroughGain);
  passthroughGain.connect(ctx.destination);

  const processor = ctx.createScriptProcessor(4096, 2, 1);
  const zeroGain = ctx.createGain();
  zeroGain.gain.value = 0;
  source.connect(processor);
  processor.connect(zeroGain);
  zeroGain.connect(ctx.destination);

  const resampleState = createResampleState();
  let accum: Float32Array[] = [];
  let accumLen = 0;
  let stopped = false;

  processor.onaudioprocess = (ev: AudioProcessingEvent) => {
    if (stopped) return;
    const mono = mixToMono(ev.inputBuffer);
    if (mono.length === 0) return;

    const resampled = downsampleTo16k(
      mono,
      ev.inputBuffer.sampleRate || ctx.sampleRate || 48000,
      resampleState
    );
    if (resampled.length === 0) return;

    accum.push(resampled);
    accumLen += resampled.length;

    if (accumLen >= TARGET_CHUNK_SAMPLES) {
      const merged = new Float32Array(accumLen);
      let offset = 0;
      for (const part of accum) {
        merged.set(part, offset);
        offset += part.length;
      }
      accum = [];
      accumLen = 0;

      const rms = computeRms(merged);
      const pcmBase64 = float32ToPcm16Base64(merged);
      try {
        chrome.runtime.sendMessage({
          target: "subtrans-bg-asr",
          type: "offscreen.asr.chunk",
          tabId,
          pcmBase64,
          rms,
        });
      } catch {
        // SW tạm ngủ hoặc đã đóng
      }
    }
  };

  const audioTrack = stream.getAudioTracks()[0];
  const onEnded = () => {
    if (stopped) return;
    stopActiveCapture();
    try {
      chrome.runtime.sendMessage({
        target: "subtrans-bg-asr",
        type: "offscreen.asr.ended",
        tabId,
      });
    } catch {
      // Ignored
    }
  };
  audioTrack?.addEventListener("ended", onEnded);

  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    audioTrack?.removeEventListener("ended", onEnded);
    processor.onaudioprocess = null;
    try {
      processor.disconnect();
      zeroGain.disconnect();
      passthroughGain.disconnect();
      source.disconnect();
    } catch {
      // Ignored
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignored
      }
    }
    void ctx.close().catch(() => {});
  };

  activeCapture = { tabId, stream, ctx, passthroughGain, cleanup };
}

chrome.runtime.onMessage.addListener(
  (
    msg: OffscreenTtsRequest | OffscreenAsrRequest | OffscreenPrebufferRequest,
    _sender,
    sendResponse
  ) => {
    if (!msg || typeof msg !== "object") return false;

    if (msg.target === "subtrans-offscreen-tts") {
      if (msg.type === "offscreen.tts.cancel") {
        const ctrl = inFlightTts.get(msg.reqId);
        if (ctrl) {
          ctrl.abort();
          inFlightTts.delete(msg.reqId);
        }
        sendResponse({ ok: true });
        return false;
      }

      if (msg.type === "offscreen.tts.synthesize") {
        const ctrl = new AbortController();
        inFlightTts.set(msg.reqId, ctrl);

        synthesizeEdgeTtsLocal({
          text: msg.text ?? "",
          voice: msg.voice ?? "vi-VN-HoaiMyNeural",
          rate: msg.rate,
          signal: ctrl.signal,
          timeoutMs: msg.timeoutMs,
        })
          .then((audioBase64) => {
            sendResponse({ ok: true, audioBase64 });
          })
          .catch((err: unknown) => {
            const isAbort = err instanceof Error && err.name === "AbortError";
            sendResponse({
              ok: false,
              aborted: isAbort,
              error: (err as Error)?.message || String(err),
            });
          })
          .finally(() => {
            inFlightTts.delete(msg.reqId);
          });

        return true;
      }
      return false;
    }

    if (msg.target === "subtrans-offscreen-asr") {
      if (msg.type === "offscreen.asr.stop") {
        stopActiveCapture();
        sendResponse({ ok: true });
        return false;
      }
      if (msg.type === "offscreen.asr.setMute") {
        if (activeCapture) {
          activeCapture.passthroughGain.gain.value = msg.muted ? 0 : 1.0;
        }
        sendResponse({ ok: true });
        return false;
      }
      if (msg.type === "offscreen.asr.start") {
        if (!msg.streamId || typeof msg.tabId !== "number") {
          sendResponse({ ok: false, error: "Thiếu streamId hoặc tabId cho TabCapture" });
          return false;
        }
        startOffscreenTabCapture(msg.streamId, msg.tabId, Boolean(msg.muted))
          .then(() => sendResponse({ ok: true }))
          .catch((err: unknown) =>
            sendResponse({
              ok: false,
              error: (err as Error)?.message || String(err),
            })
          );
        return true;
      }
    }

    if (msg.target === "subtrans-offscreen-prebuffer") {
      if (msg.type === "offscreen.prebuffer.stop") {
        prebufferController.stop();
        sendResponse({ ok: true });
        return false;
      }
      if (msg.type === "offscreen.prebuffer.playhead") {
        prebufferController.updatePlayhead(
          msg.playheadSec ?? 0,
          msg.gen ?? 1,
          msg.queueDepth ?? 0
        );
        sendResponse({ ok: true });
        return false;
      }
      if (msg.type === "offscreen.prebuffer.start") {
        if (!msg.url || typeof msg.tabId !== "number") {
          sendResponse({ ok: false, reason: "missing-url-or-tabId" });
          return false;
        }
        const params: StartPrebufferParams = {
          tabId: msg.tabId,
          url: msg.url,
          candidateHlsUrls: msg.candidateHlsUrls,
          playheadSec: msg.playheadSec ?? 0,
          gen: msg.gen ?? 1,
        };
        prebufferController
          .start(params)
          .then((res) => sendResponse(res))
          .catch((err: unknown) =>
            sendResponse({ ok: false, reason: (err as Error)?.message || "start-error" })
          );
        return true;
      }
    }

    return false;
  }
);
