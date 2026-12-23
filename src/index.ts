import { ProcessedUpdatesRepo } from "./db/repositories";
import { logger } from "./lib/logger";
import { verifyTelegramWebhookSecret } from "./services/auth";
import { processDueReminders } from "./services/reminder-engine";
import { handleTelegramUpdate } from "./services/study-handlers";
import { handleSyncTelegramRequest } from "./services/telegram-sync";
import { handleUploadCallbackRequest } from "./services/upload-callback";
import type { TelegramUpdate } from "./types";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
        return Response.json({
          ok: true,
          service: "study-assistant-bot",
          status: "healthy",
          timestamp: new Date().toISOString(),
        });
      }

      if (url.pathname === "/telegram/webhook") {
        if (request.method !== "POST") {
          return Response.json({ ok: false, error: "Method not allowed" }, { status: 405 });
        }

        const secretOk = await verifyTelegramWebhookSecret(request, env);
        if (!secretOk) {
          logger.warn("Rejected Telegram webhook with invalid secret token");
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }

        let update: TelegramUpdate;
        try {
          update = (await request.json()) as TelegramUpdate;
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
        }

        if (typeof update.update_id !== "number") {
          return Response.json({ ok: false, error: "Missing update_id" }, { status: 400 });
        }

        const msg = update.message ?? update.edited_message ?? update.callback_query?.message;
        const userId =
          update.message?.from?.id ??
          update.edited_message?.from?.id ??
          update.callback_query?.from?.id ??
          null;
        const updateType = update.callback_query
          ? "callback_query"
          : update.edited_message
            ? "edited_message"
            : "message";

        const claimed = await ProcessedUpdatesRepo.tryClaim(
          env.DB,
          update.update_id,
          msg?.chat?.id ?? null,
          userId,
          updateType,
        );

        if (!claimed) {
          return Response.json({ ok: true, deduplicated: true });
        }

        await handleTelegramUpdate(update, env, url.origin);
        return Response.json({ ok: true });
      }

      if (url.pathname === "/internal/upload-callback") {
        return handleUploadCallbackRequest(request, env);
      }

      if (url.pathname === "/internal/admin/sync-telegram") {
        return handleSyncTelegramRequest(request, env, url.origin);
      }

      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    } catch (error) {
      logger.error("Unhandled request error", {
        method: request.method,
        path: url.pathname,
        error: error instanceof Error ? error.message : String(error),
      });
      return Response.json({ ok: false, error: "Internal server error" }, { status: 500 });
    }
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const run = async () => {
      try {
        const summary = await processDueReminders(env, new Date(controller.scheduledTime));
        logger.info("Scheduled reminder sweep completed", { ...summary });
      } catch (error) {
        logger.error("Scheduled reminder sweep failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    ctx.waitUntil(run());
  },
} satisfies ExportedHandler<Env>;
