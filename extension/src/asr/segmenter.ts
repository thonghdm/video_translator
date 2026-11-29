/**
 * SubTrans Extension — Bộ cắt câu theo giọng nói (Energy VAD Segmenter, 16 kHz thuần logic)
 *
 * Đặc điểm:
 * - Cửa sổ phân tích 30 ms (480 mẫu ở 16 kHz).
 * - Ngưỡng thích nghi (adaptive noise floor = phân vị 20% của 3 giây gần nhất).
 * - Pre-roll 150 ms để không mất phụ âm đầu câu.
 * - Mở segment khi có >= 150 ms tiếng nói; đóng khi im lặng >= 420 ms.
 * - Cắt thông minh trong khoảng [5.5 s, 8.0 s] tại điểm có RMS nhỏ nhất (thung lũng năng lượng)
 *   trước khi cắt cứng ở 8.0 s; giữ chồng lấp 0.35 s sang segment kế tiếp để không đứt từ ở biên.
 * - Thời gian startMedia / endMedia bám hoàn toàn theo mediaTime của video.
 */

import { computeRms } from "./wav";

export const ASR_SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 480; // 30 ms @ 16 kHz
const NOISE_HISTORY_FRAMES = 100; // 3.0 s
const PRE_ROLL_FRAMES = 5; // 150 ms
const SPEECH_ONSET_FRAMES = 5; // 150 ms
const SILENCE_CLOSE_FRAMES = 14; // 420 ms
const MIN_SEGMENT_SEC = 0.4;
const SOFT_SPLIT_SEC = 5.5;
const HARD_SPLIT_SEC = 8.0;
const OVERLAP_SEC = 0.35;
const OVERLAP_FRAMES = Math.round((OVERLAP_SEC * ASR_SAMPLE_RATE) / FRAME_SAMPLES); // ~12 frames

export interface SpeechSegment {
  samples: Float32Array;
  startMedia: number;
  endMedia: number;
  rms: number;
  /** Segment này nối tiếp sau một điểm cắt cưỡng bức [5.5s..8s] -> cần khử trùng từ đầu với câu trước */
  hasLeadingOverlap: boolean;
}

export interface SegmenterConfig {
  minSpeechRms?: number;
  silenceCloseMs?: number;
  softSplitSec?: number;
  hardSplitSec?: number;
  overlapSec?: number;
}

interface FrameItem {
  samples: Float32Array;
  rms: number;
  startMedia: number;
  endMedia: number;
}

export class SpeechSegmenter {
  private readonly minSpeechRms: number;
  private readonly silenceCloseFrames: number;
  private readonly softSplitFrames: number;
  private readonly hardSplitFrames: number;
  private readonly overlapFrames: number;

  private pendingSamples = new Float32Array(0);
  private pendingStartMedia = 0;
  private pendingEndMedia = 0;

  private readonly noiseHistory: number[] = [];
  private readonly preRoll: FrameItem[] = [];
  private activeFrames: FrameItem[] = [];
  private speechStreak = 0;
  private silenceStreak = 0;
  private inSpeech = false;
  private nextHasOverlap = false;

  constructor(cfg: SegmenterConfig = {}) {
    this.minSpeechRms = cfg.minSpeechRms ?? 0.008;
    this.silenceCloseFrames = cfg.silenceCloseMs
      ? Math.max(4, Math.round(cfg.silenceCloseMs / 30))
      : SILENCE_CLOSE_FRAMES;
    this.softSplitFrames = Math.round(((cfg.softSplitSec ?? SOFT_SPLIT_SEC) * ASR_SAMPLE_RATE) / FRAME_SAMPLES);
    this.hardSplitFrames = Math.round(((cfg.hardSplitSec ?? HARD_SPLIT_SEC) * ASR_SAMPLE_RATE) / FRAME_SAMPLES);
    this.overlapFrames = cfg.overlapSec !== undefined
      ? Math.max(0, Math.round((cfg.overlapSec * ASR_SAMPLE_RATE) / FRAME_SAMPLES))
      : OVERLAP_FRAMES;
  }

  /** Đưa một chunk 16 kHz kèm mốc thời gian video vào bộ cắt câu; trả về các segment đã hoàn chỉnh */
  public push(samples: Float32Array, mediaTime: number, endMediaTime: number): SpeechSegment[] {
    if (samples.length === 0) return [];
    const safeEnd = Math.max(mediaTime, endMediaTime);

    let combined: Float32Array;
    let startT: number;
    if (this.pendingSamples.length > 0) {
      combined = new Float32Array(this.pendingSamples.length + samples.length);
      combined.set(this.pendingSamples, 0);
      combined.set(samples, this.pendingSamples.length);
      startT = this.pendingStartMedia;
    } else {
      combined = samples;
      startT = mediaTime;
    }

    const totalSamples = combined.length;
    const totalSpan = Math.max(0, safeEnd - startT);
    const fullFrames = Math.floor(totalSamples / FRAME_SAMPLES);
    const emitted: SpeechSegment[] = [];

    for (let f = 0; f < fullFrames; f++) {
      const sIdx = f * FRAME_SAMPLES;
      const eIdx = sIdx + FRAME_SAMPLES;
      const fStart =
        totalSpan > 0
          ? startT + (sIdx / totalSamples) * totalSpan
          : startT + sIdx / ASR_SAMPLE_RATE;
      const fEnd =
        totalSpan > 0
          ? startT + (eIdx / totalSamples) * totalSpan
          : startT + eIdx / ASR_SAMPLE_RATE;
      const frameSamples = combined.slice(sIdx, eIdx);
      const rms = computeRms(frameSamples);

      const seg = this.processFrame({
        samples: frameSamples,
        rms,
        startMedia: fStart,
        endMedia: fEnd,
      });
      if (seg) emitted.push(seg);
    }

    const remStart = fullFrames * FRAME_SAMPLES;
    if (remStart < totalSamples) {
      this.pendingSamples = combined.slice(remStart);
      this.pendingStartMedia =
        totalSpan > 0
          ? startT + (remStart / totalSamples) * totalSpan
          : startT + remStart / ASR_SAMPLE_RATE;
      this.pendingEndMedia = safeEnd;
    } else {
      this.pendingSamples = new Float32Array(0);
      this.pendingStartMedia = safeEnd;
      this.pendingEndMedia = safeEnd;
    }

    return emitted;
  }

  /** Chốt ngay segment đang nói dở (gọi khi pause hoặc dừng nghe) */
  public flush(): SpeechSegment[] {
    if (this.pendingSamples.length > 0 && this.inSpeech) {
      const padded = new Float32Array(this.pendingSamples);
      this.activeFrames.push({
        samples: padded,
        rms: computeRms(padded),
        startMedia: this.pendingStartMedia,
        endMedia: this.pendingEndMedia,
      });
    }
    this.pendingSamples = new Float32Array(0);

    if (!this.inSpeech || this.activeFrames.length === 0) {
      this.clearSpeechState();
      return [];
    }

    const built = this.buildSegment(this.activeFrames, this.nextHasOverlap);
    this.clearSpeechState();
    return built ? [built] : [];
  }

  /** Xóa toàn bộ bộ đệm (gọi khi người dùng tua video seeking) */
  public reset(): void {
    this.pendingSamples = new Float32Array(0);
    this.preRoll.length = 0;
    this.clearSpeechState();
  }

  private clearSpeechState(): void {
    this.activeFrames = [];
    this.speechStreak = 0;
    this.silenceStreak = 0;
    this.inSpeech = false;
    this.nextHasOverlap = false;
  }

  private getSpeechThreshold(): number {
    if (this.noiseHistory.length < 10) {
      return this.minSpeechRms;
    }
    const sorted = this.noiseHistory.slice().sort((a, b) => a - b);
    // Kẹp trần ước lượng nhiễu nền ở 0.02 để tiếng nói liên tục không bao giờ đẩy ngưỡng vượt quá giọng người
    const p20 = Math.min(0.02, sorted[Math.floor(sorted.length * 0.2)] ?? 0);
    return Math.max(this.minSpeechRms, p20 * 2.2 + 0.004);
  }

  private recordNoiseRms(rms: number, isVoiced: boolean): void {
    // Chỉ cập nhật lịch sử nhiễu nền từ các khung không có tiếng nói (hoặc năng lượng rất nhỏ)
    if (isVoiced && rms > this.minSpeechRms * 2) return;
    this.noiseHistory.push(rms);
    if (this.noiseHistory.length > NOISE_HISTORY_FRAMES) {
      this.noiseHistory.shift();
    }
  }

  private processFrame(frame: FrameItem): SpeechSegment | null {
    const threshold = this.getSpeechThreshold();
    const isVoiced = frame.rms >= threshold;
    this.recordNoiseRms(frame.rms, isVoiced);

    if (!this.inSpeech) {
      this.preRoll.push(frame);
      if (this.preRoll.length > PRE_ROLL_FRAMES) {
        this.preRoll.shift();
      }

      if (isVoiced) {
        this.speechStreak++;
        if (this.speechStreak >= SPEECH_ONSET_FRAMES) {
          this.inSpeech = true;
          this.silenceStreak = 0;
          this.activeFrames = this.preRoll.slice();
          this.preRoll.length = 0;
        }
      } else {
        this.speechStreak = 0;
      }
      return null;
    }

    // Đang ở trong một câu nói
    this.activeFrames.push(frame);
    if (isVoiced) {
      this.silenceStreak = 0;
    } else {
      this.silenceStreak++;
    }

    // 1) Kết thúc câu tự nhiên khi im lặng đủ lâu (>= 420 ms)
    if (this.silenceStreak >= this.silenceCloseFrames) {
      // Giữ lại tối đa ~180 ms đuôi im lặng cho tự nhiên, cắt bỏ phần lặng dư phía sau
      const keepTrailing = Math.min(this.silenceStreak, 6);
      const trimCount = this.silenceStreak - keepTrailing;
      const framesToEmit =
        trimCount > 0
          ? this.activeFrames.slice(0, this.activeFrames.length - trimCount)
          : this.activeFrames;
      const seg = this.buildSegment(framesToEmit, this.nextHasOverlap);
      this.clearSpeechState();
      return seg;
    }

    // 2) Cắt thông minh trong vùng [5.5 s, 8.0 s]:
    //    - Nếu gặp điểm lặng ngắn (>= 3 frames ~ 90 ms dưới ngưỡng) sau 5.5 s -> cắt ngay tại đó.
    //    - Nếu chạm mốc cứng 8.0 s mà người nói không nghỉ -> tìm frame có RMS nhỏ nhất trong [5.5 s, 8.0 s] để cắt!
    if (
      this.activeFrames.length >= this.softSplitFrames &&
      this.silenceStreak >= 3
    ) {
      return this.splitAtIndex(this.activeFrames.length);
    }

    if (this.activeFrames.length >= this.hardSplitFrames) {
      let minIdx = this.softSplitFrames;
      let minRms = Infinity;
      for (let i = this.softSplitFrames; i < this.activeFrames.length; i++) {
        if (this.activeFrames[i].rms < minRms) {
          minRms = this.activeFrames[i].rms;
          minIdx = i;
        }
      }
      // Cắt ngay sau điểm yên tĩnh nhất tìm được trong cửa sổ [5.5s..8.0s]
      const cutEnd = Math.max(this.softSplitFrames, minIdx + 1);
      return this.splitAtIndex(cutEnd);
    }

    return null;
  }

  private splitAtIndex(cutEnd: number): SpeechSegment | null {
    const headFrames = this.activeFrames.slice(0, cutEnd);
    const overlapStart = Math.max(0, cutEnd - this.overlapFrames);
    const carryFrames = this.activeFrames.slice(overlapStart);

    const seg = this.buildSegment(headFrames, this.nextHasOverlap);

    this.activeFrames = carryFrames;
    this.inSpeech = carryFrames.length > 0;
    this.silenceStreak = 0;
    this.nextHasOverlap = true;
    return seg;
  }

  private buildSegment(frames: FrameItem[], hasLeadingOverlap: boolean): SpeechSegment | null {
    if (frames.length === 0) return null;
    let totalLen = 0;
    for (const f of frames) totalLen += f.samples.length;

    const durationAudioSec = totalLen / ASR_SAMPLE_RATE;
    if (durationAudioSec < MIN_SEGMENT_SEC) return null;

    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const f of frames) {
      merged.set(f.samples, offset);
      offset += f.samples.length;
    }

    const rms = computeRms(merged);
    if (rms < this.minSpeechRms * 0.6) return null;

    const startMedia = frames[0].startMedia;
    const rawEnd = frames[frames.length - 1].endMedia;
    const endMedia = rawEnd > startMedia ? rawEnd : startMedia + durationAudioSec;

    return {
      samples: merged,
      startMedia,
      endMedia,
      rms,
      hasLeadingOverlap,
    };
  }
}
