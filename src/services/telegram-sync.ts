import { BotConfigRepo } from "../db/repositories";
import { verifyCallbackSignature } from "../lib/crypto";
import { logger } from "../lib/logger";
import { TelegramApiClient } from "../telegram/api";

const BOT_COMMANDS = [
  { command: "start", description: "منوی شروع و دسترسی سریع" },
  { command: "help", description: "راهنمای دستورات و گفت‌وگوی طبیعی" },
  { command: "today", description: "کلاس‌ها و تکالیف امروز" },
  { command: "tomorrow", description: "برنامه و کارهای فردا" },
  { command: "week", description: "برنامه هفتگی و ددلاین‌های هفته" },
  { command: "schedule", description: "برنامه کامل کلاس‌ها" },
  { command: "courses", description: "لیست درس‌ها و اساتید" },
  { command: "deadlines", description: "فهرست ددلاین‌های فعال" },
  { command: "task", description: "ثبت تکلیف یا اطلاعیه جدید" },
  { command: "remind", description: "ثبت یادآوری جدید" },
  { command: "mytasks", description: "مدیریت تکالیف و یادآورهای من" },
  { command: "materials", description: "جست‌وجو و مشاهده جزوه‌های گیت‌هاب" },
  { command: "upload", description: "ارسال جزوه یا فایل درسی به گیت‌هاب" },
  { command: "ask", description: "پرسش طبیعی از دستیار آموزشی" },
  { command: "settings", description: "تنظیم گروه کلاسی و یادآور خصوصی" },
  { command: "cancel", description: "لغو عملیات جاری یا تکلیف" },
  { command: "setup", description: "فعال‌سازی گروه درسی توسط مدیر" },
  { command: "admin", description: "پنل مدیریت گروه و برنامه کلاسی" },
];

export async function handleSyncTelegramRequest(
  request: Request,
  env: Env,
  originUrl: string,
): Promise<Response> {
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
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const tg = new TelegramApiClient(env.TELEGRAM_BOT_TOKEN);
  const me = await tg.getMe();
  if (me?.username) {
    await BotConfigRepo.set(env.DB, "bot_username", me.username);
  }

  const commandsSet = await tg.setMyCommands(BOT_COMMANDS);

  const webhookUrl = `${originUrl.replace(/\/$/, "")}/telegram/webhook`;
  const setWhRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: webhookUrl,
      secret_token: env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message", "edited_message", "callback_query"],
      drop_pending_updates: false,
    }),
  });
  const setWhJson = (await setWhRes.json()) as { ok: boolean; description?: string };

  const infoRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getWebhookInfo`);
  const infoJson = (await infoRes.json()) as {
    ok: boolean;
    result?: {
      url?: string;
      has_custom_certificate?: boolean;
      pending_update_count?: number;
      max_connections?: number;
      allowed_updates?: string[];
      last_error_date?: number;
      last_error_message?: string;
    };
  };

  logger.info("Synchronized Telegram bot metadata and webhook", {
    botUsername: me?.username ?? null,
    commandsSet,
    webhookSet: setWhJson.ok,
    webhookUrl: infoJson.result?.url ?? null,
  });

  return Response.json({
    ok: Boolean(me && setWhJson.ok),
    bot: me
      ? {
          id: me.id,
          username: me.username,
          first_name: me.first_name,
          can_join_groups: me.can_join_groups ?? null,
          can_read_all_group_messages: me.can_read_all_group_messages ?? null,
        }
      : null,
    commandsSet,
    webhookSet: setWhJson.ok,
    webhookDescription: setWhJson.description ?? null,
    webhookInfo: infoJson.result ?? null,
  });
}
