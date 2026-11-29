/**
 * SubTrans Extension — Bộ lọc ảo giác Whisper & Khử trùng từ ở biên chồng lấp (đa ngôn ngữ)
 */

const SOUND_TAG_RE = /^[\s♪♫♬♩*#\-–—_.,!?;:'"()[\]{}]+$/;
const BRACKET_ONLY_RE = /^\s*(?:\[[^\]]{1,60}\]|\([^)]{1,60}\)|【[^】]{1,60}】|（[^）]{1,60}）)\s*$/;

/** Các câu ảo giác kinh điển của Whisper khi gặp tiếng nhạc nền / khoảng lặng (đa ngôn ngữ) */
const HALLUCINATION_PATTERNS: readonly RegExp[] = [
  /^thank\s+you(?:\s+very\s+much|\s+for\s+watching|\s+so\s+much)?[.!]*$/i,
  /^thanks\s+for\s+watching[.!]*$/i,
  /^please\s+(?:like\s+and\s+)?subscribe[.!]*$/i,
  /^subtitles?\s+by\b/i,
  /\bamara\.org\b/i,
  /^mbc\s*뉴스/i,
  /^시청해\s*주셔서\s*감사합니다[.!]*$/,
  /^ご視聴ありがとうございました[。！!]*$/,
  /^チャンネル登録(?:よろしく)?お願いいたします[。！!]*$/,
  /^(?:字幕(?:提供|制作|由)|谢谢观看|感謝觀看|请不吝点赞)/,
  /^(?:hãy\s+đăng\s+ký\s+kênh|cảm\s+ơn\s+các\s+bạn\s+đã\s+xem)/i,
  /^you$/i,
];

/** Kiểm tra chuỗi có phải tiếng lặp vô nghĩa (vd: "the the the the", "啊啊啊啊啊啊") */
export function isRepetitiveGibberish(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return true;

  // Lặp 1 ký tự liên tiếp >= 8 lần (trừ dấu ba chấm)
  if (/(.)\1{7,}/u.test(cleaned.replace(/\./g, ""))) {
    return true;
  }

  // Lặp cùng 1 từ >= 4 lần liên tiếp
  const words = cleaned
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (words.length >= 4) {
    let run = 1;
    for (let i = 1; i < words.length; i++) {
      if (words[i] === words[i - 1]) {
        run++;
        if (run >= 4) return true;
      } else {
        run = 1;
      }
    }
  }
  return false;
}

/**
 * Trả về true nếu văn bản nhận dạng là rác/ảo giác cần loại bỏ.
 * @param text Văn bản Whisper/Cloud trả về
 * @param rms Năng lượng RMS của đoạn âm thanh (mặc định 0.05)
 * @param prevText Văn bản của đoạn ngay trước đó (để chặn lặp nguyên câu khi im lặng)
 */
export function isAsrHallucination(
  text: string,
  rms = 0.05,
  prevText = ""
): boolean {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return true;
  if (SOUND_TAG_RE.test(trimmed)) return true;
  if (BRACKET_ONLY_RE.test(trimmed)) return true;
  if (isRepetitiveGibberish(trimmed)) return true;

  for (const re of HALLUCINATION_PATTERNS) {
    if (re.test(trimmed)) {
      // Với câu ngắn kiểu "Thank you.", nếu âm lượng thật sự có người nói to rõ (rms >= 0.025) thì giữ cho cụm có nghĩa,
      // trừ các watermark phụ đề như Amara / Subtitles by / cảm ơn đã xem video
      if (rms < 0.02 || /watch|subscribe|amara|subtitle|시청|視聴|字幕|xem/i.test(trimmed)) {
        return true;
      }
    }
  }

  // Lặp y hệt câu ngay trước khi năng lượng âm thanh rất nhỏ
  if (
    prevText &&
    rms < 0.018 &&
    normalizeCompareToken(trimmed) === normalizeCompareToken(prevText)
  ) {
    return true;
  }

  return false;
}

function normalizeCompareToken(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .trim();
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * Loại bỏ phần từ bị lặp ở biên khi Segmenter cắt chồng lấp 0.35s giữa hai segment liên tiếp.
 * Hỗ trợ cả ngôn ngữ tách từ bằng khoảng trắng (Anh, Pháp, Đức, Nga, Việt...) tối đa 5 từ,
 * lẫn ngôn ngữ CJK không khoảng trắng (Trung, Nhật, Hàn) tối đa 8 ký tự.
 */
export function dedupeBoundaryOverlap(prevText: string, nextText: string, maxWords = 5): string {
  const prev = prevText.trim();
  const next = nextText.trim();
  if (!prev || !next) return next;

  // 1. Nhánh CJK (Trung / Nhật / Hàn — không dùng khoảng trắng)
  if (CJK_RE.test(prev) && CJK_RE.test(next) && !next.includes(" ")) {
    const cleanPrev = prev.replace(/[^\p{L}\p{N}]/gu, "");
    // Ánh xạ vị trí ký tự chữ/số trong `next` về chỉ số chuỗi gốc để cắt sạch cả dấu câu đi kèm
    const nextChars: Array<{ norm: string; endIndex: number }> = [];
    const charRe = /[\p{L}\p{N}]/gu;
    let m: RegExpExecArray | null;
    while ((m = charRe.exec(next)) !== null) {
      nextChars.push({ norm: m[0], endIndex: m.index + m[0].length });
    }
    const maxK = Math.min(8, cleanPrev.length, nextChars.length);
    for (let k = maxK; k >= 2; k--) {
      const suffix = cleanPrev.slice(cleanPrev.length - k);
      const prefix = nextChars
        .slice(0, k)
        .map((c) => c.norm)
        .join("");
      if (suffix === prefix) {
        const cutPos = nextChars[k - 1].endIndex;
        return next
          .slice(cutPos)
          .replace(/^[\s.,!?;:，。！？；：、]+/u, "")
          .trim();
      }
    }
    return next;
  }

  // 2. Nhánh ngôn ngữ có khoảng trắng (Anh, Pháp, Tây Ban Nha, Nga...)
  const prevWords = prev.split(/\s+/).filter(Boolean);
  const nextTokens: Array<{ raw: string; norm: string; afterEnd: number }> = [];
  const tokenRe = /\S+/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokenRe.exec(next)) !== null) {
    const norm = normalizeCompareToken(tm[0]);
    if (norm) {
      nextTokens.push({
        raw: tm[0],
        norm,
        afterEnd: tm.index + tm[0].length,
      });
    }
  }

  const prevNorms = prevWords.map(normalizeCompareToken).filter(Boolean);
  if (prevNorms.length === 0 || nextTokens.length === 0) return next;

  const limit = Math.min(maxWords, prevNorms.length, nextTokens.length);
  for (let k = limit; k >= 1; k--) {
    let matched = true;
    for (let i = 0; i < k; i++) {
      if (prevNorms[prevNorms.length - k + i] !== nextTokens[i].norm) {
        matched = false;
        break;
      }
    }
    if (matched) {
      // Nếu chỉ trùng 1 từ siêu ngắn 1 ký tự ("a", "I") thì chỉ cắt khi từ đó đứng sát biên thật sự
      const cutAt = nextTokens[k - 1].afterEnd;
      return next
        .slice(cutAt)
        .replace(/^[\s.,!?;:]+/, "")
        .trim();
    }
  }

  return next;
}
