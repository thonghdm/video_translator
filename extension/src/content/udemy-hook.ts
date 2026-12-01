/**
 * SubTrans Extension — Hook chạy trong MAIN world của udemy.com (document_start).
 * PHẢI build ra script tự chứa: không import runtime, không dùng chrome.* (xem scripts/verify-dist.mjs).
 *
 * Udemy dùng React player riêng (data-purpose="media-player-container"), KHÔNG gắn thẻ <track>
 * lên <video> mà tải trực tiếp file WebVTT từ vtt-*.udemycdn.com qua fetch/XHR, và nhận danh sách
 * caption URL qua API /api-2.0/ (trường `captions`).
 *
 * Giao thức window.postMessage (cùng origin, event.source === window):
 *   content → hook: { source: "subtrans-cs", kind: "udemy.replay" }
 *   hook → content: { source: "subtrans-udemy", kind: "vtt" | "tracks", ... }
 */

(function installSubtransUdemyHook() {
  const w = window as unknown as Record<string, unknown>;
  if (w.__subtransUdemyHook) return;
  w.__subtransUdemyHook = true;

  const MAX_VTT_BUFFER = 12;
  const MAX_TRACKS_BUFFER = 8;
  const MAX_BODY_CHARS = 4 * 1024 * 1024;

  type CapturedTrack = {
    url: string;
    locale: string;
    label: string;
    source: string;
  };

  const vttBuffer: Array<{ url: string; body: string; pageUrl: string; ts: number }> = [];
  const tracksBuffer: Array<{
    tracks: CapturedTrack[];
    pageUrl: string;
    lectureId: string;
    ts: number;
  }> = [];

  const extractLectureId = (url: string): string => {
    const m = url.match(/\/lectures?\/(\d+)/i);
    return m ? m[1] : "";
  };

  const post = (msg: Record<string, unknown>) => {
    try {
      window.postMessage({ source: "subtrans-udemy", ...msg }, location.origin);
    } catch {
      /* bỏ qua */
    }
  };

  const toUrlString = (input: unknown): string => {
    try {
      if (typeof input === "string") return input;
      if (input instanceof URL) return input.href;
      if (input && typeof input === "object" && "url" in input) {
        return String((input as Request).url);
      }
    } catch {
      /* bỏ qua */
    }
    return "";
  };

  const isThumbnailVttUrl = (url: string): boolean => {
    const low = url.toLowerCase();
    return (
      low.includes("thumb") ||
      low.includes("sprite") ||
      low.includes("storyboard")
    );
  };

  const isVttUrl = (url: string): boolean => {
    if (isThumbnailVttUrl(url)) return false;
    const low = url.toLowerCase();
    return (
      low.includes(".vtt") ||
      low.includes("vtt-c.udemycdn.com") ||
      low.includes("vtt-cf.udemycdn.com") ||
      /\/\/vtt[^/]*\.udemycdn\.com\//i.test(low)
    );
  };

  const isUdemyApiUrl = (url: string): boolean => {
    const low = url.toLowerCase();
    return low.includes("/api-2.0/");
  };

  const isBulkCurriculumUrl = (url: string): boolean => {
    const low = url.toLowerCase();
    return low.includes("curriculum-items");
  };

  const isThumbnailVttContent = (text: string): boolean => {
    const head = text.slice(0, 4096);
    return /#xywh=\d+,\d+,\d+,\d+/i.test(head);
  };

  const isVttContent = (text: string): boolean => {
    if (isThumbnailVttContent(text)) return false;
    const trimmed = text.trimStart();
    return trimmed.startsWith("WEBVTT") || (trimmed.includes("-->") && /\d{2}:\d{2}[.,]\d{3}/.test(trimmed));
  };

  const captureVtt = (url: string, body: string) => {
    if (!body || body.length > MAX_BODY_CHARS || isThumbnailVttUrl(url) || !isVttContent(body)) return;
    const entry = { url, body, pageUrl: location.href, ts: Date.now() };
    vttBuffer.push(entry);
    if (vttBuffer.length > MAX_VTT_BUFFER) vttBuffer.shift();
    post({ kind: "vtt", ...entry });
  };

  /** Trích mảng captions (url + locale_id + title/video_label) từ payload JSON của Udemy API */
  const extractTracksFromJson = (root: unknown): CapturedTrack[] => {
    const found: CapturedTrack[] = [];
    const seenUrls = new Set<string>();
    const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }];
    let visited = 0;
    const MAX_NODES = 2000;
    const MAX_DEPTH = 10;

    while (stack.length > 0 && visited < MAX_NODES) {
      const cur = stack.pop()!;
      visited++;
      const { node, depth } = cur;
      if (!node || typeof node !== "object" || depth > MAX_DEPTH) continue;

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          stack.push({ node: node[i], depth: depth + 1 });
        }
        continue;
      }

      const obj = node as Record<string, unknown>;
      const caps = obj.captions;
      if (Array.isArray(caps)) {
        for (let i = 0; i < caps.length; i++) {
          const item = caps[i];
          if (!item || typeof item !== "object") continue;
          const c = item as Record<string, unknown>;
          const url = typeof c.url === "string" ? c.url.trim() : "";
          if (!url || !/^https?:\/\//i.test(url) || seenUrls.has(url)) continue;
          seenUrls.add(url);
          const locale =
            typeof c.locale_id === "string"
              ? c.locale_id
              : typeof c.locale === "string"
                ? c.locale
                : typeof c.language === "string"
                  ? c.language
                  : "";
          const label =
            typeof c.video_label === "string"
              ? c.video_label
              : typeof c.title === "string"
                ? c.title
                : locale;
          const source = typeof c.source === "string" ? c.source : "";
          found.push({ url, locale, label, source });
        }
      }

      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === "captions") continue;
        const val = obj[k];
        if (val && typeof val === "object") {
          stack.push({ node: val, depth: depth + 1 });
        }
      }
    }

    return found;
  };

  const captureApiJson = (apiUrl: string, text: string) => {
    if (!text || text.length > MAX_BODY_CHARS || !text.includes('"captions"')) return;
    try {
      const parsed = JSON.parse(text);
      const urlLectureId = extractLectureId(apiUrl);
      const pageLectureId = extractLectureId(location.href);

      // Nếu là API danh sách nhiều bài giảng (curriculum-items), chỉ lấy đúng bài đang xem theo lectureId
      // để tránh trộn phụ đề bài 1 sang bài 15.
      let targetRoot: unknown = parsed;
      if (isBulkCurriculumUrl(apiUrl) && !urlLectureId) {
        if (!pageLectureId) return;
        const results =
          parsed && typeof parsed === "object" && Array.isArray((parsed as { results?: unknown[] }).results)
            ? (parsed as { results: unknown[] }).results
            : null;
        if (!results) return;
        const matched = results.find(
          (item) =>
            item &&
            typeof item === "object" &&
            String((item as { id?: unknown }).id ?? "") === pageLectureId
        );
        if (!matched) return;
        targetRoot = matched;
      }

      const tracks = extractTracksFromJson(targetRoot);
      if (tracks.length === 0) return;
      const entry = {
        tracks,
        pageUrl: location.href,
        lectureId: urlLectureId || pageLectureId,
        ts: Date.now(),
      };
      tracksBuffer.push(entry);
      if (tracksBuffer.length > MAX_TRACKS_BUFFER) tracksBuffer.shift();
      post({ kind: "tracks", ...entry });
    } catch {
      /* không phải JSON hợp lệ */
    }
  };

  try {
    // 1. Hook window.fetch (trong suốt, luôn trả Promise gốc)
    const origFetch = window.fetch;
    const patchedFetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
      const p = origFetch.apply(this as typeof window, args);
      try {
        const rawUrl = toUrlString(args[0]);
        const fullUrl = rawUrl ? new URL(rawUrl, location.href).href : "";
        const wantVtt = Boolean(fullUrl && isVttUrl(fullUrl));
        const wantApi = Boolean(fullUrl && isUdemyApiUrl(fullUrl));
        const skipThumb = Boolean(fullUrl && isThumbnailVttUrl(fullUrl));

        if (!skipThumb && fullUrl) {
          p.then((resp) => {
            try {
              if (!resp || !resp.ok) return;
              const ct = (resp.headers?.get?.("content-type") || "").toLowerCase();
              const asVtt = wantVtt || ct.includes("text/vtt");
              const asApi = wantApi && (ct.includes("json") || !ct);
              if (!asVtt && !asApi) return;
              resp
                .clone()
                .text()
                .then((body) => {
                  if (asVtt) captureVtt(fullUrl, body);
                  else if (asApi) captureApiJson(fullUrl, body);
                })
                .catch(() => {});
            } catch {
              /* bỏ qua */
            }
          }).catch(() => {});
        }
      } catch {
        /* bỏ qua */
      }
      return p;
    };
    try {
      Object.defineProperty(patchedFetch, "toString", {
        value: () => "function fetch() { [native code] }",
        configurable: true,
      });
    } catch {
      /* bỏ qua */
    }
    window.fetch = patchedFetch as typeof fetch;

    // 2. Hook XMLHttpRequest
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: unknown[]) {
      try {
        (this as unknown as { __stUdemyUrl?: string }).__stUdemyUrl = toUrlString(args[1]);
      } catch {
        /* bỏ qua */
      }
      return (origOpen as (...a: unknown[]) => void).apply(this, args);
    } as typeof XMLHttpRequest.prototype.open;

    const decodeXhrBody = (xhr: XMLHttpRequest): string => {
      const rt = xhr.responseType;
      if (rt === "" || rt === "text") return xhr.responseText || "";
      if (rt === "json" && xhr.response) return JSON.stringify(xhr.response);
      // Shaka Player (Udemy lecture player) tải WebVTT qua XHR với responseType = "arraybuffer"
      if (rt === "arraybuffer" && xhr.response instanceof ArrayBuffer) {
        if (xhr.response.byteLength === 0 || xhr.response.byteLength > MAX_BODY_CHARS) return "";
        try {
          return new TextDecoder("utf-8").decode(new Uint8Array(xhr.response));
        } catch {
          return "";
        }
      }
      return "";
    };

    XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, ...args: unknown[]) {
      try {
        const rawUrl = (this as unknown as { __stUdemyUrl?: string }).__stUdemyUrl;
        const fullUrl = rawUrl ? new URL(rawUrl, location.href).href : "";
        const wantVtt = Boolean(fullUrl && isVttUrl(fullUrl));
        const wantApi = Boolean(fullUrl && isUdemyApiUrl(fullUrl));
        if (wantVtt || wantApi) {
          this.addEventListener("load", () => {
            try {
              if (this.status < 200 || this.status >= 300) return;
              const ct = (this.getResponseHeader("content-type") || "").toLowerCase();
              const asVtt = wantVtt || ct.includes("text/vtt");
              const body = decodeXhrBody(this);
              if (!body) return;
              if (asVtt) captureVtt(fullUrl, body);
              else if (wantApi) captureApiJson(fullUrl, body);
            } catch {
              /* bỏ qua */
            }
          });
        }
      } catch {
        /* bỏ qua */
      }
      return (origSend as (...a: unknown[]) => void).apply(this, args);
    } as typeof XMLHttpRequest.prototype.send;

    // 3. Phát lại bộ đệm khi content script khởi tạo sau document_idle
    window.addEventListener("message", (event: MessageEvent) => {
      try {
        if (event.source !== window && event.source !== null) return;
        const msg = event.data;
        if (!msg || msg.source !== "subtrans-cs") return;
        if (msg.kind === "udemy.replay") {
          for (const t of tracksBuffer) post({ kind: "tracks", ...t });
          for (const v of vttBuffer) post({ kind: "vtt", ...v });
        }
      } catch {
        /* luôn an toàn */
      }
    });

    if (import.meta.env?.DEV) {
      console.log("[SubTrans] Udemy hook loaded in MAIN world");
    }
  } catch {
    /* không làm gián đoạn trang */
  }
})();

export {};
