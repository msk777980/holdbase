import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateUpcomingClassReminders } from "../../src/services/reminder-engine";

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

describe("Class schedules, admin management, grounded retrieval, and class reminders", () => {
  beforeEach(async () => {
    await env.DB.exec(
      "DELETE FROM reminder_deliveries; DELETE FROM reminders; DELETE FROM assignments; DELETE FROM processed_updates; DELETE FROM conversation_states; DELETE FROM rate_limits; DELETE FROM class_schedules; DELETE FROM courses; DELETE FROM professors; DELETE FROM workspace_members; DELETE FROM academic_sections; DELETE FROM group_members; DELETE FROM groups; DELETE FROM workspaces; DELETE FROM users; DELETE FROM bot_config;",
    );
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO groups (telegram_chat_id, title, chat_type, timezone, language, is_authorized, default_reminder_offsets_json, class_reminder_minutes, settings_json, created_at, updated_at) VALUES (-100200, 'CS Study', 'supergroup', 'Asia/Tehran', 'fa', 1, '[4320,1440]', 30, '{}', ?, ?)",
    ).bind(now, now).run();
    await env.DB.prepare(
      "INSERT INTO users (telegram_user_id, username, first_name, last_name, display_name, language, created_at, updated_at) VALUES (601, 'admin', 'مدیر', NULL, 'مدیر', 'fa', ?, ?), (602, 'stu', 'محمد', NULL, 'محمد', 'fa', ?, ?)",
    ).bind(now, now, now, now).run();
    await env.DB.prepare(
      "INSERT INTO group_members (chat_id, user_id, role, is_verified, added_by, created_at, updated_at) VALUES (-100200, 601, 'admin', 1, 601, ?, ?), (-100200, 602, 'student', 1, 601, ?, ?)",
    ).bind(now, now, now, now).run();
    await env.DB.prepare(
      "INSERT INTO bot_config (key, value, updated_at) VALUES ('bot_username', 'study_test_bot', ?)",
    ).bind(now).run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("allows admins to add courses & schedules, blocks non-admins, and answers schedule + missing-record queries accurately", async () => {
    const replies: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        replies.push(body.text);
        return Response.json({ ok: true, result: { message_id: 300 + replies.length } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    await exports.default.fetch(
      webhookRequest({
        update_id: 201,
        message: {
          message_id: 1,
          date: 1800000000,
          chat: { id: -100200, type: "supergroup", title: "CS Study" },
          from: { id: 602, is_bot: false, first_name: "محمد" },
          text: "/admin add_course متن پایه | دکتر احمدی",
        },
      }),
    );
    expect(replies[0]).toContain("فقط برای مدیران");

    await exports.default.fetch(
      webhookRequest({
        update_id: 202,
        message: {
          message_id: 2,
          date: 1800000001,
          chat: { id: -100200, type: "supergroup", title: "CS Study" },
          from: { id: 601, is_bot: false, first_name: "مدیر" },
          text: "/admin add_course متن پایه | دکتر احمدی | basic-text",
        },
      }),
    );
    expect(replies[1]).toContain("درس با موفقیت ثبت شد");

    await exports.default.fetch(
      webhookRequest({
        update_id: 203,
        message: {
          message_id: 3,
          date: 1800000002,
          chat: { id: -100200, type: "supergroup", title: "CS Study" },
          from: { id: 601, is_bot: false, first_name: "مدیر" },
          text: "/admin add_schedule متن پایه | چهارشنبه | 14:00 | 15:30 | کلاس ۱۰۲",
        },
      }),
    );
    expect(replies[2]).toContain("جلسه کلاسی ثبت شد");

    await exports.default.fetch(
      webhookRequest({
        update_id: 204,
        message: {
          message_id: 4,
          date: 1800000003,
          chat: { id: -100200, type: "supergroup", title: "CS Study" },
          from: { id: 602, is_bot: false, first_name: "محمد" },
          text: "@study_test_bot برنامه هفتگی ما چیه؟",
        },
      }),
    );
    expect(replies[3]).toContain("متن پایه");
    expect(replies[3]).toContain("چهارشنبه");
    expect(replies[3]).toContain("کلاس 102");

    await exports.default.fetch(
      webhookRequest({
        update_id: 205,
        message: {
          message_id: 5,
          date: 1800000004,
          chat: { id: -100200, type: "supergroup", title: "CS Study" },
          from: { id: 602, is_bot: false, first_name: "محمد" },
          text: "@study_test_bot تکلیف درس فیزیک کوانتوم چی بود؟",
        },
      }),
    );
    expect(replies[4]).toContain("رکورد تاییدشده‌ای در پایگاه داده");

    const created = await generateUpcomingClassReminders(env.DB, new Date("2026-12-23T10:00:00.000Z"));
    expect(created).toBe(1);

    const createdDup = await generateUpcomingClassReminders(env.DB, new Date("2026-12-23T10:01:00.000Z"));
    expect(createdDup).toBe(0);
  });
});
