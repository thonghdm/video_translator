/**
 * SubTrans Extension — Adapter cho các trang khóa học trực tuyến (Udemy, Coursera, edX...)
 * Phù hợp với Mục 7 (Phase 9) của PLAN.md
 * - Hỗ trợ cả HTML5 <track> (Coursera, edX, VideoJS) lẫn Udemy React player mới
 *   (tải WebVTT từ vtt-*.udemycdn.com & API /api-2.0/ qua MAIN-world hook `udemy-hook.ts`).
 * - Mỗi adapter phải tự cô lập: lỗi ở đây không bao giờ được làm hỏng adapter html5 cơ sở.
 */

import type { Cue, TrackRef } from "../../shared/types";
import { parseSrtOrVtt } from "../../shared/subtitleFormat";
import { decodeHtmlEntities, normalizeLine } from "../../shared/text";
import type { SiteAdapter, SubtitleSource } from "./types";
import {
  buildHtml5TrackKey,
  Html5TrackSource,
  pickTrackIndex,
  type FetchTextFn,
  type TextTrackLike,
} from "./html5";

/** Các domain nền tảng học tập phổ biến */
const COURSE_DOMAINS = [
  "udemy.com",
  "coursera.org",
  "edx.org",
  "skillshare.com",
  "pluralsight.com",
  "linkedin.com", // LinkedIn Learning
];

export function isCourseHost(hostname: string): boolean {
  if (!hostname) return false;
  const h = hostname.toLowerCase();
  return COURSE_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

export function isUdemyHost(hostname: string): boolean {
  if (!hostname) return false;
  const h = hostname.toLowerCase();
  return h === "udemy.com" || h.endsWith(".udemy.com");
}

/** Selector tìm khung bọc player trên các nền tảng khóa học để overlay bám sát */
const PLAYER_CONTAINER_SELECTORS = [
  // Udemy React player mới (2025+)
  '[data-purpose="media-player-container"]',
  '[class*="_media-player_"]',
  // Udemy cũ (VideoJS)
  '[data-purpose="video-player"]',
  ".video-player--container",
  ".vjs-v6",
  ".video-js",
  // Coursera
  ".rc-VideoPlayer",
  ".video-player-container",
  '[data-testid="video-player"]',
  // edX
  ".video-wrapper",
  ".tc-wrapper",
];

/**
 * Container có "ôm" vừa video không: overlay ở chế độ container phủ inset:0, nên nếu container lớn hơn
 * nhiều (khung bọc cả sidebar/danh sách bài) thì phụ đề sẽ lệch khỏi khung hình. Cho phép rộng hơn tới 30%
 * và cao hơn tới 50% (thanh điều khiển nằm dưới video).
 */
export function containerFitsVideo(
  container: { getBoundingClientRect(): { width: number; height: number } },
  video: { getBoundingClientRect(): { width: number; height: number } }
): boolean {
  const c = container.getBoundingClientRect();
  const v = video.getBoundingClientRect();
  if (v.width < 2 || v.height < 2) return false;
  const rw = c.width / v.width;
  const rh = c.height / v.height;
  return rw >= 0.95 && rw <= 1.3 && rh >= 0.95 && rh <= 1.5;
}

function isPositioned(el: HTMLElement): boolean {
  try {
    const pos = window.getComputedStyle(el).position;
    return pos === "relative" || pos === "absolute" || pos === "fixed" || pos === "sticky";
  } catch {
    return false;
  }
}

/** Khung player để gắn overlay; null → dùng chế độ fixed (bám theo rect của video) — luôn đúng vị trí */
export function findCoursePlayerContainer(video: HTMLVideoElement): HTMLElement | null {
  for (const sel of PLAYER_CONTAINER_SELECTORS) {
    const el = video.closest<HTMLElement>(sel);
    if (el && isPositioned(el) && containerFitsVideo(el, video)) return el;
  }
  const parent = video.parentElement;
  if (parent && isPositioned(parent) && containerFitsVideo(parent, video)) return parent;
  return null;
}

// ---------------------------------------------------------------------------
// Udemy MAIN-world hook client & VTT source
// ---------------------------------------------------------------------------

export interface UdemyCaptionTrack {
  url: string;
  locale: string;
  label: string;
  source?: string;
}

export interface CapturedUdemyVtt {
  url: string;
  body: string;
  pageUrl: string;
  ts: number;
}

function pageKeyOf(href: string): string {
  try {
    const u = new URL(href);
    return `${u.origin}${u.pathname}`;
  } catch {
    return href;
  }
}

export function extractUdemyLectureId(href: string): string {
  const m = href.match(/\/lectures?\/(\d+)/i);
  return m ? m[1] : "";
}

function isEnglishTrack(t: UdemyCaptionTrack): boolean {
  const loc = (t.locale || "").toLowerCase();
  if (loc === "en" || loc.startsWith("en_") || loc.startsWith("en-")) return true;
  return /\benglish\b/i.test(t.label || "");
}

function isAutoTrack(t: UdemyCaptionTrack): boolean {
  const lbl = (t.label || "").toLowerCase();
  const src = (t.source || "").toLowerCase();
  return lbl.includes("[auto]") || lbl.includes("auto-generated") || src === "auto";
}

/** Nhận diện file WebVTT chứa thumbnail sprite (vd. thumb-sprites.jpg#xywh=160,630,160,90) để loại bỏ */
export function isThumbnailSpriteVtt(body: string, url = ""): boolean {
  const lowUrl = url.toLowerCase();
  if (lowUrl.includes("thumb") || lowUrl.includes("sprite") || lowUrl.includes("storyboard")) {
    return true;
  }
  const head = body.slice(0, 4096);
  return /#xywh=\d+,\d+,\d+,\d+/i.test(head);
}

/** Chọn track phụ đề Udemy ưu tiên: tiếng Anh thủ công → tiếng Anh tự động → track đầu tiên */
export function pickUdemyCaptionTrack(tracks: UdemyCaptionTrack[]): UdemyCaptionTrack | null {
  const valid = tracks.filter(
    (t) =>
      Boolean(t && typeof t.url === "string" && /^https?:\/\//i.test(t.url)) &&
      !isThumbnailSpriteVtt("", t.url)
  );
  if (valid.length === 0) return null;

  const enManual = valid.find((t) => isEnglishTrack(t) && !isAutoTrack(t));
  if (enManual) return enManual;

  const enAny = valid.find((t) => isEnglishTrack(t));
  if (enAny) return enAny;

  return valid[0];
}

export class UdemyHookClient {
  private readonly vttByPage = new Map<string, CapturedUdemyVtt>();
  private readonly tracksByPage = new Map<string, UdemyCaptionTrack[]>();
  private readonly tracksByLectureId = new Map<string, UdemyCaptionTrack[]>();
  private readonly listeners = new Set<() => void>();
  private started = false;
  private onMessageRef: ((e: MessageEvent) => void) | null = null;

  public start(): void {
    if (this.started || typeof window === "undefined") return;
    this.started = true;
    this.onMessageRef = (event: MessageEvent) => {
      if (event.source !== window && event.source !== null) return;
      const msg = event.data;
      if (!msg || msg.source !== "subtrans-udemy") return;

      const pageUrl = typeof msg.pageUrl === "string" ? msg.pageUrl : location.href;
      const key = pageKeyOf(pageUrl);

      if (msg.kind === "vtt" && typeof msg.body === "string" && typeof msg.url === "string") {
        if (isThumbnailSpriteVtt(msg.body, msg.url)) return;
        this.vttByPage.set(key, {
          url: msg.url,
          body: msg.body,
          pageUrl,
          ts: typeof msg.ts === "number" ? msg.ts : Date.now(),
        });
        this.notify();
      } else if (msg.kind === "tracks" && Array.isArray(msg.tracks)) {
        const clean: UdemyCaptionTrack[] = msg.tracks
          .filter(
            (t: unknown): t is UdemyCaptionTrack =>
              Boolean(t && typeof t === "object" && typeof (t as UdemyCaptionTrack).url === "string")
          )
          .map((t: UdemyCaptionTrack) => ({
            url: t.url,
            locale: String(t.locale || ""),
            label: String(t.label || ""),
            source: typeof t.source === "string" ? t.source : "",
          }));
        if (clean.length > 0) {
          const lectureId =
            typeof msg.lectureId === "string" && msg.lectureId
              ? msg.lectureId
              : extractUdemyLectureId(pageUrl);
          if (lectureId) {
            this.tracksByLectureId.set(lectureId, clean);
          }
          // Chỉ ghi theo pageKey khi không xung đột lectureId (tránh prefetch bài mới đè bài cũ)
          const pageLectureId = extractUdemyLectureId(pageUrl);
          if (!lectureId || !pageLectureId || lectureId === pageLectureId) {
            this.tracksByPage.set(key, clean);
          }
          this.notify();
        }
      }
    };
    window.addEventListener("message", this.onMessageRef);
    try {
      window.postMessage({ source: "subtrans-cs", kind: "udemy.replay" }, location.origin);
    } catch {
      /* bỏ qua */
    }
  }

  public dispose(): void {
    if (this.onMessageRef && typeof window !== "undefined") {
      window.removeEventListener("message", this.onMessageRef);
    }
    this.onMessageRef = null;
    this.started = false;
    this.listeners.clear();
  }

  public onUpdate(cb: () => void): () => void {
    this.start();
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  public getVttForPage(href: string): CapturedUdemyVtt | null {
    return this.vttByPage.get(pageKeyOf(href)) ?? null;
  }

  public getTracksForPage(href: string): UdemyCaptionTrack[] {
    const lectureId = extractUdemyLectureId(href);
    if (lectureId) {
      const byId = this.tracksByLectureId.get(lectureId);
      if (byId && byId.length > 0) return byId;
    }
    return this.tracksByPage.get(pageKeyOf(href)) ?? [];
  }

  private notify(): void {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        /* bỏ qua */
      }
    }
  }
}

let sharedUdemyHookClient: UdemyHookClient | null = null;

export function getSharedUdemyHookClient(): UdemyHookClient {
  if (!sharedUdemyHookClient) {
    sharedUdemyHookClient = new UdemyHookClient();
    sharedUdemyHookClient.start();
  }
  return sharedUdemyHookClient;
}

export interface UdemyVttSourceOptions {
  url: string;
  body?: string;
  lang?: string;
  label?: string;
  fetchText?: FetchTextFn;
}

export class UdemyVttSource implements SubtitleSource {
  public readonly track: TrackRef;

  constructor(
    video: HTMLVideoElement,
    private readonly opts: UdemyVttSourceOptions
  ) {
    const lang = opts.lang || "en";
    const trackId = opts.label || lang || "udemy-vtt";
    const lectureId = extractUdemyLectureId(location.href);
    // Dùng trackKey ổn định theo lectureId để cache IndexedDB luôn trúng dù video.duration chưa nạp (NaN)
    const trackKey = lectureId
      ? `udemy:${lectureId}:${trackId}`
      : buildHtml5TrackKey(location, trackId, video.duration);
    this.track = {
      trackKey,
      platform: "web",
      videoId: `${location.origin}${location.pathname}`,
      title: document.title || location.hostname,
      lang,
      kind: "html5",
    };
  }

  public async load(): Promise<Cue[]> {
    let raw = this.opts.body || "";
    if (!raw && this.opts.url && this.opts.fetchText) {
      raw = await this.opts.fetchText(this.opts.url);
    }
    if (!raw || isThumbnailSpriteVtt(raw, this.opts.url)) return [];
    return parseSrtOrVtt(raw)
      .map((c) => ({
        start: c.start,
        end: c.end,
        text: normalizeLine(decodeHtmlEntities(c.text)),
      }))
      .filter((c) => Boolean(c.text));
  }

  public dispose(): void {
    /* không có tài nguyên cần dọn */
  }
}

const UDEMY_HIDE_CC_STYLE_ID = "subtrans-hide-udemy-cc";

/** Ẩn/hiện lớp phụ đề gốc của Udemy React player khi SubTrans đang hiển thị phụ đề */
export function setUdemyNativeCaptionsHidden(hide: boolean, doc: Document = document): void {
  const existing = doc.getElementById(UDEMY_HIDE_CC_STYLE_ID);
  if (!hide) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const style = doc.createElement("style");
  style.id = UDEMY_HIDE_CC_STYLE_ID;
  style.textContent =
    '[class*="_caption-container_"], [data-purpose="captions-cue-text"], .shaka-text-container, [class*="captions-display--captions-container"] { display: none !important; }';
  (doc.head ?? doc.documentElement)?.appendChild(style);
}

/** Theo dõi điều hướng SPA (chuyển bài giảng trên Udemy/Coursera) theo sự thay đổi pathname */
export function watchCourseNavigation(onNavigate: (href: string) => void): () => void {
  let lastKey = pageKeyOf(location.href);
  const check = () => {
    const nextKey = pageKeyOf(location.href);
    if (nextKey !== lastKey) {
      lastKey = nextKey;
      onNavigate(location.href);
    }
  };
  window.addEventListener("popstate", check);
  const timer = setInterval(check, 1000);
  return () => {
    window.removeEventListener("popstate", check);
    clearInterval(timer);
  };
}

export function createCourseAdapter(
  fetchText?: FetchTextFn,
  udemyClient?: UdemyHookClient
): SiteAdapter {
  return {
    name: "course",
    matches: (loc: Location) => isCourseHost(loc.hostname),

    getOverlayContainer: (video: HTMLVideoElement) => {
      try {
        return findCoursePlayerContainer(video);
      } catch (err) {
        if (import.meta.env?.DEV) console.warn("[SubTrans][course] getOverlayContainer lỗi:", err);
        return null;
      }
    },

    listSources: async (video: HTMLVideoElement): Promise<SubtitleSource[]> => {
      try {
        const onUdemy = typeof location !== "undefined" && isUdemyHost(location.hostname);

        // 1. Trên Udemy (Shaka Player / React player): ưu tiên VTT/tracks bắt được từ MAIN-world hook
        //    vì Shaka có thể tạo TextTrack rỗng (0 cue) trên <video> khiến Html5TrackSource bị kẹt 0/0 câu.
        if (onUdemy) {
          const client = udemyClient ?? getSharedUdemyHookClient();
          const href = location.href;

          const capturedVtt = client.getVttForPage(href);
          if (capturedVtt && capturedVtt.body) {
            return [
              new UdemyVttSource(video, {
                url: capturedVtt.url,
                body: capturedVtt.body,
                lang: "en",
                label: "udemy-vtt",
                fetchText,
              }),
            ];
          }

          const apiTracks = client.getTracksForPage(href);
          const picked = pickUdemyCaptionTrack(apiTracks);
          if (picked && fetchText) {
            return [
              new UdemyVttSource(video, {
                url: picked.url,
                lang: picked.locale || "en",
                label: picked.label || picked.locale || "udemy-vtt",
                fetchText,
              }),
            ];
          }
        }

        // 2. HTML5 textTracks chuẩn (Coursera, edX, VideoJS, hoặc Udemy có sẵn cue/<track src>)
        const tracks = video.textTracks;
        if (tracks && tracks.length > 0) {
          const idx = pickTrackIndex(tracks as unknown as ArrayLike<TextTrackLike>);
          if (idx >= 0) {
            const t = tracks[idx];
            if (onUdemy) {
              const hasCues = (t.cues?.length ?? 0) > 0;
              const trackEls = video.querySelectorAll?.("track");
              let hasTrackSrc = false;
              if (trackEls) {
                for (let i = 0; i < trackEls.length; i++) {
                  if (trackEls[i].track === t && trackEls[i].src) {
                    hasTrackSrc = true;
                    break;
                  }
                }
              }
              // Trên Udemy: bỏ qua TextTrack rỗng (do Shaka tạo sẵn) để chờ VTT thật từ hook
              if (!hasCues && !hasTrackSrc) {
                return [];
              }
            }
            return [new Html5TrackSource(video, t, idx, { fetchText })];
          }
        }

        return [];
      } catch (err) {
        // Tự cô lập lỗi: không để lỗi trong adapter khóa học làm sập luồng chính
        if (import.meta.env?.DEV) console.warn("[SubTrans][course] listSources lỗi:", err);
        return [];
      }
    },
  };
}
