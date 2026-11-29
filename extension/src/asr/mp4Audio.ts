/**
 * SubTrans Extension — Bộ phân tích MP4 thuần TypeScript cho Pre-buffer Audio Lookahead
 *
 * - Hỗ trợ đọc header MP4 (`ftyp`, `moov` ở đầu HOẶC cuối file sau `mdat`) qua HTTP `Range` request.
 * - Hỗ trợ cả MP4 chuẩn (`stbl`: `stts`, `stsc`, `stsz`/`stz2`, `stco`/`co64`) lẫn fragmented MP4 (`mvex`/`sidx`).
 * - Hỗ trợ đóng gói ADTS header cho các frame AAC (`mp4a`) để giải mã chuẩn xác bằng `AudioContext.decodeAudioData()`
 *   hoặc cấp dữ liệu trực tiếp cho WebCodecs `AudioDecoder`.
 * - Mọi HTTP request tuân thủ `credentials: "omit"`, `cache: "no-store"`, `referrerPolicy: "no-referrer"`.
 */

export interface Mp4Box {
  type: string;
  offset: number; // offset tuyệt đối trong file (hoặc buffer)
  size: number; // tổng kích thước box gồm header
  headerSize: number; // 8 hoặc 16 (64-bit largesize)
}

export interface Mp4AudioSampleLocation {
  index: number;
  startSec: number;
  endSec: number;
  byteOffset: number;
  byteSize: number;
}

export interface Mp4FragmentLocation {
  index: number;
  startSec: number;
  endSec: number;
  byteOffset: number;
  byteSize: number;
}

export interface Mp4AudioTrackInfo {
  fragmented: boolean;
  timescale: number;
  durationSec: number;
  /** Ví dụ "mp4a.40.2", "mp3", "opus", "flac" */
  codec: string;
  /** AudioSpecificConfig cho AAC/mp4a (dùng cho AudioDecoder hoặc tạo ADTS header) */
  audioConfig: Uint8Array;
  sampleRate: number;
  channelCount: number;
  /** Dùng cho MP4 thường: vị trí từng audio sample theo thời gian */
  sampleStartsSec?: Float64Array;
  sampleDurationsSec?: Float32Array;
  sampleOffsets?: Float64Array;
  sampleSizes?: Uint32Array;
  /** Dùng cho fragmented MP4 có sidx */
  initRange?: { start: number; end: number };
  fragments?: Mp4FragmentLocation[];
}

export interface CoalescedByteRange {
  start: number;
  end: number; // inclusive
  samples: Mp4AudioSampleLocation[];
}

export type Mp4ProbeResult =
  | {
      ok: true;
      url: string;
      totalSize: number;
      track: Mp4AudioTrackInfo;
    }
  | {
      ok: false;
      reason:
        | "no-range"
        | "http-error"
        | "no-moov"
        | "no-audio"
        | "unsupported-fmp4"
        | "parse-error";
      status?: number;
      detail?: string;
    };

const FREQUENCY_INDEX_TABLE = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function readU32(buf: Uint8Array, pos: number): number {
  return (
    ((buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3]) >>> 0
  );
}

function readU16(buf: Uint8Array, pos: number): number {
  return (buf[pos] << 8) | buf[pos + 1];
}

function readU64(buf: Uint8Array, pos: number): number {
  const hi = readU32(buf, pos);
  const lo = readU32(buf, pos + 4);
  return hi * 4294967296 + lo;
}

function readType(buf: Uint8Array, pos: number): string {
  return String.fromCharCode(buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]);
}

/** Quét danh sách các box con nằm trong khoảng `[start, end)` của buffer */
export function scanMp4Boxes(
  buf: Uint8Array,
  start = 0,
  end = buf.length,
  baseOffset = 0
): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let pos = start;
  const limit = Math.min(end, buf.length);

  while (pos + 8 <= limit) {
    const rawSize = readU32(buf, pos);
    const type = readType(buf, pos + 4);
    let size = rawSize;
    let headerSize = 8;

    if (rawSize === 1) {
      if (pos + 16 > limit) break;
      size = readU64(buf, pos + 8);
      headerSize = 16;
    } else if (rawSize === 0) {
      size = limit - pos;
    }

    if (!Number.isFinite(size) || size < headerSize) break;

    boxes.push({
      type,
      offset: baseOffset + pos,
      size,
      headerSize,
    });

    if (pos + size > limit) break;
    pos += size;
  }

  return boxes;
}

function findChildBox(
  buf: Uint8Array,
  parent: Mp4Box,
  targetType: string,
  baseOffset = 0
): Mp4Box | null {
  const relStart = parent.offset - baseOffset + parent.headerSize;
  const relEnd = Math.min(buf.length, parent.offset - baseOffset + parent.size);
  const children = scanMp4Boxes(buf, relStart, relEnd, baseOffset);
  return children.find((b) => b.type === targetType) ?? null;
}

function findChildBoxes(
  buf: Uint8Array,
  parent: Mp4Box,
  targetType: string,
  baseOffset = 0
): Mp4Box[] {
  const relStart = parent.offset - baseOffset + parent.headerSize;
  const relEnd = Math.min(buf.length, parent.offset - baseOffset + parent.size);
  const children = scanMp4Boxes(buf, relStart, relEnd, baseOffset);
  return children.filter((b) => b.type === targetType);
}

/** Đọc descriptor độ dài kiểu MPEG-4 ESDS */
function readEsdsLength(buf: Uint8Array, pos: number, end: number): { len: number; next: number } {
  let len = 0;
  let i = pos;
  for (let count = 0; count < 4 && i < end; count++) {
    const byte = buf[i++];
    len = (len << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) break;
  }
  return { len, next: i };
}

/** Giải mã hộp `esds` (FullBox) để lấy `objectTypeIndication` và `AudioSpecificConfig` */
function parseEsdsBox(buf: Uint8Array, start: number, end: number): {
  oti: number;
  audioConfig: Uint8Array;
} {
  let pos = start + 4; // bỏ version + flags
  let oti = 0x40; // MPEG-4 Audio mặc định
  let audioConfig = new Uint8Array(0);

  while (pos + 2 <= end) {
    const tag = buf[pos++];
    const { len, next } = readEsdsLength(buf, pos, end);
    pos = next;
    const descEnd = Math.min(end, pos + len);

    if (tag === 0x03) {
      // ES_Descriptor: ES_ID(2) + flags(1)
      if (pos + 3 > descEnd) break;
      const flags = buf[pos + 2];
      pos += 3;
      if (flags & 0x80) pos += 2; // streamDependenceFlag
      if (flags & 0x40 && pos < descEnd) {
        pos += 1 + buf[pos]; // URL
      }
      if (flags & 0x20) pos += 2; // OCRstreamFlag
      continue;
    }

    if (tag === 0x04) {
      // DecoderConfigDescriptor: objectTypeIndication(1), streamType(1), bufferSizeDB(3), maxBitrate(4), avgBitrate(4)
      if (pos < descEnd) oti = buf[pos];
      pos += 13;
      continue;
    }

    if (tag === 0x05) {
      // DecoderSpecificInfo = AudioSpecificConfig
      audioConfig = new Uint8Array(buf.subarray(pos, descEnd));
      break;
    }

    pos = descEnd;
  }

  return { oti, audioConfig };
}

/** Suy ra thông tin AAC Profile / sampleRate / channelCount từ 2 byte đầu AudioSpecificConfig */
export function decodeAudioSpecificConfig(asc: Uint8Array): {
  audioObjectType: number;
  freqIndex: number;
  sampleRate: number;
  channelCount: number;
} {
  if (asc.length < 2) {
    return { audioObjectType: 2, freqIndex: 4, sampleRate: 44100, channelCount: 2 };
  }
  const b0 = asc[0];
  const b1 = asc[1];
  let aot = (b0 >> 3) & 0x1f;
  let freqIndex = ((b0 & 0x07) << 1) | ((b1 >> 7) & 0x01);
  let channelCount = (b1 >> 3) & 0x0f;
  let sampleRate = FREQUENCY_INDEX_TABLE[freqIndex] ?? 44100;

  if (freqIndex === 15 && asc.length >= 5) {
    sampleRate =
      (((asc[1] & 0x7f) << 17) | (asc[2] << 9) | (asc[3] << 1) | ((asc[4] >> 7) & 0x01)) >>> 0;
    channelCount = (asc[4] >> 3) & 0x0f;
    // Ánh xạ sang freqIndex gần nhất nếu tạo ADTS
    let bestIdx = 4;
    let bestDiff = Infinity;
    for (let i = 0; i < FREQUENCY_INDEX_TABLE.length; i++) {
      const diff = Math.abs(FREQUENCY_INDEX_TABLE[i] - sampleRate);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    freqIndex = bestIdx;
  }

  // HE-AAC (SBR=5 / PS=29) có tần số lõi thường = một nửa -> trong ADTS vẫn dùng tần số lõi + LC profile tương thích
  if (aot === 5 || aot === 29) {
    aot = 2;
  }

  return {
    audioObjectType: aot || 2,
    freqIndex: freqIndex < 13 ? freqIndex : 4,
    sampleRate,
    channelCount: channelCount || 2,
  };
}

/**
 * Tạo luồng ADTS hoàn chỉnh từ danh sách các AAC raw frames (mỗi frame là 1 audio sample trong `mdat`)
 * -> có thể đưa thẳng vào `AudioContext.decodeAudioData()` trên mọi trình duyệt Chromium.
 */
export function buildAdtsStreamFromAacFrames(
  frames: ReadonlyArray<Uint8Array>,
  audioConfig: Uint8Array,
  fallbackSampleRate = 44100,
  fallbackChannels = 2
): Uint8Array {
  let aot = 2; // AAC LC
  let freqIdx = FREQUENCY_INDEX_TABLE.indexOf(fallbackSampleRate);
  if (freqIdx < 0) freqIdx = 4;
  let chanCfg = Math.min(7, Math.max(1, fallbackChannels));

  if (audioConfig.length >= 2) {
    const parsed = decodeAudioSpecificConfig(audioConfig);
    aot = parsed.audioObjectType;
    freqIdx = parsed.freqIndex;
    chanCfg = Math.min(7, Math.max(1, parsed.channelCount));
  }

  const profile = Math.max(0, Math.min(3, aot - 1));
  let totalBytes = 0;
  for (const f of frames) {
    if (f.byteLength > 0) totalBytes += 7 + f.byteLength;
  }

  const out = new Uint8Array(totalBytes);
  let offset = 0;

  for (const f of frames) {
    if (f.byteLength === 0) continue;
    const frameLen = 7 + f.byteLength;

    out[offset] = 0xff;
    out[offset + 1] = 0xf1; // MPEG-4 ADTS, no CRC
    out[offset + 2] = ((profile & 0x03) << 6) | ((freqIdx & 0x0f) << 2) | ((chanCfg >> 2) & 0x01);
    out[offset + 3] = ((chanCfg & 0x03) << 6) | ((frameLen >> 11) & 0x03);
    out[offset + 4] = (frameLen >> 3) & 0xff;
    out[offset + 5] = ((frameLen & 0x07) << 5) | 0x1f;
    out[offset + 6] = 0xfc;

    out.set(f, offset + 7);
    offset += frameLen;
  }

  return out;
}

function parseStsdAudio(
  buf: Uint8Array,
  stsd: Mp4Box
): {
  codec: string;
  sampleRate: number;
  channelCount: number;
  audioConfig: Uint8Array;
} {
  // stsd: version/flags (4) + entry_count (4) + sample entry
  const base = stsd.offset + stsd.headerSize;
  const end = stsd.offset + stsd.size;
  if (base + 8 > end) {
    return { codec: "mp4a.40.2", sampleRate: 44100, channelCount: 2, audioConfig: new Uint8Array(0) };
  }

  const entries = scanMp4Boxes(buf, base + 8, end, 0);
  const entry = entries[0];
  if (!entry) {
    return { codec: "mp4a.40.2", sampleRate: 44100, channelCount: 2, audioConfig: new Uint8Array(0) };
  }

  const eStart = entry.offset + entry.headerSize;
  const eEnd = entry.offset + entry.size;
  // AudioSampleEntry: reserved(6) + dataRefIndex(2) + reserved(8) + channelCount(2) + sampleSize(2) + preDefined(2) + reserved(2) + sampleRate(4 fixed 16.16)
  const channelCount = eStart + 18 <= eEnd ? readU16(buf, eStart + 16) : 2;
  const sampleRateFixed = eStart + 28 <= eEnd ? readU32(buf, eStart + 24) : 44100 << 16;
  let sampleRate = (sampleRateFixed >>> 16) || 44100;

  let codec = entry.type.toLowerCase();
  let audioConfig: Uint8Array = new Uint8Array(0);

  // Quét các sub-box bên trong AudioSampleEntry (sau 28 byte)
  const subBoxes = eStart + 28 < eEnd ? scanMp4Boxes(buf, eStart + 28, eEnd, 0) : [];
  const esdsBox = subBoxes.find((b) => b.type === "esds");
  const dopsBox = subBoxes.find((b) => b.type === "dOps");

  if (entry.type === "mp4a" && esdsBox) {
    const parsed = parseEsdsBox(buf, esdsBox.offset + esdsBox.headerSize, esdsBox.offset + esdsBox.size);
    audioConfig = parsed.audioConfig;
    if (parsed.oti === 0x6b || parsed.oti === 0x69) {
      codec = "mp3";
    } else if (parsed.oti === 0x40 || parsed.oti === 0x67 || parsed.oti === 0x68) {
      const ascInfo = decodeAudioSpecificConfig(audioConfig);
      if (audioConfig.length >= 2) {
        sampleRate = ascInfo.sampleRate;
      }
      codec = `mp4a.40.${ascInfo.audioObjectType}`;
    } else {
      codec = "mp4a.40.2";
    }
  } else if (entry.type === "mp4a") {
    codec = "mp4a.40.2";
  } else if (entry.type === "Opus" && dopsBox) {
    codec = "opus";
    sampleRate = 48000;
    audioConfig = buf.slice(dopsBox.offset + dopsBox.headerSize, dopsBox.offset + dopsBox.size);
  } else if (entry.type === ".mp3" || entry.type === "mp3 ") {
    codec = "mp3";
  } else if (entry.type === "fLaC") {
    codec = "flac";
  }

  return { codec, sampleRate, channelCount: channelCount || 2, audioConfig };
}

/**
 * Phân tích box `moov` (nằm gọn trong `moovBytes` với offset nội bộ = 0) để lấy thông tin track âm thanh.
 */
export function parseMoovAudioTrack(moovBytes: Uint8Array): Mp4AudioTrackInfo | null {
  const top = scanMp4Boxes(moovBytes, 0, moovBytes.length, 0);
  const moov = top.find((b) => b.type === "moov");
  if (!moov) return null;

  const hasMvex = Boolean(findChildBox(moovBytes, moov, "mvex"));
  const traks = findChildBoxes(moovBytes, moov, "trak");

  for (const trak of traks) {
    const mdia = findChildBox(moovBytes, trak, "mdia");
    if (!mdia) continue;

    const hdlr = findChildBox(moovBytes, mdia, "hdlr");
    if (!hdlr) continue;
    const hStart = hdlr.offset + hdlr.headerSize;
    if (hStart + 12 > moovBytes.length) continue;
    const handlerType = readType(moovBytes, hStart + 8);
    if (handlerType !== "soun") continue;

    const mdhd = findChildBox(moovBytes, mdia, "mdhd");
    let timescale = 44100;
    let durationSec = 0;
    if (mdhd) {
      const mStart = mdhd.offset + mdhd.headerSize;
      const version = moovBytes[mStart];
      if (version === 1 && mStart + 32 <= moovBytes.length) {
        timescale = readU32(moovBytes, mStart + 20) || 44100;
        const dur = readU64(moovBytes, mStart + 24);
        durationSec = dur / timescale;
      } else if (mStart + 20 <= moovBytes.length) {
        timescale = readU32(moovBytes, mStart + 12) || 44100;
        const dur = readU32(moovBytes, mStart + 16);
        durationSec = dur / timescale;
      }
    }

    const minf = findChildBox(moovBytes, mdia, "minf");
    const stbl = minf ? findChildBox(moovBytes, minf, "stbl") : null;
    if (!stbl) continue;

    const stsd = findChildBox(moovBytes, stbl, "stsd");
    const stts = findChildBox(moovBytes, stbl, "stts");
    const stsc = findChildBox(moovBytes, stbl, "stsc");
    const stsz = findChildBox(moovBytes, stbl, "stsz");
    const stco = findChildBox(moovBytes, stbl, "stco");
    const co64 = findChildBox(moovBytes, stbl, "co64");

    const audioDesc = stsd
      ? parseStsdAudio(moovBytes, stsd)
      : { codec: "mp4a.40.2", sampleRate: 44100, channelCount: 2, audioConfig: new Uint8Array(0) };

    if (!stsz) {
      if (hasMvex) {
        return {
          fragmented: true,
          timescale,
          durationSec,
          ...audioDesc,
        };
      }
      continue;
    }

    // 1. Đọc kích thước từng sample từ stsz
    const stszBase = stsz.offset + stsz.headerSize;
    const uniformSize = readU32(moovBytes, stszBase + 4);
    const sampleCount = readU32(moovBytes, stszBase + 8);

    if (sampleCount === 0) {
      if (hasMvex) {
        return {
          fragmented: true,
          timescale,
          durationSec,
          ...audioDesc,
        };
      }
      continue;
    }

    const sampleSizes = new Uint32Array(sampleCount);
    if (uniformSize > 0) {
      sampleSizes.fill(uniformSize);
    } else {
      for (let i = 0; i < sampleCount; i++) {
        sampleSizes[i] = readU32(moovBytes, stszBase + 12 + i * 4);
      }
    }

    // 2. Đọc thời lượng từng sample từ stts
    const sampleStartsSec = new Float64Array(sampleCount);
    const sampleDurationsSec = new Float32Array(sampleCount);
    if (stts) {
      const sttsBase = stts.offset + stts.headerSize;
      const entryCount = readU32(moovBytes, sttsBase + 4);
      let sIdx = 0;
      let cumTicks = 0;
      for (let e = 0; e < entryCount && sIdx < sampleCount; e++) {
        const cnt = readU32(moovBytes, sttsBase + 8 + e * 8);
        const delta = readU32(moovBytes, sttsBase + 12 + e * 8);
        const durSec = delta / timescale;
        for (let k = 0; k < cnt && sIdx < sampleCount; k++) {
          sampleStartsSec[sIdx] = cumTicks / timescale;
          sampleDurationsSec[sIdx] = durSec;
          cumTicks += delta;
          sIdx++;
        }
      }
      if (durationSec <= 0 && cumTicks > 0) {
        durationSec = cumTicks / timescale;
      }
    }

    // 3. Đọc bảng offset của từng chunk (`stco` hoặc `co64`)
    const chunkOffsets: number[] = [];
    if (stco) {
      const base = stco.offset + stco.headerSize;
      const count = readU32(moovBytes, base + 4);
      for (let i = 0; i < count; i++) {
        chunkOffsets.push(readU32(moovBytes, base + 8 + i * 4));
      }
    } else if (co64) {
      const base = co64.offset + co64.headerSize;
      const count = readU32(moovBytes, base + 4);
      for (let i = 0; i < count; i++) {
        chunkOffsets.push(readU64(moovBytes, base + 8 + i * 8));
      }
    }

    if (chunkOffsets.length === 0) continue;

    // 4. Suy ra byteOffset cho từng sample từ stsc + chunkOffsets + sampleSizes
    const sampleOffsets = new Float64Array(sampleCount);
    const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
    if (stsc) {
      const base = stsc.offset + stsc.headerSize;
      const count = readU32(moovBytes, base + 4);
      for (let i = 0; i < count; i++) {
        stscEntries.push({
          firstChunk: readU32(moovBytes, base + 8 + i * 12), // 1-based
          samplesPerChunk: readU32(moovBytes, base + 12 + i * 12),
        });
      }
    }

    let curSample = 0;
    let stscIdx = 0;
    for (let cIdx = 0; cIdx < chunkOffsets.length && curSample < sampleCount; cIdx++) {
      const chunkNum1 = cIdx + 1;
      while (stscIdx + 1 < stscEntries.length && chunkNum1 >= stscEntries[stscIdx + 1].firstChunk) {
        stscIdx++;
      }
      const spc = stscEntries[stscIdx]?.samplesPerChunk ?? 1;
      let offsetInChunk = chunkOffsets[cIdx];
      for (let j = 0; j < spc && curSample < sampleCount; j++) {
        sampleOffsets[curSample] = offsetInChunk;
        offsetInChunk += sampleSizes[curSample];
        curSample++;
      }
    }

    return {
      fragmented: false,
      timescale,
      durationSec,
      ...audioDesc,
      sampleStartsSec,
      sampleDurationsSec,
      sampleOffsets,
      sampleSizes,
    };
  }

  return null;
}

/** Phân tích box `sidx` (Segment Index) cho fragmented MP4 */
export function parseSidxBox(
  buf: Uint8Array,
  sidxBox: Mp4Box,
  sidxFileOffset: number
): Mp4FragmentLocation[] {
  const base = sidxBox.headerSize;
  if (base + 12 > sidxBox.size) return [];
  const version = buf[base];
  const timescale = readU32(buf, base + 8) || 1;
  let pos = base + 12;
  let earliestPts = 0;
  let firstOffset = 0;
  if (version === 0) {
    earliestPts = readU32(buf, pos);
    firstOffset = readU32(buf, pos + 4);
    pos += 8;
  } else {
    earliestPts = readU64(buf, pos);
    firstOffset = readU64(buf, pos + 8);
    pos += 16;
  }
  pos += 2; // reserved
  const refCount = readU16(buf, pos);
  pos += 2;

  const out: Mp4FragmentLocation[] = [];
  let curTimeTicks = earliestPts;
  let curByteOffset = sidxFileOffset + sidxBox.size + firstOffset;

  for (let i = 0; i < refCount && pos + 12 <= sidxBox.size; i++) {
    const refWord0 = readU32(buf, pos);
    const refSize = refWord0 & 0x7fffffff;
    const refType = (refWord0 >>> 31) & 1;
    const subDur = readU32(buf, pos + 4);
    pos += 12;

    if (refType === 0) {
      const startSec = curTimeTicks / timescale;
      const endSec = (curTimeTicks + subDur) / timescale;
      out.push({
        index: out.length,
        startSec,
        endSec,
        byteOffset: curByteOffset,
        byteSize: refSize,
      });
    }
    curTimeTicks += subDur;
    curByteOffset += refSize;
  }
  return out;
}

/** Tìm kiếm nhị phân các audio sample nằm trong khoảng thời gian `[startSec, endSec)` */
export function getAudioSamplesInRange(
  track: Mp4AudioTrackInfo,
  startSec: number,
  endSec: number
): Mp4AudioSampleLocation[] {
  const starts = track.sampleStartsSec;
  const durs = track.sampleDurationsSec;
  const offsets = track.sampleOffsets;
  const sizes = track.sampleSizes;
  if (!starts || !durs || !offsets || !sizes || starts.length === 0) return [];

  // Tìm sample đầu tiên có end > startSec
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] + durs[mid] <= startSec) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const out: Mp4AudioSampleLocation[] = [];
  for (let i = lo; i < starts.length; i++) {
    const sStart = starts[i];
    if (sStart >= endSec) break;
    const sEnd = sStart + durs[i];
    if (sEnd <= startSec) continue;
    if (sizes[i] > 0) {
      out.push({
        index: i,
        startSec: sStart,
        endSec: sEnd,
        byteOffset: offsets[i],
        byteSize: sizes[i],
      });
    }
  }
  return out;
}

/**
 * Gộp các sample gần nhau thành 1–3 HTTP Range requests lớn để hạn chế vòng lặp mạng CDN
 * mà vẫn không bao giờ tải thừa quá `maxSpanBytes`.
 */
export function coalesceSampleRanges(
  samples: ReadonlyArray<Mp4AudioSampleLocation>,
  maxGapBytes = 384 * 1024,
  maxSpanBytes = 4 * 1024 * 1024
): CoalescedByteRange[] {
  if (samples.length === 0) return [];
  const sorted = samples.slice().sort((a, b) => a.byteOffset - b.byteOffset);
  const ranges: CoalescedByteRange[] = [];

  let curStart = sorted[0].byteOffset;
  let curEnd = sorted[0].byteOffset + sorted[0].byteSize - 1;
  let curList: Mp4AudioSampleLocation[] = [sorted[0]];

  for (let i = 1; i < sorted.length; i++) {
    const s = sorted[i];
    const sStart = s.byteOffset;
    const sEnd = s.byteOffset + s.byteSize - 1;
    const gap = sStart - curEnd - 1;
    const nextSpan = Math.max(curEnd, sEnd) - curStart + 1;

    if (gap <= maxGapBytes && nextSpan <= maxSpanBytes) {
      curEnd = Math.max(curEnd, sEnd);
      curList.push(s);
    } else {
      ranges.push({ start: curStart, end: curEnd, samples: curList });
      curStart = sStart;
      curEnd = sEnd;
      curList = [s];
    }
  }
  ranges.push({ start: curStart, end: curEnd, samples: curList });
  return ranges;
}

/** Phân tích header `Content-Range: bytes start-end/total` */
export function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(header);
  if (!m) return null;
  const total = Number(m[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

/** Gửi HTTP `Range` request an toàn (`credentials: "omit"`), tự hủy ngay nếu server trả 200 thay vì 206 */
export async function fetchByteRange(
  url: string,
  start: number,
  end: number,
  signal?: AbortSignal
): Promise<
  | { ok: true; data: Uint8Array; totalSize: number | null }
  | { ok: false; reason: "no-range" | "http-error"; status: number }
> {
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });

  const timer = setTimeout(() => ctrl.abort(), 12_000);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Range: `bytes=${start}-${end}`,
      },
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: ctrl.signal,
    });

    if (res.status === 200) {
      // Server bỏ qua Range header và định đẩy toàn bộ file -> hủy kết nối ngay lập tức
      try {
        await res.body?.cancel();
      } catch {
        // Ignored
      }
      return { ok: false, reason: "no-range", status: 200 };
    }

    if (res.status !== 206) {
      return { ok: false, reason: "http-error", status: res.status };
    }

    const totalSize = parseContentRangeTotal(res.headers.get("Content-Range"));
    const buf = new Uint8Array(await res.arrayBuffer());
    return { ok: true, data: buf, totalSize };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

const HEAD_PROBE_BYTES = 262_144; // 256 KB đầu
const TAIL_FALLBACK_BYTES = 1_572_864; // 1.5 MB cuối khi moov ở cuối file

/**
 * Thăm dò URL video MP4 và dựng bảng chỉ mục audio theo thời gian mà chỉ tải header `moov` (< ~1 MB).
 */
export async function probeMp4AudioTrack(
  url: string,
  signal?: AbortSignal
): Promise<Mp4ProbeResult> {
  try {
    const head = await fetchByteRange(url, 0, HEAD_PROBE_BYTES - 1, signal);
    if (!head.ok) {
      return {
        ok: false,
        reason: head.reason,
        status: head.status,
      };
    }

    const totalSize = head.totalSize ?? head.data.byteLength;
    const boxes = scanMp4Boxes(head.data, 0, head.data.length, 0);
    const hasFtyp = boxes.some((b) => b.type === "ftyp");
    let moovBox = boxes.find((b) => b.type === "moov") ?? null;

    if (!hasFtyp && !moovBox) {
      return {
        ok: false,
        reason: "parse-error",
        detail: "Không phải luồng MP4 chuẩn",
      };
    }

    let moovBytes: Uint8Array | null = null;
    let initEndOffset = HEAD_PROBE_BYTES;

    if (moovBox) {
      initEndOffset = moovBox.offset + moovBox.size;
      if (initEndOffset <= head.data.byteLength) {
        moovBytes = head.data.subarray(moovBox.offset, initEndOffset);
      } else {
        // moov bắt đầu trong 256KB đầu nhưng tràn sang phần sau -> tải phần còn lại của moov (tối đa 8MB)
        if (moovBox.size > 8 * 1024 * 1024) {
          return { ok: false, reason: "parse-error", detail: "moov quá lớn" };
        }
        const rest = await fetchByteRange(url, head.data.byteLength, initEndOffset - 1, signal);
        if (!rest.ok) return { ok: false, reason: rest.reason, status: rest.status };
        const merged = new Uint8Array(moovBox.size);
        const firstPart = head.data.subarray(moovBox.offset);
        merged.set(firstPart, 0);
        merged.set(rest.data, firstPart.length);
        moovBytes = merged;
      }
    } else {
      // moov nằm ở cuối file (sau mdat)
      const mdat = boxes.find((b) => b.type === "mdat");
      let moovStartGuess = Math.max(0, totalSize - TAIL_FALLBACK_BYTES);
      let moovEndGuess = totalSize - 1;
      if (mdat && mdat.size > 0 && mdat.offset + mdat.size < totalSize) {
        moovStartGuess = mdat.offset + mdat.size;
        moovEndGuess = Math.min(totalSize - 1, moovStartGuess + 4 * 1024 * 1024 - 1);
      }

      const tail = await fetchByteRange(url, moovStartGuess, moovEndGuess, signal);
      if (!tail.ok) return { ok: false, reason: tail.reason, status: tail.status };
      const tailBoxes = scanMp4Boxes(tail.data, 0, tail.data.length, moovStartGuess);
      moovBox = tailBoxes.find((b) => b.type === "moov") ?? null;
      if (!moovBox) {
        return { ok: false, reason: "no-moov" };
      }
      const rel = moovBox.offset - moovStartGuess;
      if (rel + moovBox.size <= tail.data.byteLength) {
        moovBytes = tail.data.subarray(rel, rel + moovBox.size);
      } else {
        const fullMoov = await fetchByteRange(
          url,
          moovBox.offset,
          moovBox.offset + moovBox.size - 1,
          signal
        );
        if (!fullMoov.ok) return { ok: false, reason: fullMoov.reason, status: fullMoov.status };
        moovBytes = fullMoov.data;
      }
    }

    const track = parseMoovAudioTrack(moovBytes);
    if (!track) {
      return { ok: false, reason: "no-audio" };
    }

    // Nếu là fragmented MP4 -> tìm sidx ngay sau moov
    if (track.fragmented) {
      const sidxSearchStart = (moovBox?.offset ?? 0) + (moovBox?.size ?? 0);
      let sidxBuf = head.data;
      let sidxBase = 0;
      if (sidxSearchStart + 32 > head.data.byteLength) {
        const sidxFetch = await fetchByteRange(
          url,
          sidxSearchStart,
          Math.min(totalSize - 1, sidxSearchStart + 65535),
          signal
        );
        if (sidxFetch.ok) {
          sidxBuf = sidxFetch.data;
          sidxBase = sidxSearchStart;
        }
      }
      const afterBoxes = scanMp4Boxes(
        sidxBuf,
        Math.max(0, sidxSearchStart - sidxBase),
        sidxBuf.length,
        sidxBase
      );
      const sidx = afterBoxes.find((b) => b.type === "sidx");
      if (!sidx) {
        return { ok: false, reason: "unsupported-fmp4" };
      }
      const relSidx = sidx.offset - sidxBase;
      let sidxSlice = sidxBuf.subarray(relSidx, Math.min(sidxBuf.length, relSidx + sidx.size));
      if (sidxSlice.length < sidx.size) {
        const fullSidx = await fetchByteRange(url, sidx.offset, sidx.offset + sidx.size - 1, signal);
        if (!fullSidx.ok) return { ok: false, reason: fullSidx.reason, status: fullSidx.status };
        sidxSlice = fullSidx.data;
      }
      track.fragments = parseSidxBox(sidxSlice, sidx, sidx.offset);
      track.initRange = { start: 0, end: Math.max(0, (moovBox?.offset ?? 0) + (moovBox?.size ?? 0) - 1) };
      if (track.fragments.length === 0) {
        return { ok: false, reason: "unsupported-fmp4" };
      }
      const lastFrag = track.fragments[track.fragments.length - 1];
      if (track.durationSec <= 0) track.durationSec = lastFrag.endSec;
    }

    return {
      ok: true,
      url,
      totalSize,
      track,
    };
  } catch (err: unknown) {
    if ((err as Error)?.name === "AbortError") {
      return { ok: false, reason: "http-error", detail: "Aborted" };
    }
    return {
      ok: false,
      reason: "parse-error",
      detail: (err as Error)?.message || String(err),
    };
  }
}

/** Đọc đúng dữ liệu byte của các audio samples trong khoảng thời gian `[startSec, endSec)` */
export async function fetchMp4AudioSamplesForWindow(
  url: string,
  track: Mp4AudioTrackInfo,
  startSec: number,
  endSec: number,
  signal?: AbortSignal
): Promise<{
  samples: Array<{ data: Uint8Array; startSec: number; endSec: number }>;
}> {
  const locs = getAudioSamplesInRange(track, startSec, endSec);
  if (locs.length === 0) return { samples: [] };

  const ranges = coalesceSampleRanges(locs);
  const out: Array<{ data: Uint8Array; startSec: number; endSec: number }> = [];

  for (const r of ranges) {
    if (signal?.aborted) break;
    const res = await fetchByteRange(url, r.start, r.end, signal);
    if (!res.ok) {
      throw new Error(`Range HTTP ${res.status}`);
    }
    for (const s of r.samples) {
      const rel = s.byteOffset - r.start;
      if (rel >= 0 && rel + s.byteSize <= res.data.byteLength) {
        out.push({
          data: res.data.subarray(rel, rel + s.byteSize),
          startSec: s.startSec,
          endSec: s.endSec,
        });
      }
    }
  }

  return { samples: out };
}
