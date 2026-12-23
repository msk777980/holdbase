export const DEFAULT_REMINDER_OFFSETS_MINUTES = [4320, 1440] as const; // 72h, 24h

export const DEFAULT_MAX_TELEGRAM_DOWNLOAD_BYTES = 20 * 1024 * 1024; // 20 MB Telegram Bot API getFile limit

export const ALLOWED_MATERIAL_EXTENSIONS = new Set([
  ".pdf",
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".heic",
  ".doc",
  ".docx",
  ".ppt",
  ".pptx",
  ".xls",
  ".xlsx",
  ".odt",
  ".odp",
  ".ods",
  ".txt",
  ".md",
  ".csv",
  ".rtf",
  ".epub",
]);

export const ALLOWED_MATERIAL_MIME_PREFIXES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.",
  "application/vnd.ms-powerpoint",
  "application/vnd.ms-excel",
  "application/vnd.oasis.opendocument.",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/rtf",
  "text/rtf",
  "application/epub+zip",
];

export const DANGEROUS_EXTENSIONS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".psm1",
  ".vbs",
  ".vbe",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".jsx",
  ".tsx",
  ".msi",
  ".dll",
  ".so",
  ".dylib",
  ".scr",
  ".pif",
  ".com",
  ".jar",
  ".apk",
  ".ipa",
  ".dmg",
  ".iso",
  ".php",
  ".py",
  ".rb",
  ".pl",
  ".html",
  ".htm",
  ".svg",
  ".xhtml",
]);

export interface MaterialCategory {
  slug: string;
  labelFa: string;
  keywords: string[];
}

export const MATERIAL_CATEGORIES: MaterialCategory[] = [
  {
    slug: "notes",
    labelFa: "جزوه",
    keywords: ["جزوه", "دستنویس", "دست نویس", "یادداشت", "نوت", "note", "notes", "handout"],
  },
  {
    slug: "slides",
    labelFa: "اسلاید",
    keywords: ["اسلاید", "پاورپوینت", "پاور", "ارائه", "slide", "slides", "ppt", "pptx"],
  },
  {
    slug: "exercises",
    labelFa: "تمرین",
    keywords: ["تمرین", "تکلیف", "پروژه", "کاربرگ", "exercise", "homework", "assignment", "hw"],
  },
  {
    slug: "exams",
    labelFa: "نمونه سوال و آزمون",
    keywords: ["نمونه سوال", "سوال", "امتحان", "آزمون", "میانترم", "پایانترم", "کوییز", "exam", "quiz", "sample"],
  },
  {
    slug: "references",
    labelFa: "کتاب و منبع",
    keywords: ["کتاب", "رفرنس", "منبع", "مقاله", "book", "reference", "paper"],
  },
  {
    slug: "syllabus",
    labelFa: "طرح درس و سیلابس",
    keywords: ["سیلابس", "طرح درس", "سرفصل", "syllabus"],
  },
  {
    slug: "general",
    labelFa: "عمومی",
    keywords: ["عمومی", "متفرقه", "general", "other"],
  },
];

export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX_USER_REQUESTS = 25;
export const RATE_LIMIT_MAX_UPLOAD_REQUESTS = 8;
export const CONVERSATION_STATE_TTL_MS = 15 * 60_000;
export const CALLBACK_REPLAY_WINDOW_SECONDS = 300;
