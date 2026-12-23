import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_TELEGRAM_BYTES = 20 * 1024 * 1024;

export const ALLOWED_EXTENSIONS = new Set([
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

export const DANGEROUS_EXTENSIONS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".sh",
  ".bash",
  ".ps1",
  ".vbs",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".msi",
  ".dll",
  ".so",
  ".scr",
  ".jar",
  ".apk",
  ".dmg",
  ".iso",
  ".php",
  ".py",
  ".html",
  ".htm",
  ".svg",
]);

const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";

const PERSIAN_TRANSLIT = {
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

export function normalizeDigitsAndLetters(input) {
  let out = "";
  for (const ch of String(input ?? "")) {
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
    if (ch === "ي" || ch === "ى") out += "ی";
    else if (ch === "ك") out += "ک";
    else if (ch === "\u200c" || ch === "\u200f" || ch === "\u200e") out += " ";
    else out += ch;
  }
  return out;
}

export function transliterate(input) {
  const norm = normalizeDigitsAndLetters(input).toLowerCase();
  let out = "";
  for (const ch of norm) {
    out += PERSIAN_TRANSLIT[ch] ?? ch;
  }
  return out;
}

export function isSafeSegment(seg) {
  return typeof seg === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(seg);
}

export function sanitizeFilename(rawName, fallbackExt = "") {
  const baseOnly = (String(rawName || "material").split(/[/\\]/).pop() || "material").replace(/[/\\]+/g, "_");
  const dotIdx = baseOnly.lastIndexOf(".");
  let stem = dotIdx > 0 ? baseOnly.slice(0, dotIdx) : baseOnly;
  let ext = dotIdx > 0 ? baseOnly.slice(dotIdx).toLowerCase() : String(fallbackExt || "").toLowerCase();

  ext = ext.replace(/[^.a-z0-9]/g, "");
  stem = transliterate(stem)
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);

  if (!stem) stem = "material";
  if (ext && !ext.startsWith(".")) ext = `.${ext}`;
  return `${stem}${ext}`;
}

export function inferExtensionFromFile(originalFilename, telegramFilePath, mimeType) {
  const ext1 = path.posix.extname(String(originalFilename || "")).toLowerCase();
  if (ext1) return ext1;
  const ext2 = path.posix.extname(String(telegramFilePath || "")).toLowerCase();
  if (ext2) return ext2;
  const mimeMap = {
    "application/pdf": ".pdf",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "text/plain": ".txt",
  };
  return mimeMap[String(mimeType || "").toLowerCase()] || "";
}

export function validateBytesAndExtension(buffer, ext) {
  if (!ext || DANGEROUS_EXTENSIONS.has(ext) || !ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported or dangerous file extension: ${ext || "none"}`);
  }
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    throw new Error("Downloaded file is empty.");
  }
  if (buffer.byteLength > MAX_TELEGRAM_BYTES) {
    throw new Error(`File exceeds maximum size of ${MAX_TELEGRAM_BYTES} bytes.`);
  }

  // Reject PE/MZ, ELF, Mach-O, and shebang executables regardless of filename
  if (buffer.byteLength >= 2 && buffer[0] === 0x4d && buffer[1] === 0x5a) {
    throw new Error("Executable binary (MZ/PE) rejected for security.");
  }
  if (buffer.byteLength >= 4 && buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) {
    throw new Error("Executable binary (ELF) rejected for security.");
  }
  if (buffer.subarray(0, 2).toString("utf8") === "#!") {
    throw new Error("Executable script rejected for security.");
  }

  if (ext === ".pdf" && !buffer.subarray(0, 8).toString("ascii").includes("%PDF-")) {
    throw new Error("File extension is .pdf but content does not match PDF signature.");
  }
  if ((ext === ".jpg" || ext === ".jpeg") && !(buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)) {
    throw new Error("File extension is JPEG but content does not match JPEG signature.");
  }
  if (
    ext === ".png" &&
    !(buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)
  ) {
    throw new Error("File extension is .png but content does not match PNG signature.");
  }
  if ([".docx", ".pptx", ".xlsx", ".odt", ".odp", ".ods", ".epub"].includes(ext)) {
    if (!(buffer[0] === 0x50 && buffer[1] === 0x4b)) {
      throw new Error(`File extension ${ext} requires valid ZIP-container signature.`);
    }
  }
  if ([".txt", ".md", ".csv", ".rtf"].includes(ext)) {
    if (buffer.includes(0x00)) {
      throw new Error(`Text file ${ext} contains binary null bytes.`);
    }
  }
}

export function computeSha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

export function buildCollisionSafePath({ repoRoot, courseSlug, categorySlug, sanitizedName, sha256, dateStr }) {
  if (!isSafeSegment(courseSlug) || !isSafeSegment(categorySlug)) {
    throw new Error("Invalid course or category slug (path traversal blocked).");
  }
  const shortHash = sha256.slice(0, 8);
  const ext = path.posix.extname(sanitizedName);
  const stem = ext ? sanitizedName.slice(0, -ext.length) : sanitizedName;
  const relDir = path.posix.join("materials", courseSlug, categorySlug);
  const fullDir = path.resolve(repoRoot, relDir);
  const materialsBase = path.resolve(repoRoot, "materials");
  if (!fullDir.startsWith(materialsBase + path.sep) && fullDir !== materialsBase) {
    throw new Error("Resolved path escapes materials/ directory.");
  }

  let candidateName = `${dateStr}_${shortHash}_${stem}${ext}`;
  let counter = 2;
  while (fs.existsSync(path.join(fullDir, candidateName))) {
    candidateName = `${dateStr}_${shortHash}_${stem}_${counter}${ext}`;
    counter += 1;
  }

  return {
    relDir,
    relPath: path.posix.join(relDir, candidateName),
    fullDir,
    fullPath: path.join(fullDir, candidateName),
    storedFilename: candidateName,
  };
}

export function encodeGitHubBlobUrl(repository, branch, relPath) {
  const encodedPath = relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `https://github.com/${repository}/blob/${branch}/${encodedPath}`;
}

export function escapeHtml(input) {
  return String(input ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function formatJalaliNow(timeZone = "Asia/Tehran") {
  try {
    return new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
      timeZone,
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date());
  } catch {
    return new Date().toISOString();
  }
}

export function signCallbackBody(secret, rawBody, timestampSec = Math.floor(Date.now() / 1000)) {
  const sigHex = crypto.createHmac("sha256", secret).update(`${timestampSec}.${rawBody}`).digest("hex");
  return {
    timestamp: String(timestampSec),
    signature: `sha256=${sigHex}`,
  };
}

export function updateMaterialsReadme(repoRoot, indexData) {
  const lines = [
    "# مخزن جزوه‌ها و منابع درسی (Study Materials)",
    "",
    "این پوشه توسط ربات دستیار آموزشی کلاس به‌صورت خودکار دسته‌بندی و به‌روزرسانی می‌شود.",
    "",
    `- ساختار مسیر: \`materials/<course-slug>/<category-slug>/<date>_<hash>_<filename>\``,
    "- فهرست قابل جستجو: [`materials/index.json`](./index.json)",
    `- آخرین به‌روزرسانی: ${indexData.updated_at ?? "-"}`,
    "",
    "## فهرست فایل‌های ثبت‌شده",
    "",
  ];

  if (!indexData.items || indexData.items.length === 0) {
    lines.push("_هنوز فایلی ثبت نشده است._");
  } else {
    lines.push("| درس | دسته‌بندی | عنوان فایل | ارسال‌کننده | لینک |", "| --- | --- | --- | --- | --- |");
    for (const item of indexData.items) {
      const relFromMaterials = item.github_path.replace(/^materials\//, "./");
      const safeTitle = String(item.title || item.sanitized_filename).replace(/\|/g, "\\|");
      const safeCourse = String(item.course_title || item.course_slug).replace(/\|/g, "\\|");
      const safeCat = String(item.category_label || item.category_slug).replace(/\|/g, "\\|");
      const safeUploader = String(item.uploader_name || "-").replace(/\|/g, "\\|");
      lines.push(`| ${safeCourse} | ${safeCat} | ${safeTitle} | ${safeUploader} | [دریافت](${relFromMaterials}) |`);
    }
  }

  fs.writeFileSync(path.join(repoRoot, "materials", "README.md"), `${lines.join("\n")}\n`, "utf8");
}

async function fetchWithRetry(url, options = {}, retries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
        return res;
      }
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, attempt * 1000));
  }
  throw lastError ?? new Error("Network request failed");
}

async function sendOrEditTelegram(botToken, chatId, statusMessageId, replyToMessageId, htmlText) {
  if (!botToken || !chatId) return false;
  const baseUrl = `https://api.telegram.org/bot${botToken}`;
  if (statusMessageId) {
    try {
      const editRes = await fetchWithRetry(`${baseUrl}/editMessageText`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: statusMessageId,
          text: htmlText,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: false },
        }),
      });
      const editJson = await editRes.json();
      if (editJson.ok) return true;
    } catch {
      // fall back to sendMessage
    }
  }

  try {
    const sendRes = await fetchWithRetry(`${baseUrl}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: "HTML",
        reply_to_message_id: replyToMessageId || undefined,
        link_preview_options: { is_disabled: false },
      }),
    });
    const sendJson = await sendRes.json();
    return Boolean(sendJson.ok);
  } catch {
    return false;
  }
}

async function sendCallback(callbackUrl, callbackSecret, payload) {
  if (!callbackUrl || !callbackSecret) return;
  const rawBody = JSON.stringify(payload);
  const { timestamp, signature } = signCallbackBody(callbackSecret, rawBody);
  const res = await fetchWithRetry(
    callbackUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Callback-Timestamp": timestamp,
        "X-Callback-Signature": signature,
      },
      body: rawBody,
    },
    3,
  );
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Callback failed with HTTP ${res.status}: ${txt}`);
  }
}

function git(repoRoot, args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

function commitAndPushWithRetry({ repoRoot, branch, pathsToAdd, commitMessage }) {
  git(repoRoot, ["config", "user.name", "Study Assistant Bot"]);
  git(repoRoot, ["config", "user.email", "study-assistant-bot@users.noreply.github.com"]);
  git(repoRoot, ["add", ...pathsToAdd]);
  git(repoRoot, ["commit", "-m", commitMessage]);

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      git(repoRoot, ["push", "origin", `HEAD:${branch}`]);
      return git(repoRoot, ["rev-parse", "HEAD"]);
    } catch (err) {
      if (attempt === 3) throw err;
      git(repoRoot, ["pull", "--rebase", "origin", branch]);
    }
  }
  return git(repoRoot, ["rev-parse", "HEAD"]);
}

export async function runUploadPipeline() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const callbackSecret = process.env.UPLOAD_CALLBACK_SECRET;
  const repository = process.env.GITHUB_REPOSITORY || "msk777980/holdbase";
  const branch = process.env.GITHUB_REF_NAME || "main";
  const repoRoot = process.cwd();

  if (!eventPath || !fs.existsSync(eventPath)) {
    throw new Error("GITHUB_EVENT_PATH is missing.");
  }
  if (!botToken) {
    throw new Error("TELEGRAM_BOT_TOKEN secret is not configured.");
  }

  const eventData = JSON.parse(fs.readFileSync(eventPath, "utf8"));
  const payload =
    eventData.client_payload ??
    (eventData.inputs?.payload_json ? JSON.parse(eventData.inputs.payload_json) : null);

  if (!payload || !payload.job?.id || !payload.file?.telegram_file_id) {
    throw new Error("Invalid repository_dispatch payload.");
  }

  const job = payload.job;
  const fileInfo = payload.file;
  const course = payload.course;
  const uploader = payload.uploader;
  const callbackUrl = payload.callback?.url || "";

  let telegramNotified = false;

  try {
    if (!isSafeSegment(course.slug) || !isSafeSegment(course.category_slug)) {
      throw new Error("Invalid course or category slug.");
    }

    if (typeof fileInfo.expected_size === "number" && fileInfo.expected_size > MAX_TELEGRAM_BYTES) {
      throw new Error("حجم فایل بیشتر از سقف ۲۰ مگابایت API تلگرام است.");
    }

    // 1. Call Telegram getFile
    const getFileRes = await fetchWithRetry(
      `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileInfo.telegram_file_id)}`,
    );
    const getFileJson = await getFileRes.json();
    if (!getFileJson.ok || !getFileJson.result?.file_path) {
      throw new Error(`Telegram getFile failed: ${getFileJson.description || "missing file_path"}`);
    }

    const tgFilePath = getFileJson.result.file_path;
    if (typeof getFileJson.result.file_size === "number" && getFileJson.result.file_size > MAX_TELEGRAM_BYTES) {
      throw new Error("حجم فایل بیشتر از سقف ۲۰ مگابایت API تلگرام است.");
    }

    // 2. Download file bytes directly on GitHub Runner (never via Cloudflare Worker)
    const downloadRes = await fetchWithRetry(
      `https://api.telegram.org/file/bot${botToken}/${tgFilePath}`,
    );
    if (!downloadRes.ok) {
      throw new Error(`Telegram file download failed: HTTP ${downloadRes.status}`);
    }
    const arrayBuffer = await downloadRes.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const ext = inferExtensionFromFile(fileInfo.original_filename, tgFilePath, fileInfo.mime_type);
    validateBytesAndExtension(buffer, ext);

    // 3. Calculate SHA-256 and check index.json for duplicates
    const sha256 = computeSha256(buffer);
    const indexPath = path.join(repoRoot, "materials", "index.json");
    const indexData = fs.existsSync(indexPath)
      ? JSON.parse(fs.readFileSync(indexPath, "utf8"))
      : { version: 1, updated_at: null, repository, branch, items: [] };

    const existing = (indexData.items || []).find((item) => item.sha256 === sha256);
    if (existing) {
      const dupMsg = [
        "♻️ <b>این فایل قبلاً در مخزن ثبت شده است (تکراری).</b>",
        "",
        `📚 <b>درس:</b> ${escapeHtml(existing.course_title || existing.course_slug)}`,
        `📄 <b>فایل موجود:</b> ${escapeHtml(existing.title || existing.sanitized_filename)}`,
        `👤 <b>ارسال‌کننده قبلی:</b> ${escapeHtml(existing.uploader_name)}`,
        "",
        `🔗 <a href="${escapeHtml(existing.github_url)}">مشاهده و دریافت فایل</a>`,
      ].join("\n");

      telegramNotified = await sendOrEditTelegram(
        botToken,
        job.chat_id,
        job.status_message_id,
        job.source_message_id,
        dupMsg,
      );

      await sendCallback(callbackUrl, callbackSecret, {
        job_id: job.id,
        status: "duplicate",
        sha256,
        github_path: existing.github_path,
        github_url: existing.github_url,
        file_size: buffer.byteLength,
        telegram_notified: telegramNotified,
      });
      return;
    }

    // 4. Write file safely without overwriting existing files
    const sanitized = sanitizeFilename(fileInfo.original_filename, ext);
    const dateStr = new Date().toISOString().slice(0, 10);
    const target = buildCollisionSafePath({
      repoRoot,
      courseSlug: course.slug,
      categorySlug: course.category_slug,
      sanitizedName: sanitized,
      sha256,
      dateStr,
    });

    fs.mkdirSync(target.fullDir, { recursive: true });
    fs.writeFileSync(target.fullPath, buffer);

    const githubUrl = encodeGitHubBlobUrl(repository, branch, target.relPath);
    const nowIso = new Date().toISOString();

    const newItem = {
      id: job.id,
      chat_id: job.chat_id,
      course_id: course.id,
      course_slug: course.slug,
      course_title: course.title,
      category_slug: course.category_slug,
      category_label: course.category_label,
      title: course.material_title || fileInfo.original_filename,
      description: course.description || null,
      original_filename: fileInfo.original_filename,
      sanitized_filename: target.storedFilename,
      mime_type: fileInfo.mime_type || null,
      file_size: buffer.byteLength,
      sha256,
      github_path: target.relPath,
      github_url: githubUrl,
      uploader_id: uploader.id,
      uploader_name: uploader.name,
      uploaded_at: nowIso,
    };

    indexData.updated_at = nowIso;
    indexData.repository = repository;
    indexData.branch = branch;
    indexData.items = [newItem, ...(indexData.items || [])];

    fs.mkdirSync(path.join(repoRoot, "materials"), { recursive: true });
    fs.writeFileSync(indexPath, `${JSON.stringify(indexData, null, 2)}\n`, "utf8");
    updateMaterialsReadme(repoRoot, indexData);

    // 5. Commit and push to GitHub BEFORE reporting success
    const commitSha = commitAndPushWithRetry({
      repoRoot,
      branch,
      pathsToAdd: [target.relPath, "materials/index.json", "materials/README.md"],
      commitMessage: `materials(${course.slug}): add ${target.storedFilename}`,
    });

    // 6. Send Telegram confirmation with verified GitHub URL
    const jalaliNow = formatJalaliNow(uploader.timezone || "Asia/Tehran");
    const confirmMsg = [
      "✅ <b>جزوه با موفقیت ذخیره شد.</b>",
      "",
      `📚 <b>درس:</b> ${escapeHtml(course.title)} (${escapeHtml(course.category_label)})`,
      `📄 <b>فایل:</b> ${escapeHtml(newItem.title)}`,
      `👤 <b>ارسال‌کننده:</b> ${escapeHtml(uploader.name)}`,
      `📅 <b>تاریخ ارسال:</b> ${escapeHtml(jalaliNow)}`,
      "",
      `🔗 <b>مشاهده و دریافت جزوه:</b>\n<a href="${escapeHtml(githubUrl)}">${escapeHtml(githubUrl)}</a>`,
    ].join("\n");

    telegramNotified = await sendOrEditTelegram(
      botToken,
      job.chat_id,
      job.status_message_id,
      job.source_message_id,
      confirmMsg,
    );

    // 7. Synchronize metadata with D1 via authenticated Worker callback
    await sendCallback(callbackUrl, callbackSecret, {
      job_id: job.id,
      status: "completed",
      sha256,
      github_path: target.relPath,
      github_url: githubUrl,
      commit_sha: commitSha,
      sanitized_filename: target.storedFilename,
      file_size: buffer.byteLength,
      mime_type: fileInfo.mime_type || null,
      telegram_notified: telegramNotified,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const failHtml = [
      "❌ <b>ذخیره‌سازی فایل با خطا مواجه شد.</b>",
      `⚠️ علت: ${escapeHtml(errMsg)}`,
    ].join("\n");
    telegramNotified = await sendOrEditTelegram(
      botToken,
      job.chat_id,
      job.status_message_id,
      job.source_message_id,
      failHtml,
    );
    try {
      await sendCallback(callbackUrl, callbackSecret, {
        job_id: job.id,
        status: "failed",
        error_message: errMsg.slice(0, 400),
        telegram_notified: telegramNotified,
      });
    } catch {
      // ignore secondary callback failure
    }
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runUploadPipeline().catch((err) => {
    console.error("Upload pipeline failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
