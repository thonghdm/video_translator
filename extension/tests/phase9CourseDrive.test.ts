/**
 * Unit tests cho Phase 9: Google Drive Embed và Course Platforms (Udemy, Coursera, edX)
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { isYouTubeHost, isYouTubeWatch } from "../src/content/adapters/youtube";
import { extractVideoId } from "../src/content/adapters/ytParser";
import {
  isCourseHost,
  isUdemyHost,
  isThumbnailSpriteVtt,
  findCoursePlayerContainer,
  containerFitsVideo,
  createCourseAdapter,
  pickUdemyCaptionTrack,
  UdemyHookClient,
  UdemyVttSource,
  setUdemyNativeCaptionsHidden,
} from "../src/content/adapters/course";
import {
  isCandidateVideo,
  queryAllVideos,
  VideoDetector,
} from "../src/content/videoDetector";

describe("Phase 9: Google Drive & YouTube Embed Detection", () => {
  it("isYouTubeHost: nhận diện cả youtube.googleapis.com và youtube-nocookie", () => {
    expect(isYouTubeHost("www.youtube.com")).toBe(true);
    expect(isYouTubeHost("youtube.com")).toBe(true);
    expect(isYouTubeHost("m.youtube.com")).toBe(true);
    expect(isYouTubeHost("youtube.googleapis.com")).toBe(true);
    expect(isYouTubeHost("www.youtube-nocookie.com")).toBe(true);

    expect(isYouTubeHost("drive.google.com")).toBe(false);
    expect(isYouTubeHost("udemy.com")).toBe(false);
    expect(isYouTubeHost("")).toBe(false);
  });

  it("extractVideoId: trích xuất đúng videoId từ URL thường, embed, và youtu.be", () => {
    // 1. YouTube watch thông thường
    expect(extractVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");

    // 2. YouTube Embed (Google Drive iframe player)
    expect(extractVideoId("https://youtube.googleapis.com/embed/gdriveVideo123")).toBe("gdriveVideo123");
    expect(extractVideoId("https://www.youtube.com/embed/embedVideo456?autoplay=1")).toBe("embedVideo456");

    // 3. youtu.be rút gọn
    expect(extractVideoId("https://youtu.be/shortVideo789")).toBe("shortVideo789");

    // 4. URL không có video
    expect(extractVideoId("https://www.youtube.com/feed/subscriptions")).toBe(null);
  });

  it("isYouTubeWatch: chấp nhận cả trang /watch và /embed/", () => {
    expect(
      isYouTubeWatch({
        hostname: "www.youtube.com",
        pathname: "/watch",
        href: "https://www.youtube.com/watch?v=abc123",
      })
    ).toBe(true);

    expect(
      isYouTubeWatch({
        hostname: "youtube.googleapis.com",
        pathname: "/embed/xyz999",
        href: "https://youtube.googleapis.com/embed/xyz999",
      })
    ).toBe(true);

    expect(
      isYouTubeWatch({
        hostname: "www.youtube.com",
        pathname: "/feed/history",
        href: "https://www.youtube.com/feed/history",
      })
    ).toBe(false);
  });
});

describe("Phase 9: Course Platforms Adapter (Udemy, Coursera, edX)", () => {
  it("isCourseHost: nhận diện đúng domain của các nền tảng học trực tuyến", () => {
    expect(isCourseHost("www.udemy.com")).toBe(true);
    expect(isCourseHost("udemy.com")).toBe(true);
    expect(isCourseHost("www.coursera.org")).toBe(true);
    expect(isCourseHost("coursera.org")).toBe(true);
    expect(isCourseHost("learning.edx.org")).toBe(true);
    expect(isCourseHost("edx.org")).toBe(true);
    expect(isCourseHost("www.skillshare.com")).toBe(true);

    expect(isCourseHost("youtube.com")).toBe(false);
    expect(isCourseHost("github.com")).toBe(false);
    expect(isCourseHost("google.com")).toBe(false);
  });

  it("findCoursePlayerContainer: nhận khung player vừa video; khung quá lớn hoặc static → null (dùng chế độ fixed)", () => {
    const rect = (w: number, h: number) => () => ({ width: w, height: h, left: 0, top: 0, right: w, bottom: h, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const mk = (cw: number, ch: number, pos = "relative") => {
      const container = document.createElement("div");
      container.setAttribute("data-purpose", "video-player");
      container.style.position = pos;
      container.getBoundingClientRect = rect(cw, ch);
      const video = document.createElement("video");
      video.getBoundingClientRect = rect(800, 450);
      container.appendChild(video);
      document.body.appendChild(container);
      return { container, video };
    };

    const ok = mk(800, 500); // khung player + thanh điều khiển
    expect(findCoursePlayerContainer(ok.video)).toBe(ok.container);

    const huge = mk(1400, 900); // khung bọc cả sidebar → lệch khung hình
    expect(findCoursePlayerContainer(huge.video)).toBeNull();

    const stat = mk(800, 450, "static"); // absolute inset:0 sẽ bám sai phần tử
    expect(findCoursePlayerContainer(stat.video)).toBeNull();

    document.body.innerHTML = "";
  });

  it("containerFitsVideo", () => {
    const r = (w: number, h: number) => ({ getBoundingClientRect: () => ({ width: w, height: h }) });
    expect(containerFitsVideo(r(800, 450), r(800, 450))).toBe(true);
    expect(containerFitsVideo(r(1000, 660), r(800, 450))).toBe(true);
    expect(containerFitsVideo(r(1100, 450), r(800, 450))).toBe(false);
    expect(containerFitsVideo(r(800, 300), r(800, 450))).toBe(false);
    expect(containerFitsVideo(r(800, 450), r(0, 0))).toBe(false);
  });

  it("CourseAdapter: tự cô lập lỗi, trả về mảng rỗng khi xảy ra exception", async () => {
    const adapter = createCourseAdapter();

    // Mock video với textTracks ném lỗi khi truy cập
    const faultyVideo = {
      get textTracks(): TextTrackList {
        throw new Error("Lỗi giả lập bảo mật CORS trên textTracks");
      },
    } as unknown as HTMLVideoElement;

    // Không được làm văng lỗi (crash) ra ngoài
    const sources = await adapter.listSources(faultyVideo);
    expect(sources).toEqual([]);
  });

  it("Udemy React player mới: nhận [data-purpose='media-player-container'] và isUdemyHost", () => {
    expect(isUdemyHost("www.udemy.com")).toBe(true);
    expect(isUdemyHost("udemy.com")).toBe(true);
    expect(isUdemyHost("coursera.org")).toBe(false);

    const rect = (w: number, h: number) => () =>
      ({ width: w, height: h, left: 0, top: 0, right: w, bottom: h, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const container = document.createElement("div");
    container.setAttribute("data-purpose", "media-player-container");
    container.className = "_media-player_1kbii_22";
    container.style.position = "relative";
    container.getBoundingClientRect = rect(800, 450);

    const video = document.createElement("video");
    video.className = "_video_1kbii_50";
    video.getBoundingClientRect = rect(800, 450);
    container.appendChild(video);
    document.body.appendChild(container);

    expect(findCoursePlayerContainer(video)).toBe(container);
    document.body.innerHTML = "";
  });

  it("pickUdemyCaptionTrack: ưu tiên tiếng Anh thủ công → tiếng Anh tự động → track đầu tiên", () => {
    const pickedManual = pickUdemyCaptionTrack([
      { url: "https://vtt-c.udemycdn.com/vi.vtt", locale: "vi_VN", label: "Vietnamese" },
      { url: "https://vtt-c.udemycdn.com/en-auto.vtt", locale: "en_US", label: "English [Auto]", source: "auto" },
      { url: "https://vtt-c.udemycdn.com/en.vtt", locale: "en_US", label: "English" },
    ]);
    expect(pickedManual?.url).toBe("https://vtt-c.udemycdn.com/en.vtt");

    const pickedAuto = pickUdemyCaptionTrack([
      { url: "https://vtt-c.udemycdn.com/es.vtt", locale: "es_ES", label: "Spanish" },
      { url: "https://vtt-c.udemycdn.com/en-auto.vtt", locale: "en_US", label: "English [Auto]" },
    ]);
    expect(pickedAuto?.url).toBe("https://vtt-c.udemycdn.com/en-auto.vtt");

    const pickedFallback = pickUdemyCaptionTrack([
      { url: "https://vtt-c.udemycdn.com/ja.vtt", locale: "ja_JP", label: "Japanese" },
    ]);
    expect(pickedFallback?.url).toBe("https://vtt-c.udemycdn.com/ja.vtt");
  });

  it("UdemyHookClient & CourseAdapter: bắt trực tiếp VTT và API tracks không cần <track> trên <video>", async () => {
    const client = new UdemyHookClient();
    const onUpdate = vi.fn();
    const off = client.onUpdate(onUpdate);

    const sampleVtt = "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello Udemy\n";
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        data: {
          source: "subtrans-udemy",
          kind: "vtt",
          url: "https://vtt-cf.udemycdn.com/en.vtt",
          body: sampleVtt,
          pageUrl: "https://www.udemy.com/course/python/learn/lecture/100",
          ts: Date.now(),
        },
      })
    );

    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(client.getVttForPage("https://www.udemy.com/course/python/learn/lecture/100?start=10")?.body).toBe(
      sampleVtt
    );
    // Không rò phụ đề sang bài giảng khác
    expect(client.getVttForPage("https://www.udemy.com/course/python/learn/lecture/200")).toBeNull();

    // Test API tracks fallback
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        data: {
          source: "subtrans-udemy",
          kind: "tracks",
          tracks: [
            { url: "https://vtt-cf.udemycdn.com/lecture200-en.vtt", locale: "en_US", label: "English" },
          ],
          pageUrl: "https://www.udemy.com/course/python/learn/lecture/200",
          ts: Date.now(),
        },
      })
    );
    expect(client.getTracksForPage("https://www.udemy.com/course/python/learn/lecture/200")).toHaveLength(1);

    // Loại bỏ WebVTT thumbnail sprite (thumb-sprites.jpg#xywh=...)
    const spriteVtt =
      "WEBVTT\n\n00:02:25.000 --> 00:02:30.000\nthumb-sprites.jpg#xywh=160,630,160,90\n";
    expect(isThumbnailSpriteVtt(spriteVtt)).toBe(true);
    expect(isThumbnailSpriteVtt(sampleVtt)).toBe(false);

    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        data: {
          source: "subtrans-udemy",
          kind: "vtt",
          url: "https://cdn.udemycdn.com/thumbnails.vtt",
          body: spriteVtt,
          pageUrl: "https://www.udemy.com/course/python/learn/lecture/300",
          ts: Date.now(),
        },
      })
    );
    expect(client.getVttForPage("https://www.udemy.com/course/python/learn/lecture/300")).toBeNull();

    // Không lọc nhầm phụ đề nói về file ảnh .png/.jpg
    const normalImgTalk = "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nSave the icon as logo.png and upload it.\n";
    expect(isThumbnailSpriteVtt(normalImgTalk)).toBe(false);

    // Prefetch bài giảng 500 trước khi pushState đổi URL (pageUrl vẫn là 200) → vẫn tra đúng theo lectureId 500
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        data: {
          source: "subtrans-udemy",
          kind: "tracks",
          lectureId: "500",
          tracks: [{ url: "https://vtt-cf.udemycdn.com/lecture500-en.vtt", locale: "en_US", label: "English" }],
          pageUrl: "https://www.udemy.com/course/python/learn/lecture/200",
          ts: Date.now(),
        },
      })
    );
    expect(client.getTracksForPage("https://www.udemy.com/course/python/learn/lecture/500")[0]?.url).toBe(
      "https://vtt-cf.udemycdn.com/lecture500-en.vtt"
    );
    // Không đè nhầm bài 200
    expect(client.getTracksForPage("https://www.udemy.com/course/python/learn/lecture/200")[0]?.url).toBe(
      "https://vtt-cf.udemycdn.com/lecture200-en.vtt"
    );

    // Giải mã HTML entities trong UdemyVttSource
    const video = document.createElement("video");
    const vttSrc = new UdemyVttSource(video, {
      url: "https://vtt-cf.udemycdn.com/en.vtt",
      body: "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nIt&#39;s&nbsp;Node &amp; Express!\n",
    });
    const cues = await vttSrc.load();
    expect(cues).toHaveLength(1);
    expect(cues[0].text).toBe("It's Node & Express!");

    off();
    client.dispose();
  });

  it("setUdemyNativeCaptionsHidden: chèn và gỡ thẻ style ẩn caption gốc", () => {
    setUdemyNativeCaptionsHidden(true, document);
    expect(document.getElementById("subtrans-hide-udemy-cc")).not.toBeNull();
    setUdemyNativeCaptionsHidden(false, document);
    expect(document.getElementById("subtrans-hide-udemy-cc")).toBeNull();
  });
});

describe("VideoDetector: srcObject, Shadow DOM, và chuyển video SPA", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("isCandidateVideo: chấp nhận video có srcObject (MSE/Shaka)", () => {
    expect(
      isCandidateVideo({
        getBoundingClientRect: () => ({ width: 640, height: 360 }),
        readyState: 0,
        srcObject: {},
      })
    ).toBe(true);
  });

  it("queryAllVideos: tìm được <video> nằm trong Shadow DOM mở", () => {
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    const v = document.createElement("video");
    v.src = "https://cdn.example.com/lecture.mp4";
    v.getBoundingClientRect = () =>
      ({ width: 800, height: 450, left: 0, top: 0, right: 800, bottom: 450, x: 0, y: 0, toJSON() {} }) as DOMRect;
    shadow.appendChild(v);
    document.body.appendChild(host);

    const found = queryAllVideos(document);
    expect(found).toContain(v);
  });

  it("VideoDetector: chuyển sang video mới khi video cũ bị ẩn (0×0) dù vẫn connected", () => {
    vi.useFakeTimers();
    const rect = (w: number, h: number) => () =>
      ({ width: w, height: h, left: 0, top: 0, right: w, bottom: h, x: 0, y: 0, toJSON() {} }) as DOMRect;

    const v1 = document.createElement("video");
    v1.src = "https://cdn.example.com/preview.mp4";
    v1.getBoundingClientRect = rect(400, 225);
    document.body.appendChild(v1);

    const changes: Array<HTMLVideoElement | null> = [];
    const detector = new VideoDetector(document, (v) => changes.push(v));
    detector.start();
    expect(changes).toEqual([v1]);

    // Video 1 bị ẩn (0x0) nhưng vẫn ở trong DOM; video 2 xuất hiện
    v1.getBoundingClientRect = rect(0, 0);
    const v2 = document.createElement("video");
    v2.src = "https://cdn.example.com/lecture.mp4";
    v2.getBoundingClientRect = rect(800, 450);
    document.body.appendChild(v2);

    vi.advanceTimersByTime(2100);
    expect(detector.getCurrent()).toBe(v2);
    expect(changes[changes.length - 1]).toBe(v2);

    detector.dispose();
  });
});
