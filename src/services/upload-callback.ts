import { MATERIAL_CATEGORIES } from "../config/constants";
import { GroupAndUserRepo, MaterialAndUploadRepo } from "../db/repositories";
import { verifyCallbackSignature } from "../lib/crypto";
import { formatJalaliDate } from "../lib/jalali";
import { logger } from "../lib/logger";
import { escapeHtml } from "../lib/sanitize";
import { TelegramApiClient } from "../telegram/api";

export interface UploadCallbackPayload {
  job_id: string;
  status: "completed" | "duplicate" | "failed";
  sha256?: string;
  github_path?: string;
  github_url?: string;
  commit_sha?: string;
  sanitized_filename?: string;
  file_size?: number;
  mime_type?: string;
  telegram_notified?: boolean;
  error_message?: string;
}

export async function handleUploadCallbackRequest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ ok: false, error: "Method not allowed" }, { status: 405 });
  }

  const rawBody = await request.text();
  const verification = await verifyCallbackSignature({
    secret: env.UPLOAD_CALLBACK_SECRET,
    timestampHeader: request.headers.get("X-Callback-Timestamp"),
    signatureHeader: request.headers.get("X-Callback-Signature"),
    rawBody,
  });

  if (!verification.ok) {
    logger.warn("Rejected unauthenticated upload callback", { reason: verification.reason });
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  let payload: UploadCallbackPayload;
  try {
    payload = JSON.parse(rawBody) as UploadCallbackPayload;
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }

  if (!payload.job_id || !payload.status) {
    return Response.json({ ok: false, error: "Missing job_id or status" }, { status: 400 });
  }

  const job = await MaterialAndUploadRepo.getUploadJobById(env.DB, payload.job_id);
  if (!job) {
    return Response.json({ ok: false, error: "Upload job not found" }, { status: 404 });
  }

  // Idempotent guard: already finalized with the same terminal state
  if (job.status === "completed" || job.status === "duplicate") {
    return Response.json({ ok: true, idempotent: true, status: job.status, material_id: job.material_id });
  }

  const tg = new TelegramApiClient(env.TELEGRAM_BOT_TOKEN);
  const group = await GroupAndUserRepo.getGroup(env.DB, job.chat_id);
  const tz = group?.timezone ?? env.DEFAULT_TIMEZONE ?? "Asia/Tehran";
  const category = MATERIAL_CATEGORIES.find((c) => c.slug === job.category_slug);
  const categoryLabel = category?.labelFa ?? "عمومی";

  if (payload.status === "completed") {
    if (!payload.sha256 || !payload.github_path || !payload.github_url) {
      return Response.json({ ok: false, error: "Missing GitHub material metadata" }, { status: 400 });
    }

    const material = await MaterialAndUploadRepo.upsertMaterial(env.DB, {
      chatId: job.chat_id,
      courseId: job.course_id,
      courseSlug: job.course_slug,
      categorySlug: job.category_slug,
      categoryLabel,
      title: job.title || job.original_filename,
      description: job.description,
      originalFilename: job.original_filename,
      sanitizedFilename: payload.sanitized_filename || job.original_filename,
      mimeType: payload.mime_type || job.mime_type,
      fileSize: payload.file_size ?? job.file_size,
      sha256: payload.sha256,
      githubPath: payload.github_path,
      githubUrl: payload.github_url,
      commitSha: payload.commit_sha ?? null,
      telegramFileId: job.telegram_file_id,
      telegramFileUniqueId: job.telegram_file_unique_id,
      sourceMessageId: job.source_message_id,
      uploaderId: job.uploader_id,
      uploaderName: job.uploader_name,
    });

    await MaterialAndUploadRepo.updateUploadJob(env.DB, job.id, {
      status: "completed",
      sha256: payload.sha256,
      githubPath: payload.github_path,
      githubUrl: payload.github_url,
      commitSha: payload.commit_sha ?? null,
      materialId: material.id,
      errorMessage: null,
    });

    if (!payload.telegram_notified) {
      const courseLabel = material.course_title || job.course_slug;
      const msg = [
        "✅ <b>جزوه با موفقیت ذخیره شد.</b>",
        "",
        `📚 <b>درس:</b> ${escapeHtml(courseLabel)} (${escapeHtml(categoryLabel)})`,
        `📄 <b>فایل:</b> ${escapeHtml(material.title)}`,
        `👤 <b>ارسال‌کننده:</b> ${escapeHtml(material.uploader_name)}`,
        `📅 <b>تاریخ ارسال:</b> ${escapeHtml(formatJalaliDate(material.created_at, tz, true))}`,
        "",
        `🔗 <b>مشاهده و دریافت جزوه:</b>\n<a href="${escapeHtml(material.github_url)}">مشاهده در گیت‌هاب</a>`,
      ].join("\n");
      await notifyUploadResult(tg, job.chat_id, job.status_message_id, job.source_message_id, msg);
    }

    return Response.json({ ok: true, status: "completed", material_id: material.id });
  }

  if (payload.status === "duplicate") {
    const existing = payload.sha256
      ? await MaterialAndUploadRepo.findMaterialBySha256(env.DB, job.chat_id, payload.sha256)
      : null;

    await MaterialAndUploadRepo.updateUploadJob(env.DB, job.id, {
      status: "duplicate",
      sha256: payload.sha256 ?? null,
      githubPath: existing?.github_path ?? payload.github_path ?? null,
      githubUrl: existing?.github_url ?? payload.github_url ?? null,
      materialId: existing?.id ?? null,
      errorMessage: null,
    });

    if (!payload.telegram_notified) {
      const link = existing?.github_url ?? payload.github_url ?? "";
      const msg = [
        "♻️ <b>این فایل قبلاً در مخزن ذخیره شده است (تکراری).</b>",
        existing ? `📄 <b>عنوان ثبت‌شده:</b> ${escapeHtml(existing.title)}` : "",
        existing ? `👤 <b>ارسال‌کننده قبلی:</b> ${escapeHtml(existing.uploader_name)}` : "",
        link ? `\n🔗 <a href="${escapeHtml(link)}">مشاهده فایل موجود در گیت‌هاب</a>` : "",
      ]
        .filter(Boolean)
        .join("\n");
      await notifyUploadResult(tg, job.chat_id, job.status_message_id, job.source_message_id, msg);
    }

    return Response.json({ ok: true, status: "duplicate", material_id: existing?.id ?? null });
  }

  // Failed
  await MaterialAndUploadRepo.updateUploadJob(env.DB, job.id, {
    status: "failed",
    errorMessage: payload.error_message ?? "Unknown upload failure",
  });

  if (!payload.telegram_notified) {
    const msg = [
      "❌ <b>ذخیره‌سازی فایل در گیت‌هاب ناموفق بود.</b>",
      payload.error_message ? `⚠️ علت: ${escapeHtml(payload.error_message)}` : "",
      "لطفاً کمی بعد دوباره تلاش کنید یا با مدیر گروه تماس بگیرید.",
    ]
      .filter(Boolean)
      .join("\n");
    await notifyUploadResult(tg, job.chat_id, job.status_message_id, job.source_message_id, msg);
  }

  return Response.json({ ok: true, status: "failed" });
}

async function notifyUploadResult(
  tg: TelegramApiClient,
  chatId: number,
  statusMessageId: number | null,
  replyToMessageId: number,
  htmlText: string,
): Promise<void> {
  if (statusMessageId) {
    const edited = await tg.editMessageText({
      chat_id: chatId,
      message_id: statusMessageId,
      text: htmlText,
      parse_mode: "HTML",
      disable_web_page_preview: false,
    });
    if (edited) return;
  }
  await tg.sendMessage({
    chat_id: chatId,
    text: htmlText,
    parse_mode: "HTML",
    reply_to_message_id: replyToMessageId,
    disable_web_page_preview: false,
  });
}
