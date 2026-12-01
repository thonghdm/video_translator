/**
 * SubTrans Extension — Điểm vào content script (ISOLATED world, mọi frame) — PLAN 4.11, Phase 5 & Phase 10 ASR
 * Luồng: settings → dò video → adapter (YouTube / Course / HTML5) → overlay + session (hoặc Nghe & Dịch trực tiếp ASR).
 */

import {
  isEnabledFor,
  loadSettings,
  onSettingsChanged,
  saveSettings,
  type Settings,
} from "../shared/settings";
import type { SubtitleMode } from "../shared/types";
import { Disposer } from "../shared/disposer";
import { VideoDetector } from "./videoDetector";
import { createHtml5Adapter } from "./adapters/html5";
import {
  createCourseAdapter,
  getSharedUdemyHookClient,
  isCourseHost,
  isUdemyHost,
  setUdemyNativeCaptionsHidden,
  watchCourseNavigation,
} from "./adapters/course";
import {
  createYouTubeAdapter,
  getSharedHookClient,
  isYouTubeHost,
  setYouTubeNativeCaptionsHidden,
  watchYouTubeNavigation,
} from "./adapters/youtube";
import { ImportedSubtitleSource } from "./adapters/imported";
import type { SiteAdapter, SubtitleSource } from "./adapters/types";
import { OverlayHost } from "./overlay/mount";
import { OverlayStore } from "./overlay/store";
import { NativeTrackFallback } from "./overlay/nativeTrackFallback";
import { Session } from "./pipeline/session";
import { BackgroundPort, newReqId } from "./port";
import { buildSubtitleContent } from "../shared/subtitleFormat";
import type { B2C, PopupToTab, TabStatus } from "../shared/messages";
import { initDriveTopFrame } from "./drive/driveIndex";
import { getVideoDocId, isDrivePlayerFrame } from "./drive/driveFrame";
import { defaultSleep, requestSidecar, type SidecarClientDeps } from "./drive/sidecarClient";
import type {
  SidecarFailReason,
  SidecarFile,
  SidecarMode,
} from "../shared/driveTypes";
import { PAIR_MIN_RATIO } from "../shared/subtitlePair";
import type { LiveAsrHandle } from "./asr/asrMain";

const log = (...args: unknown[]) => {
  if (import.meta.env.DEV) console.log("[SubTrans]", ...args);
};

function isEditable(el: EventTarget | null | undefined): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return (
    el.isContentEditable ||
    el.getAttribute("contenteditable") === "true" ||
    el.getAttribute("role") === "textbox"
  );
}

export function isTypingEvent(e: Pick<KeyboardEvent, "target" | "composedPath">): boolean {
  const path = typeof e.composedPath === "function" ? e.composedPath() : [];
  if (path.length > 0) return path.some((n) => isEditable(n));
  return isEditable(e.target);
}

export type SessionOrigin = "adapter" | "sidecar" | "user" | "asr" | null;

export class ContentController {
  private settings!: Settings;
  private readonly root = new Disposer();
  private active: Disposer | null = null;
  private videoScope: Disposer | null = null;
  private port: BackgroundPort | null = null;
  private store: OverlayStore | null = null;
  private session: Session | null = null;
  private view: { store: OverlayStore; overlay: OverlayHost; native: NativeTrackFallback } | null =
    null;
  private sessionScope: Disposer | null = null;
  private currentVideo: HTMLVideoElement | null = null;
  private generation = 0;
  private offset = 0;
  private sessionOrigin: SessionOrigin = null;
  private asrHandle: LiveAsrHandle | null = null;
  private asrStarting = false;
  private pendingAsrToggleOpts: { forceTabCapture?: boolean; streamId?: string } | null = null;
  private sidecarCache = new Map<
    string,
    {
      mode: SidecarMode;
      en?: SidecarFile;
      vi?: SidecarFile;
      bi?: SidecarFile;
    } | null
  >();

  public async init(): Promise<void> {
    // Content script KHÔNG đọc API key (PLAN 3.4)
    this.settings = await loadSettings({ includeApiKey: false });
    this.root.add(
      onSettingsChanged((s) => this.applySettings(s), { includeApiKey: false })
    );

    // Lắng nghe các thông điệp từ Popup (tab.status, tab.export, tab.asr.toggle)
    if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
      const onPopupMessage = (
        msg: PopupToTab,
        _sender: unknown,
        sendResponse: (res: unknown) => void
      ) => {
        if (!msg || typeof msg !== "object") return;
        // Frame không có video và không có session thì TUYỆT ĐỐI không trả lời để nhường frame chứa video!
        if (!this.session && !this.currentVideo) return;

        if (msg.type === "tab.status") {
          sendResponse(this.getTabStatus());
          return false;
        }
        if (msg.type === "tab.asr.toggle") {
          if (!this.currentVideo) return;
          void this.toggleAsr({
            forceTabCapture: msg.forceTabCapture,
            streamId: msg.streamId,
          });
          sendResponse({ ok: true });
          return false;
        }
        if (msg.type === "tab.asr.setMute") {
          if (!this.currentVideo) return;
          this.setAsrOutputMuted(msg.muted);
          sendResponse({ ok: true });
          return false;
        }
        if (msg.type === "tab.export") {
          if (!this.session) return;
          const ok = this.handleExport(msg.format, msg.mode);
          sendResponse({ ok });
          return false;
        }
        return undefined;
      };
      chrome.runtime.onMessage.addListener(onPopupMessage);
      this.root.add(() => chrome.runtime.onMessage.removeListener?.(onPopupMessage));
    }

    if (isEnabledFor(this.settings, location.hostname)) this.activate();
  }

  public getSessionOrigin(): SessionOrigin {
    return this.sessionOrigin;
  }

  public getSession(): Session | null {
    return this.session;
  }

  public getStore(): OverlayStore | null {
    return this.store;
  }

  public handleImportFileForTest(file: File): Promise<void> {
    return this.handleImportFile(file);
  }

  public onVideoForTest(video: HTMLVideoElement | null): void {
    this.onVideo(video);
  }

  public toggleAsrForTest(opts?: { forceTabCapture?: boolean; streamId?: string }): Promise<void> {
    return this.toggleAsr(opts);
  }

  public dispose(): void {
    this.deactivate();
    this.root.disposeAll();
  }

  private computeAsrAvailable(): boolean {
    if (!this.currentVideo) return false;
    if (!this.settings.asr?.enabled) return false;
    // Chỉ hiện nút ASR khi chưa có nguồn phụ đề thật (hoặc đang chạy chính ASR)
    return !this.session || this.sessionOrigin === "asr";
  }

  private refreshAsrAvailability(): void {
    this.store?.setState({
      asrAvailable: this.computeAsrAvailable(),
    });
  }

  private applySettings(next: Settings): void {
    const wasOn = isEnabledFor(this.settings, location.hostname);
    this.settings = next;
    const isOn = isEnabledFor(next, location.hostname);
    if (wasOn && !isOn) return this.deactivate();
    if (!wasOn && isOn) return this.activate();
    if (!next.asr?.enabled && (this.asrHandle || this.sessionOrigin === "asr")) {
      this.stopAsr();
    }
    if (this.store) {
      this.store.setState({
        mode: next.subtitleMode,
        style: next.style,
        ttsEnabled: next.tts.enabled,
        asrAvailable: this.computeAsrAvailable(),
      });
      this.session?.onModeChanged(next.subtitleMode);
    }
    this.asrHandle?.onSettingsChanged(next);
    this.session?.onSettingsChanged(next);
    this.updateNativeCaptions();
  }

  private activate(): void {
    if (this.active) return;
    const d = (this.active = this.root.child());
    const detector = new VideoDetector(document, (video) => this.onVideo(video));
    d.add(() => detector.dispose());
    d.add(() => this.teardownVideo());
    d.add(() => {
      this.port?.dispose();
      this.port = null;
    });

    if (isYouTubeHost(location.hostname)) {
      const offNav = watchYouTubeNavigation((videoId) => {
        log("YouTube đổi video →", videoId);
        const v = detector.getCurrent() || this.currentVideo || document.querySelector("video");
        this.onVideo(v);
      }, getSharedHookClient());
      d.add(offNav);
    } else if (isCourseHost(location.hostname)) {
      if (isUdemyHost(location.hostname)) {
        getSharedUdemyHookClient().start();
      }
      const offCourseNav = watchCourseNavigation((href) => {
        log("Trang khóa học đổi bài →", href);
        detector.rescan();
        const v = detector.getCurrent() || this.currentVideo;
        if (v) this.onVideo(v);
      });
      d.add(offCourseNav);
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!this.settings.shortcuts?.enabled) return;
      if (!this.session || !this.store || !this.store.getState().hasTrack) return;
      if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
      if (isTypingEvent(e)) return;

      const key = e.key.toLowerCase();
      if (key === "v") {
        e.stopPropagation();
        e.preventDefault();
        this.cycleSubtitleMode();
      } else if (key === "d" && !e.shiftKey) {
        e.stopPropagation();
        e.preventDefault();
        this.toggleTts();
      } else if (key === "g") {
        e.stopPropagation();
        e.preventDefault();
        this.adjustOffset(-0.1);
      } else if (key === "h") {
        e.stopPropagation();
        e.preventDefault();
        this.adjustOffset(0.1);
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    d.add(() => window.removeEventListener("keydown", handleKeyDown, true));

    detector.start();
    log("đã kích hoạt trên", location.hostname);
  }

  private cycleSubtitleMode(): void {
    const current = this.settings.subtitleMode;
    const modes: SubtitleMode[] = ["bilingual", "vi", "en", "off"];
    const idx = modes.indexOf(current);
    const nextMode = modes[(idx + 1) % modes.length];

    const labels: Record<SubtitleMode, string> = {
      bilingual: "Song ngữ",
      vi: "Chỉ tiếng Việt",
      en: "Chỉ bản gốc",
      off: "Tắt phụ đề",
    };

    this.store?.flashToast(`Chế độ phụ đề: ${labels[nextMode]}`);
    void saveSettings({ subtitleMode: nextMode });
  }

  private toggleTts(): void {
    const next = !this.settings.tts.enabled;
    this.store?.setState({ ttsEnabled: next });
    this.store?.flashToast(next ? "Thuyết minh: Bật" : "Thuyết minh: Tắt");
    void saveSettings({ tts: { ...this.settings.tts, enabled: next } });
  }

  private async toggleAsr(opts?: { forceTabCapture?: boolean; streamId?: string }): Promise<void> {
    const video = this.currentVideo;
    const scope = this.videoScope;
    if (!video || !scope || !this.active) return;

    // Nếu đang chạy hoặc đang ở hộp thoại xác nhận -> bấm lần nữa sẽ dừng
    const curState = this.store?.getState().asr.state;
    if (this.asrHandle || curState === "confirm" || curState === "loading") {
      this.stopAsr();
      this.store?.flashToast("Đã dừng dịch sub trực tiếp");
      return;
    }

    if (this.asrStarting) return;
    if (!this.settings.asr?.enabled) return;
    // Không chạy ASR đè lên nguồn phụ đề thật đã có sẵn (L1/L4)
    if (this.session && this.sessionOrigin !== "asr") return;

    this.pendingAsrToggleOpts = opts ?? null;
    const adapter = this.pickAdapter();
    const view = this.ensureView(video, adapter, scope);
    const gen = this.generation;
    this.asrStarting = true;

    try {
      // Nạp lười (L5): chỉ tải module ASR khi người dùng thực sự bấm nút!
      const { startLiveAsr } = await import("./asr/asrMain");
      if (gen !== this.generation || !this.active) return;

      const handle = await startLiveAsr({
        video,
        port: this.getPort(),
        store: view.store,
        getSettings: () => this.settings,
        platform: isYouTubeHost(location.hostname) ? "youtube" : "web",
        forceTabCapture: opts?.forceTabCapture,
        explicitStreamId: opts?.streamId,
        onAttachSource: (asrSource) => {
          if (gen !== this.generation) return;
          this.startSession(video, adapter, asrSource, scope, gen, "asr");
          this.refreshAsrAvailability();
        },
        onStopped: () => {
          this.asrHandle = null;
          if (this.sessionOrigin === "asr") {
            this.sessionScope?.disposeAll();
            this.sessionScope = null;
            this.session = null;
            this.sessionOrigin = null;
            this.store?.setState({ hasTrack: false, item: null });
          }
          this.refreshAsrAvailability();
        },
      });

      if (gen !== this.generation) {
        handle?.stop(true);
        return;
      }
      this.asrHandle = handle;
      this.refreshAsrAvailability();
    } catch (err: unknown) {
      const msg = (err as Error)?.message || "Không bật được Nghe & Dịch";
      view.store.setState({ asr: { state: "error", note: msg } });
      view.store.flashToast(msg, 3500);
    } finally {
      this.asrStarting = false;
    }
  }

  private async handleConfirmModelDownload(accepted: boolean): Promise<void> {
    if (!accepted) {
      this.pendingAsrToggleOpts = null;
      this.store?.setState({ asr: { state: "off" } });
      return;
    }
    const savedOpts = this.pendingAsrToggleOpts ?? undefined;
    this.pendingAsrToggleOpts = null;
    this.settings = {
      ...this.settings,
      asr: { ...this.settings.asr, modelConsentAccepted: true },
    };
    await saveSettings({
      asr: { ...this.settings.asr, modelConsentAccepted: true },
    });
    this.store?.setState({ asr: { state: "off" } });
    await this.toggleAsr(savedOpts);
  }

  private setAsrOutputMuted(muted: boolean): void {
    this.asrHandle?.setOutputMuted(muted);
    this.store?.flashToast(
      muted
        ? "Đã tắt tiếng loa (chỉ xem sub im lặng)"
        : "Đã bật lại tiếng video"
    );
    void saveSettings({
      asr: { ...this.settings.asr, muteOutputWhileAsr: muted },
    });
  }

  private toggleAsrOutputMuted(): void {
    const cur = Boolean(this.store?.getState().asr.outputMuted);
    this.setAsrOutputMuted(!cur);
  }

  /** Dừng toàn bộ ASR, terminate Worker & gỡ iframe, giữ nguyên AudioContext của thẻ video (L3) */
  public stopAsr(): void {
    const h = this.asrHandle;
    this.asrHandle = null;
    this.pendingAsrToggleOpts = null;
    h?.stop(false);
    if (this.sessionOrigin === "asr") {
      this.sessionScope?.disposeAll();
      this.sessionScope = null;
      this.session = null;
      this.sessionOrigin = null;
      this.store?.setState({ hasTrack: false, item: null });
    }
    if (this.store && this.store.getState().asr.state !== "off") {
      this.store.setState({ asr: { state: "off" } });
    }
    this.refreshAsrAvailability();
  }

  private adjustOffset(delta: number): void {
    const trackKey = this.session?.track?.trackKey;
    this.offset = Math.round((this.offset + delta) * 10) / 10;
    this.store?.setState({ offset: this.offset });
    this.view?.native.setOffset(this.offset);
    const sign = this.offset > 0 ? "+" : "";
    this.store?.flashToast(`Độ lệch phụ đề: ${sign}${this.offset.toFixed(1)}s`);

    if (trackKey && typeof chrome !== "undefined" && chrome.storage?.local) {
      chrome.storage.local.set({ [`offset:${trackKey}`]: this.offset });
    }
  }

  private resetOffset(): void {
    const trackKey = this.session?.track?.trackKey;
    this.offset = 0;
    this.store?.setState({ offset: 0 });
    this.view?.native.setOffset(0);
    this.store?.flashToast("Độ lệch phụ đề: 0.0s");

    if (trackKey && typeof chrome !== "undefined" && chrome.storage?.local) {
      chrome.storage.local.set({ [`offset:${trackKey}`]: 0 });
    }
  }

  private async loadSavedOffset(trackKey: string): Promise<void> {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      try {
        const key = `offset:${trackKey}`;
        const data = await chrome.storage.local.get(key);
        if (typeof data[key] === "number" && Number.isFinite(data[key])) {
          this.offset = Math.max(-30, Math.min(30, data[key]));
          this.store?.setState({ offset: this.offset });
          this.view?.native.setOffset(this.offset);
          return;
        }
      } catch {
        // Ignored
      }
    }
    this.offset = 0;
    this.store?.setState({ offset: 0 });
    this.view?.native.setOffset(0);
  }

  private async startImported(
    source: ImportedSubtitleSource,
    origin: "user" | "sidecar",
    okToast: string
  ): Promise<boolean> {
    const video = this.currentVideo;
    const scope = this.videoScope;
    if (!video || !this.active || !scope) return false;
    const gen = this.generation;
    const n = (await source.load()).length;
    if (gen !== this.generation) return false;
    if (origin === "sidecar" && this.sessionOrigin === "user") {
      source.dispose();
      return false;
    }
    if (n === 0) {
      source.dispose();
      this.store?.flashToast("File không có dòng phụ đề hợp lệ (.srt/.vtt)");
      return false;
    }
    // L4: Nguồn phụ đề thật (nhập file / Drive sidecar) luôn ưu tiên dừng ASR trước
    if (this.asrHandle || this.sessionOrigin === "asr") {
      this.stopAsr();
    }
    this.startSession(video, this.pickAdapter(), source, scope, gen, origin);
    this.store?.flashToast(okToast);
    return true;
  }

  private async handleImportFile(file: File): Promise<void> {
    const video = this.currentVideo;
    const scope = this.videoScope;
    if (!video || !this.active || !scope) return;
    const gen = this.generation;
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error("File quá lớn (> 5MB)");
      const source = await ImportedSubtitleSource.fromFile(file);
      if (gen !== this.generation) return;
      await this.startImported(source, "user", `Đã nạp phụ đề: ${file.name}`);
    } catch (err) {
      this.store?.flashToast(`Lỗi đọc file phụ đề${err instanceof Error ? `: ${err.message}` : ""}`);
      if (import.meta.env.DEV) console.warn("[SubTrans] import file lỗi:", err);
    }
  }

  private mountOverlayWithoutSession(
    video: HTMLVideoElement,
    adapter: SiteAdapter,
    scope: Disposer
  ): void {
    const view = this.ensureView(video, adapter, scope);
    view.store.setState({
      hasTrack: false,
      message: null,
      asrAvailable: this.computeAsrAvailable(),
    });
  }

  private ensureView(video: HTMLVideoElement, adapter: SiteAdapter, scope: Disposer) {
    if (this.view) return this.view;
    const store = (this.store = new OverlayStore({
      mode: this.settings.subtitleMode,
      style: this.settings.style,
      offset: this.offset,
      ttsEnabled: this.settings.tts.enabled,
      asrAvailable: this.computeAsrAvailable(),
    }));
    const native = new NativeTrackFallback(video);
    native.setOffset(this.offset);
    const overlay = new OverlayHost(video, store, {
      container: adapter.getOverlayContainer(video),
      onNativeFallback: (on) => {
        if (on) native.enable([...(this.session?.getItems() ?? [])], store.getState().mode);
        else native.disable();
      },
      onImportFile: (file) => void this.handleImportFile(file),
      onExport: (format, mode) => this.handleExport(format, mode),
      onOffsetChange: (delta) => this.adjustOffset(delta),
      onOffsetReset: () => this.resetOffset(),
      onToggleTts: () => this.toggleTts(),
      onToggleAsr: () => void this.toggleAsr(),
      onToggleAsrMuteOutput: () => this.toggleAsrOutputMuted(),
      onConfirmModelDownload: (accepted) => void this.handleConfirmModelDownload(accepted),
    });
    if (typeof adapter.isAdPlaying === "function") {
      const checkAd = () => store.setState({ visible: !(adapter.isAdPlaying?.() ?? false) });
      checkAd();
      scope.interval(checkAd, 500);
    }
    const view = { store, overlay, native };
    this.view = view;
    scope.add(() => {
      overlay.dispose();
      native.dispose();
      if (this.view === view) this.view = null;
    });
    return view;
  }

  private deactivate(): void {
    this.stopAsr();
    this.active?.disposeAll();
    this.active = null;
    log("đã tắt trên", location.hostname);
  }

  private getPort(): BackgroundPort {
    if (!this.port) this.port = new BackgroundPort();
    return this.port;
  }

  private fetchText = async (url: string): Promise<string> => {
    const res = await this.getPort().request<Extract<B2C, { type: "fetchText.result" }>>({
      type: "fetchText",
      reqId: newReqId(),
      url,
    });
    if (!res.ok || typeof res.text !== "string") throw new Error(res.error || "fetchText lỗi");
    return res.text;
  };

  private pickAdapter(): SiteAdapter {
    if (typeof location !== "undefined") {
      const yt = createYouTubeAdapter({
        preferManual: this.settings.youtube?.preferManual ?? true,
        onNotify: (msg) => this.store?.setState({ message: msg }),
      });
      if (yt.matches(location)) {
        return yt;
      }

      const course = createCourseAdapter(this.fetchText);
      if (course.matches(location)) {
        return course;
      }
    }
    return createHtml5Adapter(this.fetchText);
  }

  private updateNativeCaptions(): void {
    const activeSub =
      this.settings.subtitleMode !== "off" &&
      this.session !== null &&
      this.session.getItems().length > 0;

    if (isYouTubeHost(location.hostname)) {
      const hide = (this.settings.youtube?.hideNativeCaptions ?? true) && activeSub;
      setYouTubeNativeCaptionsHidden(hide, document);
    } else if (isUdemyHost(location.hostname)) {
      setUdemyNativeCaptionsHidden(activeSub, document);
    }
  }

  private teardownVideo(): void {
    this.stopAsr();
    this.generation++;
    this.currentVideo = null;
    this.offset = 0;
    if (isYouTubeHost(location.hostname)) setYouTubeNativeCaptionsHidden(false, document);
    if (isUdemyHost(location.hostname)) setUdemyNativeCaptionsHidden(false, document);
    this.session?.dispose();
    this.session = null;
    this.sessionOrigin = null;
    this.sessionScope = null;
    this.videoScope?.disposeAll();
    this.videoScope = null;
    this.view = null;
    this.store?.dispose();
    this.store = null;
  }

  private getTabStatus(): TabStatus {
    const asrView = this.store?.getState().asr;
    if (!this.session) {
      return {
        active: false,
        hasVideo: Boolean(this.currentVideo),
        platform: isYouTubeHost(location.hostname) ? "youtube" : "web",
        title: document.title,
        total: 0,
        translated: 0,
        byEngine: { api: 0, cloud: 0 },
        message: asrView?.note || this.store?.getState().message || undefined,
        asrState: asrView?.state ?? "off",
        asrBackend: asrView?.backend,
        asrCaptureMode: asrView?.captureMode,
        asrOutputMuted: Boolean(asrView?.outputMuted),
      };
    }

    const items = this.session.getItems();
    let translated = 0;
    let apiCount = 0;
    let cloudCount = 0;

    for (const it of items) {
      if (it.translated) {
        translated++;
        if (it.engine === "api") apiCount++;
        else if (it.engine === "cloud") cloudCount++;
      }
    }

    return {
      active: true,
      hasVideo: true,
      platform:
        this.session.track?.platform || (isYouTubeHost(location.hostname) ? "youtube" : "web"),
      title: this.session.track?.title || document.title,
      total: items.length,
      translated,
      byEngine: { api: apiCount, cloud: cloudCount },
      message: asrView?.note || this.store?.getState().message || undefined,
      asrState: asrView?.state ?? "off",
      asrBackend: asrView?.backend,
      asrCaptureMode: asrView?.captureMode,
      asrOutputMuted: Boolean(asrView?.outputMuted),
    };
  }

  private handleExport(
    format: "srt" | "vtt",
    mode: "source" | "target" | "bilingual"
  ): boolean {
    const items = [...(this.session?.getItems() ?? [])];
    if (items.length === 0) return false;

    const content = buildSubtitleContent(items, format, mode);
    const rawTitle = this.session?.track?.title || document.title || "subtitles";
    const cleanTitle = rawTitle.replace(/[/\\?%*:|"<>]/g, "-").trim();
    const modeLabel = mode === "bilingual" ? "bilingual" : mode === "target" ? "vi" : "en";
    const filename = `${cleanTitle}.${modeLabel}.${format}`;

    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.store?.flashToast(`Đã xuất file .${format}`);
    return true;
  }

  private onVideo(video: HTMLVideoElement | null): void {
    this.teardownVideo();
    if (!video || !this.active) return;
    this.currentVideo = video;
    const gen = this.generation;
    const scope = (this.videoScope = this.active.child());
    const adapter = this.pickAdapter();

    let running = false;
    let again = false;
    const trySetup = async (): Promise<void> => {
      // L4: Nếu đang chạy nguồn thật (adapter / sidecar / user) thì giữ nguyên;
      // riêng khi đang chạy ASR thì VẪN kiểm tra listSources để ưu tiên nguồn phụ đề thật nạp muộn!
      if (gen !== this.generation || (this.session && this.sessionOrigin !== "asr")) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        const sources = await adapter.listSources(video);
        if (gen !== this.generation || (this.session && this.sessionOrigin !== "asr")) {
          for (const src of sources) src.dispose();
          return;
        }
        if (sources.length === 0) {
          if (!this.session) {
            log("video chưa có nguồn phụ đề phù hợp");
            this.mountOverlayWithoutSession(video, adapter, scope);
          }
          return;
        }
        // Tìm thấy nguồn phụ đề thật -> dừng ASR (nếu đang nghe) và chuyển sang nguồn thật (L4)
        if (this.asrHandle || this.sessionOrigin === "asr") {
          this.stopAsr();
        }
        this.startSession(video, adapter, sources[0], scope, gen, "adapter");
        for (const src of sources.slice(1)) src.dispose();
      } catch (err) {
        if (import.meta.env.DEV) console.warn("[SubTrans] listSources lỗi:", err);
      } finally {
        running = false;
        if (again) {
          again = false;
          void trySetup();
        }
      }
    };

    const { signal } = scope;
    video.textTracks?.addEventListener?.("addtrack", () => void trySetup(), { signal });
    video.addEventListener("loadeddata", () => void trySetup(), { signal });
    video.addEventListener("playing", () => void trySetup(), { signal });
    if (isUdemyHost(location.hostname)) {
      const offUdemy = getSharedUdemyHookClient().onUpdate(() => void trySetup());
      scope.add(offUdemy);
    }
    void trySetup();

    if (this.settings.drive?.autoSidecar && isDrivePlayerFrame(window)) {
      void this.trySidecar(video, scope, gen);
    }
  }

  private async trySidecar(
    _video: HTMLVideoElement,
    scope: Disposer,
    gen: number
  ): Promise<void> {
    const docId = getVideoDocId(location.href);
    const key = docId ?? null;

    const buildSource = (data: {
      mode: SidecarMode;
      en?: SidecarFile;
      vi?: SidecarFile;
      bi?: SidecarFile;
    }): { source: ImportedSubtitleSource; toast: string } | null => {
      if (data.mode === "pair") {
        if (data.en && data.vi) {
          const { source, stats } = ImportedSubtitleSource.fromPair(data.en, data.vi);
          if (stats.ratio >= PAIR_MIN_RATIO) {
            return {
              source,
              toast: `Đã tự nhận phụ đề EN + VI: ${data.en.name}`,
            };
          }
          return {
            source: new ImportedSubtitleSource(data.en.name, data.en.text),
            toast: `Phụ đề VI lệch thời gian – dùng bản dịch máy cho ${data.en.name}`,
          };
        }
        if (data.en) {
          return {
            source: new ImportedSubtitleSource(data.en.name, data.en.text),
            toast: `Đã tự nhận phụ đề: ${data.en.name}`,
          };
        }
        if (data.vi) {
          return {
            source: new ImportedSubtitleSource(data.vi.name, data.vi.text, { forceLang: "vi" }),
            toast: `Đã tự nhận phụ đề tiếng Việt: ${data.vi.name}`,
          };
        }
      }
      if (data.mode === "en" && data.en) {
        return {
          source: new ImportedSubtitleSource(data.en.name, data.en.text),
          toast: `Đã tự nhận phụ đề: ${data.en.name}`,
        };
      }
      if (data.mode === "vi" && data.vi) {
        return {
          source: new ImportedSubtitleSource(data.vi.name, data.vi.text, { forceLang: "vi" }),
          toast: `Đã tự nhận phụ đề tiếng Việt: ${data.vi.name}`,
        };
      }
      if (data.mode === "bilingual" && data.bi) {
        return {
          source: new ImportedSubtitleSource(data.bi.name, data.bi.text),
          toast: `Đã tự nhận phụ đề: ${data.bi.name}`,
        };
      }
      return null;
    };

    if (key !== null && this.sidecarCache.has(key)) {
      const cached = this.sidecarCache.get(key);
      if (!cached) return;
      if (this.sessionOrigin === "user") return;
      if (gen !== this.generation || scope.signal.aborted) return;
      const built = buildSource(cached);
      if (!built) return;
      await this.startImported(built.source, "sidecar", built.toast);
      return;
    }

    let r: Awaited<ReturnType<typeof requestSidecar>>;
    try {
      const deps: SidecarClientDeps = {
        request: (msg) => this.getPort().request(msg),
        sleep: defaultSleep,
        newReqId,
      };
      r = await requestSidecar(docId ?? undefined, deps, scope.signal);
    } catch {
      return;
    }

    if (gen !== this.generation || scope.signal.aborted) return;

    if (!r.ok) {
      const cacheableReasons: SidecarFailReason[] = [
        "no_match",
        "ambiguous",
        "not_permitted",
        "not_found",
        "too_large",
        "bad_format",
        "not_drive",
      ];
      if (key !== null && cacheableReasons.includes(r.reason)) {
        this.sidecarCache.set(key, null);
      }

      switch (r.reason) {
        case "ambiguous":
          this.store?.flashToast("Có nhiều file trùng tên – bấm Nhập để chọn");
          break;
        case "not_permitted":
          this.store?.flashToast("Không có quyền tải phụ đề – bấm Nhập để chọn file");
          break;
        case "not_found":
          this.store?.flashToast("Không tìm thấy file phụ đề – bấm Nhập");
          break;
        case "too_large":
          this.store?.flashToast("File phụ đề quá lớn (> 1MB)");
          break;
        case "bad_format":
          this.store?.flashToast("File phụ đề không hợp lệ – bấm Nhập");
          break;
        case "network":
        case "timeout":
          this.store?.flashToast("Không tải được phụ đề (mạng) – bấm Nhập");
          break;
        default:
          break;
      }
      return;
    }

    if (key !== null) {
      this.sidecarCache.set(key, {
        mode: r.mode,
        en: r.en,
        vi: r.vi,
        bi: r.bi,
      });
    }
    if (this.sessionOrigin === "user") return;
    if (gen !== this.generation || scope.signal.aborted) return;
    const built = buildSource(r);
    if (!built) return;
    await this.startImported(built.source, "sidecar", built.toast);
  }

  private startSession(
    video: HTMLVideoElement,
    adapter: SiteAdapter,
    source: SubtitleSource,
    scope: Disposer,
    gen: number,
    origin: "adapter" | "sidecar" | "user" | "asr"
  ): void {
    this.sessionScope?.disposeAll();
    this.sessionScope = null;

    this.sessionOrigin = origin;

    const view = this.ensureView(video, adapter, scope);
    const store = view.store;
    store.setState({
      hasTrack: true,
      trackTitle: source.track.title,
      message: null,
      item: null,
      asrAvailable: this.computeAsrAvailable(),
    });
    void this.loadSavedOffset(source.track.trackKey);

    const sessionScope = (this.sessionScope = scope.child());
    const session = new Session(video, source, store, view.native, {
      port: this.getPort(),
      settings: this.settings,
      getOffset: () => this.offset,
      onSourceChanged:
        adapter.rebuildOnSourceChange === false
          ? undefined
          : () => {
              log("video đổi nguồn → dựng lại session");
              if (gen === this.generation) this.onVideo(video);
            },
    });
    this.session = session;
    sessionScope.add(() => {
      session.dispose();
      if (this.session === session) {
        this.session = null;
        this.sessionOrigin = null;
      }
      if (this.sessionScope === sessionScope) this.sessionScope = null;
    });
    if (view.native.isActive) view.native.enable([...session.getItems()], store.getState().mode);

    session
      .start()
      .then((n) => {
        if (gen !== this.generation) return;
        log(`session ${source.track.trackKey}: ${n} cue`);
        if (n === 0 && origin === "adapter") {
          // Giải phóng session rỗng (0/0 câu) để nếu nguồn phụ đề thật nạp muộn vẫn có thể thử lại
          if (this.session === session) {
            this.sessionScope?.disposeAll();
            this.sessionScope = null;
            this.session = null;
            this.sessionOrigin = null;
          }
          store.setState({
            hasTrack: false,
            item: null,
            message: "Không đọc được phụ đề của video này",
            asrAvailable: this.computeAsrAvailable(),
          });
        } else if (n === 0 && origin !== "asr") {
          store.setState({ message: "Không đọc được phụ đề của video này" });
        } else if (n > 0) {
          this.updateNativeCaptions();
        }
      })
      .catch((err) => {
        if (import.meta.env.DEV) console.warn("[SubTrans] session lỗi:", err);
      });
  }
}

// Chỉ chạy khi có DOM (an toàn với môi trường test)
if (typeof document !== "undefined" && typeof chrome !== "undefined" && chrome.runtime?.id) {
  const g = globalThis as unknown as { __subtransContent?: { dispose(): void } };
  try {
    g.__subtransContent?.dispose();
  } catch {
    /* bản cũ thuộc context đã mất */
  }
  const controller = new ContentController();
  g.__subtransContent = controller;
  void controller.init().catch((err) => {
    if (import.meta.env.DEV) console.warn("[SubTrans] content init lỗi:", err);
  });

  if (typeof window !== "undefined") {
    initDriveTopFrame(window, document);
  }
}

export {};
