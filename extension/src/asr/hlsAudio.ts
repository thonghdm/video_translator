/**
 * SubTrans Extension — Bộ phân tích HLS (.m3u8) & tách luồng Audio từ MPEG-TS (.ts)
 *
 * - Hỗ trợ phân tích Master Playlist (tự chọn audio-only track hoặc biến thể băng thông thấp nhất để tải siêu nhanh).
 * - Hỗ trợ phân tích Media Playlist (`#EXTINF`, `#EXT-X-MAP`, phát hiện mã hóa `#EXT-X-KEY` để tự thoái lui).
 * - Bộ tách MPEG-TS 188-byte thuần TypeScript trích xuất luồng ADTS AAC hoặc MP3 đưa thẳng vào `decodeAudioData()`.
 */

export interface HlsSegmentItem {
  index: number;
  uri: string;
  initUri?: string;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export type ParsedM3u8 =
  | {
      kind: "master";
      audioOnlyUri?: string;
      variants: Array<{ uri: string; bandwidth: number }>;
    }
  | {
      kind: "media";
      encrypted: boolean;
      ended: boolean;
      segments: HlsSegmentItem[];
      totalDurationSec: number;
    };

function resolvePlaylistUri(raw: string, baseUrl: string): string {
  try {
    return new URL(raw.trim(), baseUrl).href;
  } catch {
    return raw.trim();
  }
}

function parseAttrMap(line: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|([^,\s]*))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    attrs[m[1].toUpperCase()] = m[3] ?? m[4] ?? "";
  }
  return attrs;
}

export function parseM3u8(text: string, baseUrl: string): ParsedM3u8 {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const isMaster = lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"));

  if (isMaster) {
    let audioOnlyUri: string | undefined;
    const variants: Array<{ uri: string; bandwidth: number }> = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith("#EXT-X-MEDIA:")) {
        const attrs = parseAttrMap(line);
        if (attrs.TYPE === "AUDIO" && attrs.URI && (!audioOnlyUri || attrs.DEFAULT === "YES")) {
          audioOnlyUri = resolvePlaylistUri(attrs.URI, baseUrl);
        }
      } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
        const attrs = parseAttrMap(line);
        const bw = Number(attrs.BANDWIDTH || attrs["AVERAGE-BANDWIDTH"] || "0") || 0;
        // Dòng không phải comment kế tiếp là URI
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j];
          if (!next) continue;
          if (next.startsWith("#")) break;
          variants.push({ uri: resolvePlaylistUri(next, baseUrl), bandwidth: bw });
          i = j;
          break;
        }
      }
    }

    // Ưu tiên luồng băng thông vừa phải (thấp nhất >= 64kbps) để tải audio cực nhanh
    variants.sort((a, b) => a.bandwidth - b.bandwidth);
    return { kind: "master", audioOnlyUri, variants };
  }

  let encrypted = false;
  let ended = false;
  let initUri: string | undefined;
  let pendingDuration: number | null = null;
  let curTimeSec = 0;
  const segments: HlsSegmentItem[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;

    if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttrMap(line);
      if (attrs.METHOD && attrs.METHOD.toUpperCase() !== "NONE") {
        encrypted = true;
      }
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttrMap(line);
      if (attrs.URI) {
        initUri = resolvePlaylistUri(attrs.URI, baseUrl);
      }
    } else if (line.startsWith("#EXT-X-ENDLIST")) {
      ended = true;
    } else if (line.startsWith("#EXTINF:")) {
      const val = line.slice("#EXTINF:".length).split(",")[0];
      const d = Number(val);
      pendingDuration = Number.isFinite(d) && d > 0 ? d : 4.0;
    } else if (!line.startsWith("#") && pendingDuration !== null) {
      const uri = resolvePlaylistUri(line, baseUrl);
      const startSec = curTimeSec;
      const endSec = curTimeSec + pendingDuration;
      segments.push({
        index: segments.length,
        uri,
        initUri,
        startSec,
        endSec,
        durationSec: pendingDuration,
      });
      curTimeSec = endSec;
      pendingDuration = null;
    }
  }

  return {
    kind: "media",
    encrypted,
    ended,
    segments,
    totalDurationSec: curTimeSec,
  };
}

/**
 * Tách phần dữ liệu âm thanh thuần (ADTS AAC / MPEG Audio) từ một segment MPEG-TS (.ts, 188 byte/packet).
 * Trả về mảng byte âm thanh liên tiếp sẵn sàng đưa vào `AudioContext.decodeAudioData()`.
 */
export function extractAudioFromMpegTs(tsBytes: Uint8Array): Uint8Array {
  const PACKET_SIZE = 188;
  // Tự dò byte đồng bộ 0x47 (một số segment có thể có byte dư ở đầu)
  let startOffset = 0;
  while (
    startOffset + PACKET_SIZE * 2 < tsBytes.length &&
    (tsBytes[startOffset] !== 0x47 || tsBytes[startOffset + PACKET_SIZE] !== 0x47)
  ) {
    startOffset++;
    if (startOffset > 256) {
      startOffset = 0;
      break;
    }
  }

  const audioPids = new Set<number>();
  let pmtPid = -1;
  const audioChunksByPid = new Map<number, Uint8Array[]>();
  const pesStartedPids = new Set<number>();

  const pushPidBytes = (pid: number, slice: Uint8Array, pusi: boolean) => {
    if (slice.length === 0) return;

    let payload = slice;
    if (pusi) {
      // Kiểm tra PES start code 0x00 0x00 0x01
      if (payload.length < 9 || payload[0] !== 0x00 || payload[1] !== 0x00 || payload[2] !== 0x01) {
        return;
      }
      const streamId = payload[3];
      // Chỉ lấy Audio PES stream (0xC0 .. 0xDF) hoặc khớp audioPids từ PMT
      if (!audioPids.has(pid) && (streamId < 0xc0 || streamId > 0xdf)) {
        return;
      }
      audioPids.add(pid);
      const pesHeaderDataLen = payload[8];
      const headerTotal = 9 + pesHeaderDataLen;
      if (headerTotal >= payload.length) return;
      payload = payload.subarray(headerTotal);
      pesStartedPids.add(pid);
    } else {
      if (!audioPids.has(pid) || !pesStartedPids.has(pid)) return;
    }

    let list = audioChunksByPid.get(pid);
    if (!list) {
      list = [];
      audioChunksByPid.set(pid, list);
    }
    list.push(payload);
  };

  for (let pos = startOffset; pos + PACKET_SIZE <= tsBytes.length; pos += PACKET_SIZE) {
    if (tsBytes[pos] !== 0x47) continue;

    const pusi = (tsBytes[pos + 1] & 0x40) !== 0;
    const pid = ((tsBytes[pos + 1] & 0x1f) << 8) | tsBytes[pos + 2];
    const afc = (tsBytes[pos + 3] >> 4) & 0x03;

    if (afc === 0 || afc === 2) continue; // không có payload

    let payloadPos = pos + 4;
    if (afc === 3) {
      const adaptationLen = tsBytes[pos + 4];
      payloadPos = pos + 5 + adaptationLen;
    }
    if (payloadPos >= pos + PACKET_SIZE) continue;

    const payload = tsBytes.subarray(payloadPos, pos + PACKET_SIZE);

    // PAT (PID 0): tìm PID của PMT
    if (pid === 0 && pusi && payload.length > 13) {
      const pointer = payload[0];
      const tbl = 1 + pointer;
      if (tbl + 12 <= payload.length && payload[tbl] === 0x00) {
        const secLen = ((payload[tbl + 1] & 0x0f) << 8) | payload[tbl + 2];
        const secEnd = Math.min(payload.length, tbl + 3 + secLen - 4);
        for (let p = tbl + 8; p + 4 <= secEnd; p += 4) {
          const progNum = (payload[p] << 8) | payload[p + 1];
          const progPid = ((payload[p + 2] & 0x1f) << 8) | payload[p + 3];
          if (progNum !== 0) {
            pmtPid = progPid;
            break;
          }
        }
      }
      continue;
    }

    // PMT: tìm PID có stream_type là audio (0x0F ADTS AAC, 0x11 LATM AAC, 0x03/0x04 MP3)
    if (pid === pmtPid && pusi && payload.length > 16) {
      const pointer = payload[0];
      const tbl = 1 + pointer;
      if (tbl + 12 <= payload.length && payload[tbl] === 0x02) {
        const secLen = ((payload[tbl + 1] & 0x0f) << 8) | payload[tbl + 2];
        const secEnd = Math.min(payload.length, tbl + 3 + secLen - 4);
        const progInfoLen = ((payload[tbl + 10] & 0x0f) << 8) | payload[tbl + 11];
        let p = tbl + 12 + progInfoLen;
        while (p + 5 <= secEnd) {
          const streamType = payload[p];
          const elemPid = ((payload[p + 1] & 0x1f) << 8) | payload[p + 2];
          const esInfoLen = ((payload[p + 3] & 0x0f) << 8) | payload[p + 4];
          if (streamType === 0x0f || streamType === 0x11 || streamType === 0x03 || streamType === 0x04) {
            audioPids.add(elemPid);
          }
          p += 5 + esInfoLen;
        }
      }
      continue;
    }

    // Audio PES hoặc fallback phát hiện streamId 0xC0..0xDF nếu chưa thấy PMT
    if (audioPids.has(pid) || pusi) {
      pushPidBytes(pid, payload, pusi);
    }
  }

  // Chọn PID có nhiều dữ liệu âm thanh nhất
  let bestChunks: Uint8Array[] = [];
  let bestLen = 0;
  for (const list of audioChunksByPid.values()) {
    let sum = 0;
    for (const c of list) sum += c.byteLength;
    if (sum > bestLen) {
      bestLen = sum;
      bestChunks = list;
    }
  }

  if (bestLen === 0) return new Uint8Array(0);
  const out = new Uint8Array(bestLen);
  let off = 0;
  for (const c of bestChunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Thăm dò URL `.m3u8` và phân giải về danh sách segment Media Playlist cuối cùng.
 */
export async function probeHlsAudioPlaylist(
  url: string,
  signal?: AbortSignal
): Promise<
  | { ok: true; mediaUrl: string; segments: HlsSegmentItem[]; totalDurationSec: number; ended: boolean }
  | { ok: false; reason: string }
> {
  const fetchText = async (u: string) => {
    const res = await fetch(u, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  };

  try {
    let curUrl = url;
    let parsed = parseM3u8(await fetchText(curUrl), curUrl);
    if (parsed.kind === "master") {
      const target = parsed.audioOnlyUri || parsed.variants[0]?.uri;
      if (!target) return { ok: false, reason: "no-variant" };
      curUrl = target;
      parsed = parseM3u8(await fetchText(curUrl), curUrl);
    }

    if (parsed.kind !== "media") {
      return { ok: false, reason: "nested-master" };
    }
    if (parsed.encrypted) {
      return { ok: false, reason: "encrypted" };
    }
    if (parsed.segments.length === 0) {
      return { ok: false, reason: "empty-playlist" };
    }

    return {
      ok: true,
      mediaUrl: curUrl,
      segments: parsed.segments,
      totalDurationSec: parsed.totalDurationSec,
      ended: parsed.ended,
    };
  } catch (err: unknown) {
    return { ok: false, reason: (err as Error)?.message || "fetch-error" };
  }
}
