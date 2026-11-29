/**
 * SubTrans Extension — Bộ mã hóa WAV 16 kHz Mono & chuyển đổi PCM Base64 an toàn
 * Dùng cho cả Cloud ASR (Groq Whisper / Gemini Audio) và truyền chunk âm thanh từ Offscreen TabCapture.
 */

const BASE64_CHUNK_BYTES = 32 * 1024;

/** Chuyển Uint8Array sang chuỗi Base64 theo khối 32 KB (tránh tràn Call Stack trên mảng lớn) */
export function uint8ToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, Math.min(offset + BASE64_CHUNK_BYTES, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** Giải mã chuỗi Base64 sang Uint8Array */
export function base64ToUint8(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** Nén Float32Array [-1..1] sang Int16 PCM Base64 để truyền gọn qua chrome.runtime / Port */
export function float32ToPcm16Base64(samples: Float32Array): string {
  const pcmBytes = new Uint8Array(samples.length * 2);
  const view = new DataView(pcmBytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const s = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(i * 2, s, true);
  }
  return uint8ToBase64(pcmBytes);
}

/** Giải mã Int16 PCM Base64 ngược về Float32Array [-1..1] */
export function pcm16Base64ToFloat32(b64: string): Float32Array {
  const bytes = base64ToUint8(b64);
  const count = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < count; i++) {
    const s = view.getInt16(i * 2, true);
    out[i] = s < 0 ? s / 0x8000 : s / 0x7fff;
  }
  return out;
}

/** Tính năng lượng RMS của mẫu âm thanh */
export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Đóng gói Float32Array mono thành file WAV chuẩn RIFF 16-bit PCM Little-Endian.
 * Kích thước: 44 bytes header + samples.length * 2 bytes (~32 KB / giây ở 16 kHz).
 */
export function encodeWav16k(samples: Float32Array, sampleRate = 16000): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  // RIFF chunk descriptor
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");

  // fmt sub-chunk
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  // data sub-chunk
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

/** Đóng gói thẳng Float32Array thành chuỗi Base64 của file WAV 16 kHz */
export function encodeWav16kBase64(samples: Float32Array, sampleRate = 16000): string {
  return uint8ToBase64(encodeWav16k(samples, sampleRate));
}
