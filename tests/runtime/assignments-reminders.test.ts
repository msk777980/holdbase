import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { AssignmentRepo, ReminderRepo } from "../../src/db/repositories";
import { processDueReminders } from "../../src/services/reminder-engine";

function webhookRequest(body: unknown): Request {
  return new Request("https://study-assistant-bot.example.workers.dev/telegram/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": "test-webhook-secret",
    },
    body: JSON.stringify(body),
  });
}

describe("Assignments, 72h/24h reminders, Cron, retries, and cancelation", () => {
  beforeEach(async () => {
    await env.DB.exec(
      "DELETE FROM reminder_deliveries; DELETE FROM reminders; DELETE FROM assignments; DELETE FROM processed_updates; DELETE FROM conversation_states; DELETE FROM rate_limits; DELETE FROM class_schedules; DELETE FROM courses; DELETE FROM professors; DELETE FROM workspace_members; DELETE FROM academic_sections; DELETE FROM group_members; DELETE FROM groups; DELETE FROM workspaces; DELETE FROM users; DELETE FROM bot_config;",
    );
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO groups (telegram_chat_id, title, chat_type, timezone, language, is_authorized, default_reminder_offsets_json, class_reminder_minutes, settings_json, created_at, updated_at) VALUES (-100100, 'French Class', 'supergroup', 'Asia/Tehran', 'fa', 1, '[4320,1440]', 30, '{}', ?, ?)",
    ).bind(now, now).run();
    await env.DB.prepare(
      "INSERT INTO users (telegram_user_id, username, first_name, last_name, display_name, language, created_at, updated_at) VALUES (501, 'sara', 'سارا', NULL, 'سارا', 'fa', ?, ?), (502, 'reza', 'رضا', NULL, 'رضا', 'fa', ?, ?)",
    ).bind(now, now, now, now).run();
    await env.DB.prepare(
      "INSERT INTO group_members (chat_id, user_id, role, is_verified, added_by, created_at, updated_at) VALUES (-100100, 501, 'student', 1, 501, ?, ?), (-100100, 502, 'student', 1, 502, ?, ?)",
    ).bind(now, now, now, now).run();
    await env.DB.prepare(
      "INSERT INTO bot_config (key, value, updated_at) VALUES ('bot_username', 'study_test_bot', ?)",
    ).bind(now).run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates assignment via NL + confirmation button and schedules 72h & 24h reminders", async () => {
    const sentPayloads: Array<{
      text: string;
      reply_markup?: { inline_keyboard: Array<Array<{ callback_data?: string }>> };
    }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as (typeof sentPayloads)[number];
        sentPayloads.push(body);
        return Response.json({ ok: true, result: { message_id: 100 + sentPayloads.length } });
      }
      if (url.endsWith("/answerCallbackQuery") || url.endsWith("/editMessageText")) {
        return Response.json({ ok: true, result: true });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    await exports.default.fetch(
      webhookRequest({
        update_id: 101,
        message: {
          message_id: 21,
          date: 1800000000,
          chat: { id: -100100, type: "supergroup", title: "French Class" },
          from: { id: 501, is_bot: false, first_name: "سارا" },
          text: "@study_test_bot استاد احمدی گفته تمرین صفحه ۲۵ رو تا ۱۴۱۰/۱۰/۱۰ ساعت ۱۸ تحویل بدید.",
        },
      }),
    );

    expect(sentPayloads).toHaveLength(1);
    const confirmCallback = sentPayloads[0].reply_markup?.inline_keyboard[0][0].callback_data;
    expect(confirmCallback).toMatch(/^draft:confirm:/);

    await exports.default.fetch(
      webhookRequest({
        update_id: 102,
        callback_query: {
          id: "cb-1",
          from: { id: 501, is_bot: false, first_name: "سارا" },
          message: {
            message_id: 101,
            date: 1800000005,
            chat: { id: -100100, type: "supergroup", title: "French Class" },
          },
          data: confirmCallback,
        },
      }),
    );

    const assignments = await AssignmentRepo.list(env.DB, -100100, { status: "active" });
    expect(assignments).toHaveLength(1);

    const reminders = await ReminderRepo.listPending(env.DB, -100100);
    expect(reminders).toHaveLength(2);
    expect(reminders.map((r) => r.offset_minutes).sort((a, b) => (b ?? 0) - (a ?? 0))).toEqual([4320, 1440]);
  });

  it("delivers 72h and 24h reminders via Cron without duplicates, retries failures, and skips canceled/expired", async () => {
    const dueUtc = "2026-12-30T12:00:00.000Z";
    const createdAt = "2026-12-25T12:00:00.000Z";

    const a1 = await AssignmentRepo.create(env.DB, {
      chatId: -100100,
      recordType: "assignment",
      title: "تمرین صفحات ۲۰ تا ۲۵",
      courseNameCache: "متن پایه",
      professorNameCache: "دکتر احمدی",
      dueAtUtc: dueUtc,
      hasExplicitTime: true,
      timezone: "Asia/Tehran",
      reminderOffsets: [4320, 1440],
      createdBy: 501,
    });
    await ReminderRepo.createAssignmentOffsetReminders(env.DB, a1, [4320, 1440], createdAt);

    const a2 = await AssignmentRepo.create(env.DB, {
      chatId: -100100,
      recordType: "assignment",
      title: "تکلیف لغوشده",
      dueAtUtc: dueUtc,
      timezone: "Asia/Tehran",
      reminderOffsets: [4320, 1440],
      createdBy: 502,
    });
    await ReminderRepo.createAssignmentOffsetReminders(env.DB, a2, [4320, 1440], createdAt);
    await AssignmentRepo.updateStatus(env.DB, -100100, a2.id, "canceled");
    await ReminderRepo.cancelPendingForAssignment(env.DB, a2.id);

    const deliveredTexts: string[] = [];
    let shouldFailNext = true;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/sendMessage")) {
        if (shouldFailNext) {
          return Response.json(
            { ok: false, error_code: 500, description: "Telegram temporary outage" },
            { status: 500 },
          );
        }
        const body = JSON.parse(String(init?.body)) as { text: string };
        deliveredTexts.push(body.text);
        return Response.json({ ok: true, result: { message_id: 200 + deliveredTexts.length } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const at72h = new Date("2026-12-27T12:00:05.000Z");
    const resFail = await processDueReminders(env, at72h);
    expect(resFail.failed).toBe(1);
    expect(resFail.sent).toBe(0);

    shouldFailNext = false;
    const atRetry = new Date("2026-12-27T12:03:00.000Z");
    const resRetry = await processDueReminders(env, atRetry);
    expect(resRetry.sent).toBe(1);
    expect(deliveredTexts[0]).toContain("یادآوری تکلیف");
    expect(deliveredTexts[0]).toContain("تمرین صفحات ۲۰ تا ۲۵");

    const resDup = await processDueReminders(env, new Date("2026-12-27T12:04:00.000Z"));
    expect(resDup.sent).toBe(0);

    // Trigger via Worker scheduled() handler at T-24h
    const ctx = createExecutionContext();
    const ctrl = createScheduledController({
      scheduledTime: new Date("2026-12-29T12:00:05.000Z"),
      cron: "* * * * *",
    });
    await worker.scheduled(ctrl, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(deliveredTexts).toHaveLength(2);
    expect(deliveredTexts[1]).toContain("۱ روز تا پایان مهلت باقی مانده است");

    const afterDue = await processDueReminders(env, new Date("2026-12-30T13:00:00.000Z"));
    expect(afterDue.sent).toBe(0);
    expect(afterDue.expiredAssignments).toBe(1);
  });
});
