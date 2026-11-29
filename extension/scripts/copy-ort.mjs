// Copy các file runtime WASM/MJS cần thiết của onnxruntime-web (đi kèm @huggingface/transformers)
// vào public/ort/ trước khi build/dev. Chỉ copy khi file chưa tồn tại hoặc khác kích thước.
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(rootDir, "node_modules", "@huggingface", "transformers", "dist");
const destDir = join(rootDir, "public", "ort");

const REQUIRED_FILES = [
  "ort-wasm-simd-threaded.jsep.mjs",
  "ort-wasm-simd-threaded.jsep.wasm",
];

mkdirSync(destDir, { recursive: true });

for (const name of REQUIRED_FILES) {
  const from = join(srcDir, name);
  const to = join(destDir, name);
  if (!existsSync(from)) {
    console.error(`[copy-ort] LỖI: Không tìm thấy ${from}. Hãy chạy pnpm install trước.`);
    process.exit(1);
  }
  const srcSize = statSync(from).size;
  const dstSize = existsSync(to) ? statSync(to).size : -1;
  if (srcSize !== dstSize) {
    copyFileSync(from, to);
    console.log(`[copy-ort] Đã chép ${name} (${(srcSize / 1024 / 1024).toFixed(2)} MB)`);
  }
}
