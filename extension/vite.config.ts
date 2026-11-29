import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { crx } from "@crxjs/vite-plugin";
import manifest from "./manifest.config";

export default defineConfig({
  plugins: [
    react(),
    crx({ manifest })
  ],
  worker: {
    format: "es"
  },
  build: {
    target: "esnext",
    modulePreload: false,
    rollupOptions: {
      input: {
        offscreen: "src/offscreen/tts.html",
        asrHost: "src/asr/host.html"
      }
    }
  }
});
