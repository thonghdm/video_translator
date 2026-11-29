import { describe, it, expect } from "vitest";
import { SpeechSegmenter, ASR_SAMPLE_RATE } from "../src/asr/segmenter";
import { dedupeBoundaryOverlap, isAsrHallucination } from "../src/asr/filter";
import {
  encodeWav16k,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
} from "../src/asr/wav";

function makeSine(sec: number, amp: number, freq = 220): Float32Array {
  const n = Math.floor(sec * ASR_SAMPLE_RATE);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freq * i) / ASR_SAMPLE_RATE);
  }
  return out;
}

describe("SpeechSegmenter (VAD), Filter & WAV Codec", () => {
  it("tách chính xác câu nói giữa hai khoảng lặng và giữ đúng thời gian video", () => {
    const seg = new SpeechSegmenter();
    const out = [
      ...seg.push(makeSine(0.5, 0.0005), 0.0, 0.5), // im lặng nền
      ...seg.push(makeSine(1.2, 0.15), 0.5, 1.7), // tiếng nói [0.5 .. 1.7]
      ...seg.push(makeSine(0.6, 0.0005), 1.7, 2.3), // khoảng nghỉ chốt câu
    ];

    expect(out).toHaveLength(1);
    expect(out[0].startMedia).toBeGreaterThanOrEqual(0.32);
    expect(out[0].startMedia).toBeLessThanOrEqual(0.56);
    expect(out[0].endMedia).toBeGreaterThanOrEqual(1.68);
    expect(out[0].endMedia).toBeLessThanOrEqual(1.95);
    expect(out[0].hasLeadingOverlap).toBe(false);
  });

  it("cắt thông minh tại thung lũng RMS thấp nhất trong cửa sổ [5.5s, 8.0s] và giữ chồng lấp 0.35s", () => {
    const seg = new SpeechSegmenter();
    // Tạo 8.2s nói liên tục nhưng có một khe nhỏ năng lượng thấp ở ~6.4s (nhỏ nhưng chưa đủ 420ms để đóng tự nhiên)
    const part1 = makeSine(6.35, 0.18);
    const valley = makeSine(0.06, 0.012); // khe nhẹ tại 6.35s..6.41s
    const part2 = makeSine(1.8, 0.18);

    const emitted = [
      ...seg.push(part1, 10.0, 16.35),
      ...seg.push(valley, 16.35, 16.41),
      ...seg.push(part2, 16.41, 18.21),
    ];

    expect(emitted.length).toBeGreaterThanOrEqual(1);
    const first = emitted[0];
    // Phải cắt quanh khe yên tĩnh ~16.4s thay vì cắt bừa ở 18.0s
    expect(first.endMedia).toBeGreaterThanOrEqual(16.25);
    expect(first.endMedia).toBeLessThanOrEqual(16.55);

    const rest = seg.flush();
    expect(rest).toHaveLength(1);
    expect(rest[0].hasLeadingOverlap).toBe(true);
    // Segment sau bắt đầu sớm hơn first.endMedia khoảng ~0.35s chồng lấp
    expect(first.endMedia - rest[0].startMedia).toBeGreaterThanOrEqual(0.25);
    expect(first.endMedia - rest[0].startMedia).toBeLessThanOrEqual(0.45);
  });

  it("reset() bỏ sạch câu đang dở khi tua video; flush() chốt câu đang dở khi pause", () => {
    const seg = new SpeechSegmenter();
    seg.push(makeSine(1.0, 0.15), 5.0, 6.0);
    seg.reset();
    expect(seg.flush()).toHaveLength(0);

    seg.push(makeSine(0.9, 0.15), 20.0, 20.9);
    const flushed = seg.flush();
    expect(flushed).toHaveLength(1);
    expect(flushed[0].startMedia).toBeCloseTo(20.0, 1);
  });

  it("bộ lọc ảo giác đa ngôn ngữ (Anh, Hàn, Nhật, Trung, Việt) và khử trùng từ ở biên", () => {
    expect(isAsrHallucination("[Music]", 0.05)).toBe(true);
    expect(isAsrHallucination("(Applause)", 0.05)).toBe(true);
    expect(isAsrHallucination("Thank you for watching!", 0.05)).toBe(true);
    expect(isAsrHallucination("ご視聴ありがとうございました。", 0.04)).toBe(true);
    expect(isAsrHallucination("시청해 주셔서 감사합니다", 0.04)).toBe(true);
    expect(isAsrHallucination("字幕由 Amara.org 社区提供", 0.04)).toBe(true);
    expect(isAsrHallucination("the the the the", 0.08)).toBe(true);
    expect(isAsrHallucination("Welcome to today's lecture on distributed systems.", 0.06)).toBe(
      false
    );

    // Khử trùng biên cho tiếng Anh (không phân biệt hoa thường & dấu câu, không mất từ)
    expect(
      dedupeBoundaryOverlap(
        "We are going to build a modern",
        "build a modern, scalable web application."
      )
    ).toBe("scalable web application.");

    // Không trùng thì giữ nguyên 100%
    expect(dedupeBoundaryOverlap("First sentence here.", "Second sentence starts cleanly.")).toBe(
      "Second sentence starts cleanly."
    );

    // Khử trùng biên cho tiếng Nhật / tiếng Trung không khoảng trắng
    expect(dedupeBoundaryOverlap("今日は機械学習の基礎", "学習の基礎について説明します。")).toBe(
      "について説明します。"
    );
  });

  it("encodeWav16k và PCM16 Base64 bảo toàn header RIFF WAVE cùng biên độ mẫu", () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const wav = encodeWav16k(samples, 16000);
    expect(wav.byteLength).toBe(44 + samples.length * 2);
    const header = String.fromCharCode(...wav.subarray(0, 4));
    const wave = String.fromCharCode(...wav.subarray(8, 12));
    expect(header).toBe("RIFF");
    expect(wave).toBe("WAVE");

    const b64 = float32ToPcm16Base64(samples);
    const restored = pcm16Base64ToFloat32(b64);
    expect(restored).toHaveLength(samples.length);
    expect(restored[1]).toBeCloseTo(0.5, 3);
    expect(restored[2]).toBeCloseTo(-0.5, 3);
  });
});
