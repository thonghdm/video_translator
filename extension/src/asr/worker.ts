/**
 * SubTrans Extension — Web Worker điều phối hàng đợi nhận dạng Whisper cục bộ
 *
 * - Hàng đợi tối đa 2 segment chờ: nếu đầy thì ưu tiên gộp 2 segment liền kề khi tổng độ dài <= 8.0s,
 *   chỉ bỏ segment cũ nhất khi vượt quá 8.0s (gửi `{ t: "dropped", total }`).
 * - Theo dõi `gen`: khi người dùng tua video (`reset(gen)`), xóa sạch hàng đợi cũ và bỏ kết quả đang chạy dở.
 * - Áp dụng bộ lọc ảo giác (`isAsrHallucination`) và khử trùng từ biên (`dedupeBoundaryOverlap`).
 */

import type { FromHost, ToHost } from "./protocol";
import { ASR_SAMPLE_RATE } from "./segmenter";
import { dedupeBoundaryOverlap, isAsrHallucination } from "./filter";
import {
  WhisperTransformersTranscriber,
  type Transcriber,
} from "./transcriber";

export type WorkerInbound =
  | (Extract<ToHost, { t: "init" }> & { ortBaseUrl: string })
  | Exclude<ToHost, { t: "init" }>;

interface QueuedSegment {
  samples: Float32Array;
  startMedia: number;
  endMedia: number;
  rms: number;
  hasLeadingOverlap: boolean;
  gen: number;
}

const MAX_QUEUE_LEN = 2;
const MAX_PREBUFFER_QUEUE_LEN = 8;
const MAX_MERGED_SEC = 8.0;

export class AsrWorkerController {
  private readonly queue: QueuedSegment[] = [];
  private processing = false;
  private currentGen = 0;
  private droppedTotal = 0;
  private lastEmittedText = "";
  private activeLang = "auto";
  private stopped = false;

  constructor(
    private readonly transcriber: Transcriber,
    private readonly emit: (msg: FromHost) => void
  ) {}

  public async handleMessage(msg: WorkerInbound): Promise<void> {
    if (this.stopped && msg.t !== "stop") return;

    switch (msg.t) {
      case "init": {
        this.activeLang = msg.lang || "auto";
        if (typeof msg.gen === "number") {
          this.currentGen = msg.gen;
        }
        try {
          const caps = await this.transcriber.init({
            model: msg.model,
            lang: msg.lang,
            ortBaseUrl: msg.ortBaseUrl,
            onProgress: (phase, pct, modelId) => {
              this.emit({ t: "progress", phase, pct, modelId });
            },
          });
          if (this.stopped) return;
          this.emit({
            t: "ready",
            backend: caps.backend,
            model: caps.modelId,
            benchMs: caps.benchMs,
            perfTier: caps.perfTier,
          });
          if (this.queue.length > 0) {
            void this.pump();
          }
        } catch (err: unknown) {
          const rawCode = (err as { code?: string })?.code;
          const rawMsg = (err as Error)?.message || String(err);
          const code =
            rawCode === "device-too-slow"
              ? "device-too-slow"
              : rawCode === "no-webgpu"
              ? "no-webgpu"
              : /memory|oom|allocation/i.test(rawMsg)
              ? "oom"
              : /fetch|network|download|huggingface/i.test(rawMsg)
              ? "model-download"
              : "backend";
          this.emit({ t: "error", code, message: rawMsg });
        }
        break;
      }

      case "segment": {
        if (msg.gen !== this.currentGen) return;
        this.enqueue(
          {
            samples: msg.samples,
            startMedia: msg.startMedia,
            endMedia: msg.endMedia,
            rms: msg.rms,
            hasLeadingOverlap: msg.hasLeadingOverlap,
            gen: msg.gen,
          },
          Boolean(msg.prebuffer)
        );
        void this.pump();
        break;
      }

      case "reset": {
        this.currentGen = msg.gen;
        this.queue.length = 0;
        this.lastEmittedText = "";
        break;
      }

      case "stop": {
        this.stopped = true;
        this.queue.length = 0;
        await this.transcriber.dispose();
        break;
      }
    }
  }

  private enqueue(item: QueuedSegment, isPrebuffer = false): void {
    const maxLen = isPrebuffer ? MAX_PREBUFFER_QUEUE_LEN : MAX_QUEUE_LEN;
    if (this.queue.length < maxLen) {
      this.queue.push(item);
      return;
    }

    if (isPrebuffer) {
      // Ở chế độ pre-buffer, giữ thứ tự các segment tương lai mới hơn mà chỉ gộp nhẹ nếu rất ngắn
      this.queue.shift();
      this.queue.push(item);
      this.droppedTotal++;
      this.emit({ t: "dropped", total: this.droppedTotal });
      return;
    }

    // Hàng đợi đầy: ưu tiên gộp 2 segment đang chờ nếu tổng độ dài âm thanh <= 8.0s để không mất chữ
    const first = this.queue[0];
    const second = this.queue[1];
    const combinedSamples = first.samples.length + second.samples.length;
    if (combinedSamples / ASR_SAMPLE_RATE <= MAX_MERGED_SEC) {
      const mergedBuf = new Float32Array(combinedSamples);
      mergedBuf.set(first.samples, 0);
      mergedBuf.set(second.samples, first.samples.length);
      this.queue[0] = {
        samples: mergedBuf,
        startMedia: first.startMedia,
        endMedia: Math.max(first.endMedia, second.endMedia),
        rms: Math.max(first.rms, second.rms),
        hasLeadingOverlap: first.hasLeadingOverlap,
        gen: second.gen,
      };
      this.queue[1] = item;
      return;
    }

    // Đã vượt 8.0s -> bỏ segment cũ nhất để không tích lũy độ trễ
    this.queue.shift();
    this.queue.push(item);
    this.droppedTotal++;
    this.emit({ t: "dropped", total: this.droppedTotal });
  }

  private async pump(): Promise<void> {
    if (this.processing || this.stopped) return;
    if (!this.transcriber.getCapabilities()) return;

    this.processing = true;
    try {
      while (this.queue.length > 0 && !this.stopped) {
        const seg = this.queue.shift()!;
        if (seg.gen !== this.currentGen) continue;

        let out;
        try {
          out = await this.transcriber.transcribe(seg.samples, this.activeLang);
        } catch (err: unknown) {
          const msg = (err as Error)?.message || String(err);
          if (/memory|oom|allocation/i.test(msg)) {
            this.emit({ t: "error", code: "oom", message: "Tràn bộ nhớ khi chạy Whisper cục bộ" });
            break;
          }
          continue;
        }

        // Nếu người dùng đã tua sang vị trí mới trong lúc đang nhận dạng -> bỏ qua kết quả cũ!
        if (this.stopped || seg.gen !== this.currentGen) continue;

        const items = this.mapChunksToMediaTimeline(seg, out.chunks, out.text);
        if (items.length > 0) {
          this.emit({
            t: "segments",
            items,
            detectedLang: out.detectedLang,
            gen: seg.gen,
          });
        }
      }
    } finally {
      this.processing = false;
    }
  }

  private mapChunksToMediaTimeline(
    seg: QueuedSegment,
    chunks: Array<{ timestamp: [number, number | null]; text: string }>,
    fallbackText: string
  ): Array<{ start: number; end: number; text: string }> {
    const audioDur = Math.max(0.1, seg.samples.length / ASR_SAMPLE_RATE);
    const mediaSpan = Math.max(0.2, seg.endMedia - seg.startMedia);
    const scale = mediaSpan / audioDur;

    const rawItems: Array<{ start: number; end: number; text: string }> = [];

    if (chunks.length > 0) {
      for (const ch of chunks) {
        const relStart = Math.max(0, ch.timestamp[0] ?? 0);
        const relEnd =
          ch.timestamp[1] !== null && ch.timestamp[1] > relStart
            ? Math.min(audioDur, ch.timestamp[1])
            : audioDur;
        const start = seg.startMedia + relStart * scale;
        const end = Math.max(start + 0.3, seg.startMedia + relEnd * scale);
        rawItems.push({ start, end: Math.min(seg.endMedia + 0.5, end), text: ch.text });
      }
    } else if (fallbackText) {
      rawItems.push({ start: seg.startMedia, end: seg.endMedia, text: fallbackText });
    }

    const filtered: Array<{ start: number; end: number; text: string }> = [];
    let isFirst = true;

    for (const it of rawItems) {
      let text = it.text.replace(/\s+/g, " ").trim();
      if (!text) continue;

      if (isFirst && seg.hasLeadingOverlap && this.lastEmittedText) {
        text = dedupeBoundaryOverlap(this.lastEmittedText, text);
      }
      isFirst = false;

      if (!text || isAsrHallucination(text, seg.rms, this.lastEmittedText)) {
        continue;
      }

      this.lastEmittedText = text;
      filtered.push({
        start: Math.round(it.start * 100) / 100,
        end: Math.round(Math.max(it.start + 0.4, it.end) * 100) / 100,
        text,
      });
    }

    return filtered;
  }
}

// Tự động gắn listener khi file này được nạp như một Web Worker thật
const isWorkerScope =
  typeof self !== "undefined" &&
  typeof (self as unknown as { DedicatedWorkerGlobalScope?: unknown }).DedicatedWorkerGlobalScope !==
    "undefined";

if (isWorkerScope) {
  const controller = new AsrWorkerController(new WhisperTransformersTranscriber(), (msg) => {
    self.postMessage(msg);
  });
  self.addEventListener("message", (ev: MessageEvent<WorkerInbound>) => {
    void controller.handleMessage(ev.data);
  });
}
