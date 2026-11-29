/**
 * SubTrans Extension — Giao diện adapter theo trang (PLAN 4.3 & Phase 10 ASR)
 */
import type { Cue, SubtitleItem, TrackRef } from "../../shared/types";

export interface SubtitleSource {
  readonly track: TrackRef;
  /** Độ trễ cho phép khi hiển thị phụ đề trực tiếp (ASR): nếu không có cue khớp `t` thì tra `t - liveLagSec` */
  readonly liveLagSec?: number;
  /** Toàn bộ cue lấy được (rỗng nếu không lấy được) */
  load(): Promise<Cue[]>;
  /** Dành cho nguồn đã có sẵn bản dịch (ví dụ: file song ngữ nhập vào) */
  getInitialItems?(): SubtitleItem[];
  /** Track tải thêm cue (player HLS/DASH nạp dần hoặc ASR trực tiếp). Trả về hàm hủy đăng ký. */
  onCuesChanged?(cb: (cues: Cue[]) => void): () => void;
  /** Thông báo khi ASR tự động phát hiện ngôn ngữ nói thật của video */
  onLangDetected?(cb: (lang: string) => void): () => void;
  dispose(): void;
}

export interface SiteAdapter {
  readonly name: string;
  /**
   * Có dựng lại session khi thẻ <video> phát "loadstart" (đổi nguồn) không. Mặc định true.
   * YouTube = false: quảng cáo và đổi video dùng CÙNG thẻ <video>; đổi video bắt bằng điều hướng SPA.
   */
  readonly rebuildOnSourceChange?: boolean;
  matches(location: Location): boolean;
  /** null = dùng chế độ fixed (đồng bộ theo rect của video) */
  getOverlayContainer(video: HTMLVideoElement): HTMLElement | null;
  listSources(video: HTMLVideoElement): Promise<SubtitleSource[]>;
  isAdPlaying?(): boolean;
  onNavigate?(cb: () => void): () => void;
}
