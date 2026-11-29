/**
 * SubTrans Extension — Nguồn phụ đề trực tiếp từ nhận diện giọng nói (AsrSubtitleSource)
 *
 * - Phát `onCuesChanged` NGAY LẬP TỨC mỗi khi có câu nhận dạng mới để Overlay hiện chữ gốc tức thì,
 *   đồng thời `Scheduler` Tier-1 dịch ngay câu đang phát sang tiếng Việt.
 * - Đặt `liveLagSec = 2.8` để bù độ trễ chờ hết câu + nhận dạng mà vẫn lưu đúng mốc thời gian thật của video
 *   (giúp tua lại xem hoặc xuất file .srt/.vtt khớp chuẩn từng giây).
 */

import type { Cue, TrackRef } from "../../shared/types";
import type { SubtitleSource } from "../adapters/types";
import { normalizeDetectedLang } from "../../asr/models";

const MIN_DISPLAY_DURATION_SEC = 2.2;
const MAX_DISPLAY_DURATION_SEC = 9.0;

export class AsrSubtitleSource implements SubtitleSource {
  public readonly track: TrackRef;
  public liveLagSec: number;

  private cues: Cue[] = [];
  private readonly cueListeners = new Set<(cues: Cue[]) => void>();
  private readonly langListeners = new Set<(lang: string) => void>();
  private disposed = false;

  constructor(opts: {
    platform: "youtube" | "web";
    videoId: string;
    title: string;
    initialLang: string;
    liveLagSec?: number;
  }) {
    const cleanLang = normalizeDetectedLang(opts.initialLang);
    this.track = {
      trackKey: `asr:${opts.platform}:${opts.videoId}`,
      platform: opts.platform,
      videoId: opts.videoId,
      title: opts.title || "🎧 Phụ đề trực tiếp",
      lang: cleanLang,
      kind: "asr",
    };
    this.liveLagSec = opts.liveLagSec ?? 2.8;
  }

  public async load(): Promise<Cue[]> {
    return this.cues.slice();
  }

  public setLiveLagSec(sec: number): void {
    this.liveLagSec = Math.max(0, sec);
  }

  public getCues(): readonly Cue[] {
    return this.cues;
  }

  public onCuesChanged(cb: (cues: Cue[]) => void): () => void {
    this.cueListeners.add(cb);
    return () => this.cueListeners.delete(cb);
  }

  public onLangDetected(cb: (lang: string) => void): () => void {
    this.langListeners.add(cb);
    return () => this.langListeners.delete(cb);
  }

  /**
   * Đưa thêm các đoạn câu vừa nhận dạng vào dòng thời gian:
   * - Cắt chồng lấn với câu trước nếu câu mới bắt đầu sớm hơn `end` kéo dài của câu trước.
   * - Sắp xếp theo `start` để luôn bảo toàn tìm kiếm nhị phân `findSubtitleAtTime` kể cả khi người dùng tua video.
   */
  public appendRecognizedSegments(
    items: ReadonlyArray<{ start: number; end: number; text: string }>,
    detectedLang?: string
  ): void {
    if (this.disposed || items.length === 0) return;

    const normLang = normalizeDetectedLang(detectedLang);
    if (normLang && normLang !== "auto" && normLang !== this.track.lang) {
      this.track.lang = normLang;
      for (const cb of this.langListeners) {
        try {
          cb(normLang);
        } catch {
          // Ignored
        }
      }
    }

    let added = false;
    for (const raw of items) {
      const text = (raw.text || "").replace(/\s+/g, " ").trim();
      if (!text) continue;

      const start = Math.max(0, Math.round(raw.start * 100) / 100);
      const minDur = this.liveLagSec < 1.0 ? 1.4 : MIN_DISPLAY_DURATION_SEC;
      const naturalSpan = Math.max(minDur, raw.end - raw.start);
      const end = Math.round((start + Math.min(MAX_DISPLAY_DURATION_SEC, naturalSpan)) * 100) / 100;

      // Tránh ghi trùng câu y hệt tại cùng vùng thời gian (khi tua lại đúng câu vừa nghe)
      const duplicate = this.cues.some(
        (c) => Math.abs(c.start - start) < 0.8 && c.text.toLowerCase() === text.toLowerCase()
      );
      if (duplicate) continue;

      this.cues.push({ start, end, text });
      added = true;
    }

    if (!added) return;

    this.cues.sort((a, b) => a.start - b.start);

    // Khử chồng lấn thời gian giữa các cue kế tiếp để tìm kiếm nhị phân không bao giờ bỏ sót dòng
    for (let i = 0; i < this.cues.length - 1; i++) {
      const cur = this.cues[i];
      const next = this.cues[i + 1];
      if (cur.end > next.start) {
        this.cues[i] = {
          ...cur,
          end: Math.max(cur.start + 0.25, Math.round((next.start - 0.02) * 100) / 100),
        };
      }
    }

    const snapshot = this.cues.slice();
    for (const cb of this.cueListeners) {
      cb(snapshot);
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.cueListeners.clear();
    this.langListeners.clear();
  }
}
