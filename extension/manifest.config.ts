import { defineManifest } from "@crxjs/vite-plugin";
import pkg from "./package.json";

export default defineManifest({
  manifest_version: 3,
  name: "SubTrans – Phụ đề song ngữ",
  version: pkg.version,
  minimum_chrome_version: "116",
  permissions: [
    "storage",
    "unlimitedStorage",
    "declarativeNetRequest",
    "declarativeNetRequestWithHostAccess",
    "offscreen",
    "tabCapture",
    "activeTab"
  ],
  host_permissions: [
    "https://translate.googleapis.com/*",
    "https://generativelanguage.googleapis.com/*",
    "https://speech.platform.bing.com/*",
    "https://api.groq.com/*",
    "https://huggingface.co/*",
    "<all_urls>"
  ],
  content_security_policy: {
    extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"
  },
  web_accessible_resources: [
    {
      resources: ["src/asr/host.html", "ort/*"],
      matches: ["<all_urls>"]
    }
  ],
  background: {
    service_worker: "src/background/index.ts",
    type: "module"
  },
  content_scripts: [
    {
      matches: [
        "https://*.youtube.com/*",
        "https://youtube.googleapis.com/*",
        "https://*.youtube-nocookie.com/*",
        "https://drive.google.com/*"
      ],
      js: ["src/content/yt-hook.ts"],
      run_at: "document_start",
      world: "MAIN",
      all_frames: true
    },
    {
      matches: ["https://*.udemy.com/*"],
      js: ["src/content/udemy-hook.ts"],
      run_at: "document_start",
      world: "MAIN",
      all_frames: true
    },
    {
      matches: ["<all_urls>"],
      js: ["src/content/index.ts"],
      run_at: "document_idle",
      all_frames: true
    }
  ],
  action: {
    default_popup: "src/popup/index.html",
    default_icon: {
      "16": "icons/icon-16.png",
      "32": "icons/icon-32.png",
      "48": "icons/icon-48.png",
      "128": "icons/icon-128.png"
    }
  },
  options_page: "src/options/index.html",
  icons: {
    "16": "icons/icon-16.png",
    "32": "icons/icon-32.png",
    "48": "icons/icon-48.png",
    "128": "icons/icon-128.png"
  }
});
