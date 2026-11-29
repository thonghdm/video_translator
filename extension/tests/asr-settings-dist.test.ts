import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  sanitizeSettings,
  type Settings,
} from "../src/shared/settings";
import { useSettings, type UseSettingsResult } from "../src/shared/useSettings";
import {
  AsrSettingsSection,
  clearDownloadedWhisperModels,
} from "../src/shared/AsrSettingsSection";
import { verifyContentNoHeavyAsr } from "../scripts/verify-dist.mjs";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("ASR Settings, Storage Isolation & Dist Guard", () => {
  let store: Record<string, unknown> = {};

  beforeEach(() => {
    store = {};
    const listeners = new Set<(c: Record<string, unknown>, area: string) => void>();
    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async (keys: string | string[]) => {
            const arr = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(
              arr.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])
            );
          }),
          set: vi.fn(async (items: Record<string, unknown>) => {
            const changes: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(items)) {
              changes[k] = { oldValue: store[k], newValue: v };
              store[k] = structuredClone(v);
            }
            queueMicrotask(() => listeners.forEach((l) => l(changes, "local")));
          }),
          remove: vi.fn(async () => {}),
        },
        onChanged: {
          addListener: (l: (c: Record<string, unknown>, area: string) => void) => listeners.add(l),
          removeListener: (l: (c: Record<string, unknown>, area: string) => void) =>
            listeners.delete(l),
        },
      },
      runtime: {
        sendMessage: vi.fn(async () => ({ ok: true, latencyMs: 85 })),
      },
    };
  });

  it("DEFAULT_SETTINGS.asr có cấu hình mặc định chuẩn đa ngôn ngữ và không tự tải model", () => {
    expect(DEFAULT_SETTINGS.asr.enabled).toBe(true);
    expect(DEFAULT_SETTINGS.asr.provider).toBe("auto");
    expect(DEFAULT_SETTINGS.asr.captureMode).toBe("auto");
    expect(DEFAULT_SETTINGS.asr.sourceLang).toBe("auto");
    expect(DEFAULT_SETTINGS.asr.groqApiKey).toBe("");
    expect(DEFAULT_SETTINGS.asr.modelConsentAccepted).toBe(false);
  });

  it("blob cũ thiếu khóa asr vẫn merge đầy đủ và sanitize enum lạ", async () => {
    store.settings = { mode: "google", asr: { provider: "invalid", sourceLang: "mars" } };
    const loaded = await loadSettings();
    expect(loaded.asr.provider).toBe("auto");
    expect(loaded.asr.sourceLang).toBe("auto");
    expect(loaded.asr.enabled).toBe(true);

    const sanitized = sanitizeSettings({
      ...DEFAULT_SETTINGS,
      asr: {
        ...DEFAULT_SETTINGS.asr,
        captureMode: "bad" as unknown as Settings["asr"]["captureMode"],
        localModel: "huge" as unknown as Settings["asr"]["localModel"],
      },
    });
    expect(sanitized.asr.captureMode).toBe("auto");
    expect(sanitized.asr.localModel).toBe("auto");
  });

  it("groqApiKey lưu tách riêng khỏi blob settings và bị ẩn với content script (includeApiKey: false)", async () => {
    await saveSettings({
      asr: {
        ...DEFAULT_SETTINGS.asr,
        groqApiKey: "  gsk_secret_123456  ",
        sourceLang: "ja",
      },
    });

    expect(store.groqApiKey).toBe("gsk_secret_123456");
    expect((store.settings as Settings).asr.groqApiKey).toBe("");
    expect((store.settings as Settings).asr.sourceLang).toBe("ja");

    const forPopup = await loadSettings({ includeApiKey: true });
    expect(forPopup.asr.groqApiKey).toBe("gsk_secret_123456");

    const forContent = await loadSettings({ includeApiKey: false });
    expect(forContent.asr.groqApiKey).toBe("");
    expect(forContent.asr.sourceLang).toBe("ja");
  });

  it("useSettings.resetDefaults(true) giữ nguyên cả groqApiKey", async () => {
    await saveSettings({
      asr: { ...DEFAULT_SETTINGS.asr, groqApiKey: "gsk_keep_me", sourceLang: "zh" },
    });

    const ref: { current: UseSettingsResult | null } = { current: null };
    function Probe() {
      ref.current = useSettings();
      return null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    await act(async () => new Promise((r) => setTimeout(r, 15)));

    expect(ref.current!.settings.asr.groqApiKey).toBe("gsk_keep_me");
    await act(async () => {
      await ref.current!.resetDefaults(true);
    });

    expect(ref.current!.settings.asr.sourceLang).toBe("auto");
    expect(ref.current!.settings.asr.groqApiKey).toBe("gsk_keep_me");
    await act(async () => root.unmount());
    host.remove();
  });

  it("verifyContentNoHeavyAsr bắt chính xác chuỗi onnxruntime / InferenceSession nếu rò rỉ vào content bundle", () => {
    expect(() => verifyContentNoHeavyAsr("const x = 1 + 2;", "assets/index.js")).not.toThrow();
    expect(() =>
      verifyContentNoHeavyAsr('import "onnxruntime-web";', "assets/index.js")
    ).toThrow(/onnxruntime/);
    expect(() =>
      verifyContentNoHeavyAsr("new InferenceSession()", "assets/chunk.js")
    ).toThrow(/InferenceSession/);
  });

  it("nút 'Xóa model đã tải' xóa đúng kho Cache API của Whisper và đặt lại modelConsentAccepted", async () => {
    const existingCaches = new Set(["transformers-cache-v1", "unrelated-site-cache"]);
    (globalThis as unknown as { caches: unknown }).caches = {
      keys: vi.fn(async () => Array.from(existingCaches)),
      delete: vi.fn(async (name: string) => existingCaches.delete(name)),
    };

    const deleted = await clearDownloadedWhisperModels();
    expect(deleted).toBe(1);
    expect(existingCaches.has("transformers-cache-v1")).toBe(false);
    expect(existingCaches.has("unrelated-site-cache")).toBe(true);

    // Kiểm tra giao diện AsrSettingsSection
    existingCaches.add("onnx-whisper-base");
    const onChange = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () =>
      root.render(
        createElement(AsrSettingsSection, {
          asr: { ...DEFAULT_SETTINGS.asr, modelConsentAccepted: true },
          onChange,
        })
      )
    );

    const btn = host.querySelector('[data-testid="st-clear-whisper-models"]') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    await act(async () => {
      btn.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ modelConsentAccepted: false })
    );
    expect(host.textContent).toContain("Đã xóa bộ nhớ đệm model Whisper");
    await act(async () => root.unmount());
    host.remove();
    delete (globalThis as unknown as { caches?: unknown }).caches;
  });
});
