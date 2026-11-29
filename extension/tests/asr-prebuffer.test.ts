import { describe, it, expect, vi } from "vitest";
import {
  buildAdtsStreamFromAacFrames,
  coalesceSampleRanges,
  decodeAudioSpecificConfig,
  getAudioSamplesInRange,
  parseMoovAudioTrack,
  probeMp4AudioTrack,
  scanMp4Boxes,
} from "../src/asr/mp4Audio";
import { extractAudioFromMpegTs, parseM3u8 } from "../src/asr/hlsAudio";

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  let len = 8;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(len);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, len, false);
  out.set([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)], 4);
  let off = 8;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, payload: Uint8Array): Uint8Array {
  const vf = new Uint8Array(4 + payload.byteLength);
  vf[0] = version;
  vf[1] = (flags >> 16) & 0xff;
  vf[2] = (flags >> 8) & 0xff;
  vf[3] = flags & 0xff;
  vf.set(payload, 4);
  return box(type, vf);
}

function u32be(...vals: number[]): Uint8Array {
  const out = new Uint8Array(vals.length * 4);
  const dv = new DataView(out.buffer);
  vals.forEach((v, i) => dv.setUint32(i * 4, v, false));
  return out;
}

function buildSyntheticMp4(moovAtEnd = false): {
  bytes: Uint8Array;
  sample0Data: Uint8Array;
  sample1Data: Uint8Array;
} {
  const ftyp = box("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]));
  const sample0Data = new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]);
  const sample1Data = new Uint8Array([0x21, 0x10, 0x05, 0x70, 0x8d, 0x1d, 0x01, 0x02]);
  const mdatPayload = new Uint8Array(sample0Data.length + 100 + sample1Data.length);
  mdatPayload.set(sample0Data, 0);
  // giả lập 100 byte frame hình xen giữa 2 audio samples
  mdatPayload.set(sample1Data, sample0Data.length + 100);
  const mdat = box("mdat", mdatPayload);

  // Build esds with ASC 0x12 0x10 (AAC-LC, 44100Hz, stereo)
  const asc = new Uint8Array([0x05, 0x02, 0x12, 0x10]);
  const decConfig = new Uint8Array([
    0x04,
    13 + asc.length,
    0x40, // AAC
    0x15,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    ...asc,
  ]);
  const esdsPayload = new Uint8Array([0x03, 3 + decConfig.length, 0x00, 0x01, 0x00, ...decConfig]);
  const esds = fullBox("esds", 0, 0, esdsPayload);

  const mp4aHeader = new Uint8Array(28);
  mp4aHeader[17] = 2; // 2 channels
  new DataView(mp4aHeader.buffer).setUint32(24, 44100 << 16, false);
  const mp4a = box("mp4a", mp4aHeader, esds);
  const stsd = fullBox("stsd", 0, 0, new Uint8Array([...u32be(1), ...mp4a]));
  const stts = fullBox("stts", 0, 0, u32be(1, 2, 44100)); // 2 samples, mỗi sample 1.0s
  const stsc = fullBox("stsc", 0, 0, u32be(1, 1, 1, 1)); // mỗi chunk 1 sample
  const stsz = fullBox("stsz", 0, 0, u32be(0, 2, sample0Data.length, sample1Data.length));

  const buildMoov = (sample0Offset: number, sample1Offset: number) => {
    const stco = fullBox("stco", 0, 0, u32be(2, sample0Offset, sample1Offset));
    const stbl = box("stbl", stsd, stts, stsc, stsz, stco);
    const minf = box("minf", stbl);
    const hdlr = fullBox(
      "hdlr",
      0,
      0,
      new Uint8Array([0, 0, 0, 0, 0x73, 0x6f, 0x75, 0x6e, 0, 0, 0, 0]) // "soun"
    );
    const mdhd = fullBox("mdhd", 0, 0, u32be(0, 0, 44100, 88200));
    const mdia = box("mdia", mdhd, hdlr, minf);
    const trak = box("trak", mdia);
    return box("moov", trak);
  };

  if (!moovAtEnd) {
    const dummyMoov = buildMoov(0, 0);
    const mdatStart = ftyp.length + dummyMoov.length;
    const s0Off = mdatStart + 8;
    const s1Off = s0Off + sample0Data.length + 100;
    const moov = buildMoov(s0Off, s1Off);
    const full = new Uint8Array(ftyp.length + moov.length + mdat.length);
    full.set(ftyp, 0);
    full.set(moov, ftyp.length);
    full.set(mdat, ftyp.length + moov.length);
    return { bytes: full, sample0Data, sample1Data };
  }

  const mdatStart = ftyp.length;
  const s0Off = mdatStart + 8;
  const s1Off = s0Off + sample0Data.length + 100;
  const moov = buildMoov(s0Off, s1Off);
  const full = new Uint8Array(ftyp.length + mdat.length + moov.length);
  full.set(ftyp, 0);
  full.set(mdat, ftyp.length);
  full.set(moov, ftyp.length + mdat.length);
  return { bytes: full, sample0Data, sample1Data };
}

describe("Pre-buffer MP4 & HLS Audio Extractors", () => {
  it("parseMoovAudioTrack + Range query + ADTS AAC wrapping cho MP4 chuẩn", () => {
    const { bytes, sample0Data } = buildSyntheticMp4(false);
    const boxes = scanMp4Boxes(bytes);
    const moovBox = boxes.find((b) => b.type === "moov")!;
    expect(moovBox).toBeDefined();

    const track = parseMoovAudioTrack(bytes.subarray(moovBox.offset, moovBox.offset + moovBox.size))!;
    expect(track).not.toBeNull();
    expect(track.codec).toBe("mp4a.40.2");
    expect(track.sampleRate).toBe(44100);
    expect(track.channelCount).toBe(2);
    expect(track.durationSec).toBeCloseTo(2.0, 3);

    const locs = getAudioSamplesInRange(track, 0.5, 1.8);
    expect(locs).toHaveLength(2);
    const ranges = coalesceSampleRanges(locs);
    expect(ranges).toHaveLength(1);

    const ascInfo = decodeAudioSpecificConfig(track.audioConfig);
    expect(ascInfo).toMatchObject({ audioObjectType: 2, sampleRate: 44100, channelCount: 2 });

    const adts = buildAdtsStreamFromAacFrames([sample0Data], track.audioConfig, 44100, 2);
    expect(adts.length).toBe(7 + sample0Data.length);
    expect(adts[0]).toBe(0xff);
    expect(adts[1]).toBe(0xf1);
  });

  it("probeMp4AudioTrack đọc được moov ở cuối file (sau mdat) và tự hủy nếu server từ chối Range (HTTP 200)", async () => {
    const { bytes } = buildSyntheticMp4(true);
    const origFetch = globalThis.fetch;

    try {
      globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
        const hdr = (init?.headers as Record<string, string>)?.Range || "";
        const m = /bytes=(\d+)-(\d+)/.exec(hdr)!;
        const start = Number(m[1]);
        const end = Math.min(bytes.length - 1, Number(m[2]));
        const slice = bytes.slice(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
          },
        });
      }) as unknown as typeof fetch;

      const probed = await probeMp4AudioTrack("https://cdn.example/video.mp4");
      expect(probed.ok).toBe(true);
      if (probed.ok) {
        expect(probed.track.durationSec).toBeCloseTo(2.0, 2);
      }

      // Server trả HTTP 200 (bỏ qua Range) -> hủy ngay và trả no-range
      const cancelSpy = vi.fn();
      globalThis.fetch = vi.fn(async () => ({
        status: 200,
        body: { cancel: cancelSpy },
        headers: new Headers(),
      })) as unknown as typeof fetch;

      const noRange = await probeMp4AudioTrack("https://cdn.example/no-range.mp4");
      expect(noRange).toEqual({ ok: false, reason: "no-range", status: 200 });
      expect(cancelSpy).toHaveBeenCalledOnce();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("HLS parseM3u8 (Master ưu tiên audio/thấp nhất, phát hiện encrypted) & MPEG-TS demuxer", () => {
    const master = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=2500000",
      "1080p/index.m3u8",
      "#EXT-X-STREAM-INF:BANDWIDTH=450000",
      "360p/index.m3u8",
    ].join("\n");
    const mParsed = parseM3u8(master, "https://cdn.example/v1/master.m3u8");
    expect(mParsed.kind).toBe("master");
    if (mParsed.kind === "master") {
      expect(mParsed.variants[0].uri).toBe("https://cdn.example/v1/360p/index.m3u8");
    }

    const encryptedMedia = ["#EXTM3U", "#EXT-X-KEY:METHOD=AES-128,URI=\"k.key\"", "#EXTINF:4.0,", "seg0.ts"].join("\n");
    const eParsed = parseM3u8(encryptedMedia, "https://cdn.example/v1/media.m3u8");
    expect(eParsed.kind).toBe("media");
    if (eParsed.kind === "media") expect(eParsed.encrypted).toBe(true);

    // Tạo 1 gói MPEG-TS 188-byte mang Audio PES stream 0xC0 chứa 4 byte ADTS giả
    const tsPacket = new Uint8Array(188);
    tsPacket[0] = 0x47;
    tsPacket[1] = 0x41; // PUSI = 1, PID = 0x0101
    tsPacket[2] = 0x01;
    tsPacket[3] = 0x10; // payload only
    // PES header (9 bytes + 0 header_data_length) + payload [0xFF, 0xF1, 0x50, 0x80]
    tsPacket.set([0x00, 0x00, 0x01, 0xc0, 0x00, 0x0a, 0x80, 0x00, 0x00, 0xff, 0xf1, 0x50, 0x80], 4);

    const es = extractAudioFromMpegTs(tsPacket);
    expect(es.slice(0, 4)).toEqual(new Uint8Array([0xff, 0xf1, 0x50, 0x80]));
  });
});
