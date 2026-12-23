import {
  ALLOWED_MATERIAL_EXTENSIONS,
  ALLOWED_MATERIAL_MIME_PREFIXES,
  DANGEROUS_EXTENSIONS,
} from "../config/constants";

const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";

const PERSIAN_TRANSLIT_MAP: Record<string, string> = {
  آ: "a",
  ا: "a",
  أ: "a",
  إ: "e",
  ب: "b",
  پ: "p",
  ت: "t",
  ث: "s",
  ج: "j",
  چ: "ch",
  ح: "h",
  خ: "kh",
  د: "d",
  ذ: "z",
  ر: "r",
  ز: "z",
  ژ: "zh",
  س: "s",
  ش: "sh",
  ص: "s",
  ض: "z",
  ط: "t",
  ظ: "z",
  ع: "a",
  غ: "gh",
  ف: "f",
  ق: "gh",
  ک: "k",
  ك: "k",
  گ: "g",
  ل: "l",
  م: "m",
  ن: "n",
  و: "v",
  ه: "h",
  ة: "h",
  ی: "y",
  ي: "y",
  ئ: "y",
  ء: "",
};

/**
 * Convert Persian/Arabic-Indic digits to ASCII digits and normalize Arabic letter variants.
 */
export function normalizePersianText(input: string): string {
  let out = "";
  for (const ch of input) {
    const pIdx = PERSIAN_DIGITS.indexOf(ch);
    if (pIdx !== -1) {
      out += String(pIdx);
      continue;
    }
    const aIdx = ARABIC_DIGITS.indexOf(ch);
    if (aIdx !== -1) {
      out += String(aIdx);
      continue;
    }
    if (ch === "ي" || ch === "ى") {
      out += "ی";
    } else if (ch === "ك" || ch === "ڪ") {
      out += "ک";
    } else if (ch === "ګ") {
      out += "گ";
    } else if (ch === "ة") {
      out += "ه";
    } else if (ch === "\u200c" || ch === "\u200f" || ch === "\u200e") {
      out += " ";
    } else {
      out += ch;
    }
  }
  return out
    .replace(/[\u064b-\u065f\u0670]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strip ZWNJ and surrounding punctuation/whitespace to check exact natural triggers cleanly.
 */
export function normalizeExactTriggerText(input: string): string {
  return normalizePersianText(input.replace(/[\u200c\u200d\u200e\u200f]/g, ""))
    .replace(/^[!؟?.,،؛:\-()[\]«»"'`\s]+|[!؟?.,،؛:\-()[\]«»"'`\s]+$/g, "")
    .trim()
    .toLowerCase();
}

export function isStartTriggerWord(rawText: string): boolean {
  const cleaned = normalizeExactTriggerText(rawText);
  return cleaned === "گومبا";
}

export function isCancelTriggerWord(rawText: string): boolean {
  const cleaned = normalizeExactTriggerText(rawText);
  return cleaned === "لغو" || cleaned === "انصراف" || cleaned === "کنسل";
}

export function isBackTriggerWord(rawText: string): boolean {
  const cleaned = normalizeExactTriggerText(rawText);
  return cleaned === "بازگشت" || cleaned === "برگشت" || cleaned === "قبلی";
}

/**
 * Parse flexible time strings such as "10:30", "۱۰:۳۰", "10.30", "10-30", "ساعت ۸ و نیم", "14".
 */
export function parseFlexibleTime(
  rawText: string,
): { ok: true; hhmm: string; minutesOfDay: number } | { ok: false; reasonFa: string } {
  const norm = normalizePersianText(rawText)
    .replace(/^ساعت\s*/g, "")
    .replace(/نیم/g, "30")
    .trim();

  if (!norm) {
    return {
      ok: false,
      reasonFa: "❌ زمان وارد نشده است. لطفاً ساعتی مثل «۱۰:۳۰» یا «10:30» وارد کنید.",
    };
  }

  // Matches "10:30", "10.30", "10-30", "10،30", "10 30", optionally with صبح/ظهر/عصر/شب
  const match = norm.match(
    /^(\d{1,2})\s*(?:[:.\-،\s]|و)\s*(\d{1,2})\s*(صبح|ظهر|عصر|شب|بعدازظهر|بعد از ظهر)?$/,
  );
  if (match) {
    let hour = Number.parseInt(match[1], 10);
    const minute = Number.parseInt(match[2], 10);
    const mer = match[3];
    if (mer && (mer === "عصر" || mer === "شب" || mer.includes("بعد")) && hour < 12) {
      hour += 12;
    } else if (mer === "ظهر" && hour < 11) {
      hour += 12;
    }
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return {
        ok: false,
        reasonFa: "❌ ساعت یا دقیقه معتبر نیست (ساعت باید بین ۰ تا ۲۳ و دقیقه بین ۰ تا ۵۹ باشد). مثال: «۱۰:۳۰».",
      };
    }
    const hhmm = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    return { ok: true, hhmm, minutesOfDay: hour * 60 + minute };
  }

  // Single hour like "8" or "۱۰" or "۸ صبح" or "۴ عصر"
  const hourOnly = norm.match(/^(\d{1,2})\s*(صبح|ظهر|عصر|شب|بعدازظهر|بعد از ظهر)?$/);
  if (hourOnly) {
    let hour = Number.parseInt(hourOnly[1], 10);
    const mer = hourOnly[2];
    if (mer && (mer === "عصر" || mer === "شب" || mer.includes("بعد")) && hour < 12) {
      hour += 12;
    } else if (mer === "ظهر" && hour < 11) {
      hour += 12;
    }
    if (hour < 0 || hour > 23) {
      return {
        ok: false,
        reasonFa: "❌ ساعت باید بین ۰ تا ۲۳ باشد. مثال: «۰۸:۰۰» یا «۱۰:۳۰».",
      };
    }
    const hhmm = `${String(hour).padStart(2, "0")}:00`;
    return { ok: true, hhmm, minutesOfDay: hour * 60 };
  }

  return {
    ok: false,
    reasonFa: "❌ فرمت ساعت متوجه نشدم. لطفاً مثل «۱۰:۳۰»، «10:30» یا «10.30» بنویسید.",
  };
}

export function normalizeLookupKey(input: string): string {
  return normalizePersianText(input)
    .toLowerCase()
    .replace(/^(دکتر|استاد|مهندس|خانم|آقای|سرکار|جناب)\s+/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function transliteratePersian(input: string): string {
  const normalized = normalizePersianText(input).toLowerCase();
  let out = "";
  for (const ch of normalized) {
    if (ch in PERSIAN_TRANSLIT_MAP) {
      out += PERSIAN_TRANSLIT_MAP[ch];
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Convert an arbitrary Persian/English label into a safe GitHub directory slug.
 */
export function toSafeSlug(input: string, fallback = "general"): string {
  const translit = transliteratePersian(input)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return translit || fallback;
}

/**
 * Sanitize an untrusted filename while preserving a validated extension.
 */
export function sanitizeFilename(rawName: string, fallbackExt = ""): string {
  const baseOnly = (rawName.split(/[/\\]/).pop() ?? "file").replace(/[/\\]+/g, "_");
  const lastDot = baseOnly.lastIndexOf(".");
  let stem = lastDot > 0 ? baseOnly.slice(0, lastDot) : baseOnly;
  let ext = lastDot > 0 ? baseOnly.slice(lastDot).toLowerCase() : fallbackExt.toLowerCase();

  ext = ext.replace(/[^.a-z0-9]/g, "");
  stem = transliteratePersian(stem)
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);

  if (!stem) stem = "material";
  if (ext && !ext.startsWith(".")) ext = `.${ext}`;
  return `${stem}${ext}`;
}

export function getFileExtension(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? "";
  const idx = base.lastIndexOf(".");
  if (idx <= 0) return "";
  return base.slice(idx).toLowerCase();
}

export function validateUploadMetadata(params: {
  filename: string;
  mimeType?: string | null;
  fileSize?: number | null;
  maxBytes: number;
}): { ok: true; ext: string } | { ok: false; reasonFa: string; code: string } {
  const ext = getFileExtension(params.filename);
  if (ext && DANGEROUS_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      code: "dangerous_extension",
      reasonFa: `❌ ارسال فایل با پسوند «${ext}» به دلایل امنیتی مجاز نیست.`,
    };
  }

  if (ext && !ALLOWED_MATERIAL_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      code: "unsupported_extension",
      reasonFa: `❌ پسوند فایل «${ext}» در فهرست فرمت‌های آموزشی پشتیبانی‌شده نیست.\nفرمت‌های مجاز: PDF، تصاویر (JPG/PNG/WEBP)، Word، PowerPoint، Excel، متن و EPUB.`,
    };
  }

  if (params.mimeType) {
    const lowerMime = params.mimeType.toLowerCase().split(";")[0].trim();
    const mimeAllowed =
      lowerMime === "application/octet-stream"
        ? Boolean(ext && ALLOWED_MATERIAL_EXTENSIONS.has(ext))
        : ALLOWED_MATERIAL_MIME_PREFIXES.some((prefix) => lowerMime.startsWith(prefix));
    if (!mimeAllowed) {
      return {
        ok: false,
        code: "unsupported_mime",
        reasonFa: `❌ نوع فایل (${lowerMime}) در فهرست فرمت‌های مجاز آموزشی پشتیبانی نمی‌شود.`,
      };
    }
  }

  if (typeof params.fileSize === "number" && params.fileSize > params.maxBytes) {
    const sizeMb = toPersianDigits((params.fileSize / (1024 * 1024)).toFixed(1));
    const maxMb = toPersianDigits((params.maxBytes / (1024 * 1024)).toFixed(0));
    return {
      ok: false,
      code: "file_too_large",
      reasonFa: `❌ حجم فایل (${sizeMb} مگابایت) از سقف مجاز دانلود تلگرام برای ربات‌ها (${maxMb} مگابایت) بیشتر است.\nلطفاً فایل را فشرده کنید یا به بخش‌های کوچک‌تر تقسیم نمایید.`,
    };
  }

  return { ok: true, ext };
}

export function isSafeRepoPathSegment(segment: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(segment);
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function toPersianDigits(input: string | number): string {
  return String(input).replace(/\d/g, (d) => PERSIAN_DIGITS[Number(d)] ?? d);
}
