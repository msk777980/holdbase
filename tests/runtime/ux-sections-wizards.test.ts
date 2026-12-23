import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { AssignmentRepo, ReminderRepo } from "../../src/db/repositories";
import { processDueReminders } from "../../src/services/reminder-engine";
import { createWizardSession, saveWizardSession } from "../../src/services/wizard-engine";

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

async function clearDb(): Promise<void> {
  await env.DB.exec(
    "DELETE FROM reminder_deliveries; DELETE FROM reminders; DELETE FROM assignments; DELETE FROM materials; DELETE FROM upload_jobs; DELETE FROM processed_updates; DELETE FROM conversation_states; DELETE FROM rate_limits; DELETE FROM class_schedules; DELETE FROM courses; DELETE FROM professors; DELETE FROM workspace_members; DELETE FROM academic_sections; DELETE FROM group_members; DELETE FROM groups; DELETE FROM workspaces; DELETE FROM users; DELETE FROM bot_config;",
  );
}

describe("UX overhaul: private chat independence, 1-question wizards, section isolation, and Goomba trigger", () => {
  beforeEach(async () => {
    await clearDb();
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO bot_config (key, value, updated_at) VALUES ('bot_username', 'lazygoombabot', ?), ('owner_user_id', '640422972', ?)",
    )
      .bind(now, now)
      .run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("A. allows unregistered private users without group membership to onboard to Group 1 or Group 2 and protects admin controls", async () => {
    const sent: Array<{ chat_id: number; text: string; reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> } }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as (typeof sent)[number];
        sent.push(body);
        return Response.json({ ok: true, result: { message_id: 100 + sent.length } });
      }
      if (url.endsWith("/editMessageText") || url.endsWith("/answerCallbackQuery")) {
        if (url.endsWith("/editMessageText")) {
          const body = JSON.parse(String(init?.body)) as (typeof sent)[number];
          sent.push(body);
        }
        return Response.json({ ok: true, result: true });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // Ordinary student NOT in any Telegram group sends /start in private chat
    const res1 = await exports.default.fetch(
      webhookRequest({
        update_id: 50001,
        message: {
          message_id: 1,
          date: 1800000000,
          chat: { id: 7001, type: "private" },
          from: { id: 7001, is_bot: false, first_name: "زهرا", username: "zahra_st" },
          text: "/start",
        },
      }),
    );
    expect(res1.status).toBe(200);
    expect(sent[0].text).toContain("شما دانشجوی کدوم گروه هستید");

    const userRow = await env.DB.prepare("SELECT private_chat_id, dm_started_at FROM users WHERE telegram_user_id = 7001")
      .first<{ private_chat_id: number | null; dm_started_at: string | null }>();
    expect(userRow?.private_chat_id).toBe(7001);
    expect(userRow?.dm_started_at).toBeTruthy();

    // Tap "گروه ۲" button
    const flatButtons = sent[0].reply_markup?.inline_keyboard.flat() ?? [];
    const g2Btn = flatButtons.find((b) => b.text.includes("گروه ۲") && b.callback_data?.startsWith("sec:pick:"));
    expect(g2Btn?.callback_data).toBeTruthy();

    await exports.default.fetch(
      webhookRequest({
        update_id: 50002,
        callback_query: {
          id: "cb-sec-pick",
          from: { id: 7001, is_bot: false, first_name: "زهرا" },
          message: { message_id: 101, date: 1800000001, chat: { id: 7001, type: "private" } },
          data: g2Btn?.callback_data,
        },
      }),
    );

    const member = await env.DB.prepare(
      "SELECT wm.section_id, s.code FROM workspace_members wm JOIN academic_sections s ON s.id = wm.section_id WHERE wm.user_id = 7001",
    ).first<{ section_id: number; code: string }>();
    expect(member?.code).toBe("g2");

    // Non-admin student cannot open /admin privately
    await exports.default.fetch(
      webhookRequest({
        update_id: 50003,
        message: {
          message_id: 2,
          date: 1800000002,
          chat: { id: 7001, type: "private" },
          from: { id: 7001, is_bot: false, first_name: "زهرا" },
          text: "/admin",
        },
      }),
    );
    expect(sent[sent.length - 1].text).toContain("فقط برای مدیران");

    // System admin (owner_user_id = 640422972) can open /admin privately BEFORE adding bot to any group
    await exports.default.fetch(
      webhookRequest({
        update_id: 50004,
        message: {
          message_id: 3,
          date: 1800000003,
          chat: { id: 640422972, type: "private" },
          from: { id: 640422972, is_bot: false, first_name: "Mohammad" },
          text: "/admin",
        },
      }),
    );
    expect(sent[sent.length - 1].text).toContain("پنل مدیریت");
  });

  it("B. walks through 1-question conversational course wizard with validation, Back/Cancel, dual sections, D1 verification, and non-reply group regression", async () => {
    const replies: Array<{ chat_id: number; text: string; reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> } }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as (typeof replies)[number];
        replies.push(body);
        return Response.json({ ok: true, result: { message_id: 200 + replies.length } });
      }
      if (url.endsWith("/editMessageText")) {
        const body = JSON.parse(String(init?.body)) as (typeof replies)[number];
        replies.push(body);
        return Response.json({ ok: true, result: true });
      }
      if (url.endsWith("/answerCallbackQuery")) {
        return Response.json({ ok: true, result: true });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const adminId = 640422972;
    let updId = 60000;
    const sendPrivText = async (text: string) => {
      await exports.default.fetch(
        webhookRequest({
          update_id: ++updId,
          message: {
            message_id: updId,
            date: 1800000000 + updId,
            chat: { id: adminId, type: "private" },
            from: { id: adminId, is_bot: false, first_name: "Mohammad" },
            text,
          },
        }),
      );
    };
    const clickPrivBtn = async (matchPrefix: string) => {
      const last = replies[replies.length - 1];
      const btn = last.reply_markup?.inline_keyboard.flat().find((b) => b.callback_data?.includes(matchPrefix));
      expect(btn?.callback_data).toBeTruthy();
      await exports.default.fetch(
        webhookRequest({
          update_id: ++updId,
          callback_query: {
            id: `cb-${updId}`,
            from: { id: adminId, is_bot: false, first_name: "Mohammad" },
            message: { message_id: 201, date: 1800000000 + updId, chat: { id: adminId, type: "private" } },
            data: btn?.callback_data,
          },
        }),
      );
    };

    // Start private course registration
    await sendPrivText("/admin");
    await clickPrivBtn("adm:add_course");
    expect(replies[replies.length - 1].text).toContain("نام درس چیه");
    expect(replies[replies.length - 1].text).not.toContain("|");

    // Step 1 -> Course title
    await sendPrivText("متن پایه");
    expect(replies[replies.length - 1].text).toContain("کدوم گروه کلاسی");

    // Step 2 -> Pick Group 2
    const g2 = await env.DB.prepare("SELECT id FROM academic_sections WHERE code = 'g2'").first<{ id: number }>();
    expect(g2?.id).toBeTruthy();
    await clickPrivBtn(`wiz:cs_sec:`);
    // First click hit section 1; tap Back to return to section choice and pick Group 2!
    const secPrompt = replies[replies.length - 2];
    const g2Callback = secPrompt.reply_markup?.inline_keyboard.flat().find((b) => b.callback_data?.endsWith(`:${g2?.id}`))?.callback_data;
    expect(g2Callback).toBeTruthy();
    await clickPrivBtn("wiz:back:");
    expect(replies[replies.length - 1].text).toContain("کدوم گروه کلاسی");
    await exports.default.fetch(
      webhookRequest({
        update_id: ++updId,
        callback_query: {
          id: `cb-${updId}`,
          from: { id: adminId, is_bot: false, first_name: "Mohammad" },
          message: { message_id: 201, date: 1800000000 + updId, chat: { id: adminId, type: "private" } },
          data: g2Callback,
        },
      }),
    );

    // Step 3 -> Saturday (6)
    expect(replies[replies.length - 1].text).toContain("چه روزیه");
    await clickPrivBtn("wiz:cs_day:");

    // First Saturday button is day 6; Step 4 -> Start time: send invalid time first
    expect(replies[replies.length - 1].text).toContain("ساعت شروع کلاس");
    await sendPrivText("۹۹:۹۹");
    expect(replies[replies.length - 1].text).toContain("معتبر نیست");
    expect(replies[replies.length - 1].text).toContain("ساعت شروع کلاس");

    // Valid Persian digits start time
    await sendPrivText("۱۰:۳۰");
    expect(replies[replies.length - 1].text).toContain("ساعت پایان کلاس");

    // End time earlier than start time must fail and stay on end_time
    await sendPrivText("09:00");
    expect(replies[replies.length - 1].text).toContain("بعد از ساعت شروع");

    // Valid English dot time
    await sendPrivText("12.00");
    expect(replies[replies.length - 1].text).toContain("ثبت بشه؟");
    expect(replies[replies.length - 1].text).toContain("متن پایه");

    // Save!
    await clickPrivBtn("wiz:cs_save:");
    const confirmMsg = replies[replies.length - 1].text;
    expect(confirmMsg).toContain("درس با موفقیت ثبت شد");
    expect(confirmMsg).not.toContain("مکان");

    // Verify D1 persistence (read-back check)
    const savedG2 = await env.DB.prepare(
      "SELECT c.title, s.weekday, s.start_time, s.end_time, s.location, sec.code FROM class_schedules s JOIN courses c ON c.id = s.course_id LEFT JOIN academic_sections sec ON sec.id = s.section_id WHERE c.title = 'متن پایه'",
    ).first<{ title: string; weekday: number; start_time: string; end_time: string; location: string | null; code: string }>();
    expect(savedG2).toMatchObject({
      title: "متن پایه",
      weekday: 6,
      start_time: "10:30",
      end_time: "12:00",
      location: null,
      code: "g2",
    });

    // Now register SAME course "متن پایه" for Group 1 (08:00 - 09:30) and verify two independent schedules!
    const g1 = await env.DB.prepare("SELECT id FROM academic_sections WHERE code = 'g1'").first<{ id: number }>();
    expect(g1?.id).toBeTruthy();
    await sendPrivText("اضافه کردن درس جدید");
    await sendPrivText("متن پایه");
    await clickPrivBtn(`:${g1?.id}`);
    await clickPrivBtn("wiz:cs_day:");
    await sendPrivText("08:00");
    await sendPrivText("09:30");
    await clickPrivBtn("wiz:cs_save:");

    const bothSchedules = await env.DB.prepare("SELECT start_time, end_time, section_id FROM class_schedules ORDER BY start_time ASC").all<{
      start_time: string;
      end_time: string;
      section_id: number;
    }>();
    expect(bothSchedules.results).toHaveLength(2);
    expect(bothSchedules.results.map((r) => [r.section_id, r.start_time, r.end_time])).toEqual([
      [g1!.id, "08:00", "09:30"],
      [g2!.id, "10:30", "12:00"],
    ]);

    // Test Universal Cancellation ("انصراف") mid-wizard without deleting existing courses
    await sendPrivText("اضافه کردن درس جدید");
    await sendPrivText("لغو");
    expect(replies[replies.length - 1].text).toContain("لغو شد");
    const countAfterCancel = await env.DB.prepare("SELECT COUNT(*) as cnt FROM class_schedules").first<{ cnt: number }>();
    expect(countAfterCancel?.cnt).toBe(2);

    // Silent-failure regression test: in a Telegram group WITHOUT reply_to_message, active wizard MUST capture ordinary text!
    const wsRow = await env.DB.prepare("SELECT id FROM workspaces ORDER BY id ASC LIMIT 1").first<{ id: number }>();
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO groups (telegram_chat_id, workspace_id, title, chat_type, timezone, language, is_authorized, default_reminder_offsets_json, class_reminder_minutes, settings_json, created_at, updated_at) VALUES (-100500, ?, 'کلاس', 'supergroup', 'Asia/Tehran', 'fa', 1, '[4320,1440]', 30, '{}', ?, ?)",
    )
      .bind(wsRow!.id, now, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO group_members (chat_id, user_id, role, is_verified, added_by, created_at, updated_at) VALUES (-100500, ?, 'admin', 1, ?, ?, ?)",
    )
      .bind(adminId, adminId, now, now)
      .run();

    await exports.default.fetch(
      webhookRequest({
        update_id: ++updId,
        callback_query: {
          id: `cb-${updId}`,
          from: { id: adminId, is_bot: false, first_name: "Mohammad" },
          message: { message_id: 900, date: 1800000500, chat: { id: -100500, type: "supergroup", title: "کلاس" } },
          data: "adm:add_course",
        },
      }),
    );
    expect(replies[replies.length - 1].text).toContain("نام درس چیه");

    // Plain group message without reply_to_message and without @mention:
    await exports.default.fetch(
      webhookRequest({
        update_id: ++updId,
        message: {
          message_id: 901,
          date: 1800000505,
          chat: { id: -100500, type: "supergroup", title: "کلاس" },
          from: { id: adminId, is_bot: false, first_name: "Mohammad" },
          text: "آواشناسی فرانسه",
        },
      }),
    );
    expect(replies[replies.length - 1].text).toContain("کدوم گروه کلاسی");
    expect(replies[replies.length - 1].text).toContain("آواشناسی فرانسه");
  });

  it("C & D. isolates Group 1/Group 2/Shared assignments and sends section reminders strictly via private DM (never leaking to shared group)", async () => {
    const now = new Date("2026-12-23T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const ts = now.toISOString();
    await env.DB.prepare(
      "INSERT INTO users (telegram_user_id, first_name, display_name, language, private_chat_id, dm_started_at, dm_notifications_enabled, dm_blocked, created_at, updated_at) VALUES (640422972, 'مدیر', 'مدیر', 'fa', 640422972, ?, 1, 0, ?, ?), (8001, 'علی', 'علی', 'fa', 8001, ?, 1, 0, ?, ?), (8002, 'نگار', 'نگار', 'fa', 8002, ?, 1, 0, ?, ?), (8003, 'سهراب', 'سهراب', 'fa', 8003, ?, 1, 0, ?, ?)",
    )
      .bind(ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO workspaces (id, slug, title, timezone, primary_telegram_chat_id, default_reminder_offsets_json, class_reminder_minutes, created_by, created_at, updated_at) VALUES (1, 'ws-lang', 'کلاس زبان', 'Asia/Tehran', -100600, '[4320,1440]', 30, 640422972, ?, ?)",
    )
      .bind(ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO academic_sections (id, workspace_id, code, title, sort_order, telegram_chat_id, is_active, created_at, updated_at) VALUES (10, 1, 'g1', 'گروه ۱', 1, NULL, 1, ?, ?), (20, 1, 'g2', 'گروه ۲', 2, -100602, 1, ?, ?)",
    )
      .bind(ts, ts, ts, ts)
      .run();
    // Main shared group (-100600) + Dedicated Group 2 Telegram group (-100602)
    await env.DB.prepare(
      "INSERT INTO groups (telegram_chat_id, workspace_id, section_id, title, chat_type, timezone, language, is_authorized, default_reminder_offsets_json, class_reminder_minutes, settings_json, created_at, updated_at) VALUES (-100600, 1, NULL, 'گروه اصلی', 'supergroup', 'Asia/Tehran', 'fa', 1, '[4320,1440]', 30, '{}', ?, ?), (-100602, 1, 20, 'گروه ۲ ویژه', 'supergroup', 'Asia/Tehran', 'fa', 1, '[4320,1440]', 30, '{}', ?, ?)",
    )
      .bind(ts, ts, ts, ts)
      .run();
    await env.DB.prepare(
      "INSERT INTO workspace_members (workspace_id, user_id, section_id, role, is_group_verified, created_at, updated_at) VALUES (1, 8001, 10, 'student', 1, ?, ?), (1, 8002, 20, 'student', 1, ?, ?), (1, 8003, 10, 'student', 1, ?, ?)",
    )
      .bind(ts, ts, ts, ts, ts, ts)
      .run();

    // Seed assignments: G1 only, G2 only, Shared (all due in 73 hours -> both 72h & 24h reminders created)
    const due73h = new Date(now.getTime() + 73 * 3600_000).toISOString();
    const a1 = await AssignmentRepo.create(env.DB, {
      workspaceId: 1,
      chatId: -100600,
      sectionId: 10,
      visibilityScope: "section",
      recordType: "assignment",
      courseNameCache: "متن پایه",
      title: "تکلیف اختصاصی گروه ۱",
      dueAtUtc: due73h,
      timezone: "Asia/Tehran",
      createdBy: 8001,
      reminderOffsets: [4320, 1440],
    });
    await ReminderRepo.createAssignmentOffsetReminders(env.DB, a1, [4320, 1440], ts);
    const a2 = await AssignmentRepo.create(env.DB, {
      workspaceId: 1,
      chatId: -100600,
      sectionId: 20,
      visibilityScope: "section",
      recordType: "assignment",
      courseNameCache: "گرامر",
      title: "تکلیف اختصاصی گروه ۲",
      dueAtUtc: due73h,
      timezone: "Asia/Tehran",
      createdBy: 8002,
      reminderOffsets: [4320, 1440],
    });
    await ReminderRepo.createAssignmentOffsetReminders(env.DB, a2, [4320, 1440], ts);
    const a3 = await AssignmentRepo.create(env.DB, {
      workspaceId: 1,
      chatId: -100600,
      sectionId: null,
      visibilityScope: "shared",
      recordType: "assignment",
      courseNameCache: "عمومی",
      title: "امتحان مشترک میان‌ترم",
      dueAtUtc: due73h,
      timezone: "Asia/Tehran",
      createdBy: 640422972,
      reminderOffsets: [4320, 1440],
    });
    await ReminderRepo.createAssignmentOffsetReminders(env.DB, a3, [4320, 1440], ts);

    const delivered: Array<{ chat_id: number; text: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as { chat_id: number; text: string };
        // Simulate 403 bot blocked by user 8003
        if (body.chat_id === 8003) {
          return Response.json({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" });
        }
        delivered.push(body);
        return Response.json({ ok: true, result: { message_id: 400 + delivered.length } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // Query tests: G1 student sees G1 + Shared only; G2 student sees G2 + Shared only
    await exports.default.fetch(
      webhookRequest({
        update_id: 70001,
        message: {
          message_id: 1,
          date: 1800000000,
          chat: { id: 8001, type: "private" },
          from: { id: 8001, is_bot: false, first_name: "علی" },
          text: "تکالیف ما چیه؟",
        },
      }),
    );
    const g1Answer = delivered.find((d) => d.chat_id === 8001)?.text ?? "";
    expect(g1Answer).toContain("تکلیف اختصاصی گروه ۱");
    expect(g1Answer).toContain("امتحان مشترک میان‌ترم");
    expect(g1Answer).not.toContain("تکلیف اختصاصی گروه ۲");

    await exports.default.fetch(
      webhookRequest({
        update_id: 70002,
        message: {
          message_id: 2,
          date: 1800000001,
          chat: { id: 8002, type: "private" },
          from: { id: 8002, is_bot: false, first_name: "نگار" },
          text: "/deadlines",
        },
      }),
    );
    const g2Answer = delivered.find((d) => d.chat_id === 8002)?.text ?? "";
    expect(g2Answer).toContain("تکلیف اختصاصی گروه ۲");
    expect(g2Answer).toContain("امتحان مشترک میان‌ترم");
    expect(g2Answer).not.toContain("تکلیف اختصاصی گروه ۱");

    delivered.length = 0;

    // Scheduled Cron sweep at T-72h (now + 1h 5s)
    const at72h = new Date(now.getTime() + 3600_000 + 5000);
    const sweep72 = await processDueReminders(env, at72h);
    expect(sweep72.sent).toBe(3);

    // Group 1 reminder went ONLY to 8001 DM (8003 failed 403), NEVER to -100600 or 8002!
    const g1Deliveries = delivered.filter((d) => d.text.includes("تکلیف اختصاصی گروه ۱"));
    expect(g1Deliveries.map((d) => d.chat_id)).toEqual([8001]);

    // Group 2 reminder went ONLY to 8002 DM and dedicated Group 2 Telegram chat (-100602), NEVER to -100600 or 8001!
    const g2Deliveries = delivered.filter((d) => d.text.includes("تکلیف اختصاصی گروه ۲"));
    expect(g2Deliveries.map((d) => d.chat_id).sort((a, b) => a - b)).toEqual([-100602, 8002]);

    // Shared reminder went ONLY to primary Telegram group (-100600)
    const sharedDeliveries = delivered.filter((d) => d.text.includes("امتحان مشترک میان‌ترم"));
    expect(sharedDeliveries.map((d) => d.chat_id)).toEqual([-100600]);

    // Blocked user 8003 must have dm_blocked = 1
    const blocked = await env.DB.prepare("SELECT dm_blocked FROM users WHERE telegram_user_id = 8003").first<{ dm_blocked: number }>();
    expect(blocked?.dm_blocked).toBe(1);

    // Scheduled Cron sweep at T-24h (now + 49h 5s) verifies 24h reminders also fire without leaking
    delivered.length = 0;
    const at24h = new Date(now.getTime() + 49 * 3600_000 + 5000);
    const controller24 = createScheduledController({ cron: "* * * * *", scheduledTime: at24h.getTime() });
    const ctx24 = createExecutionContext();
    await worker.scheduled(controller24, env, ctx24);
    await waitOnExecutionContext(ctx24);
    expect(delivered.filter((d) => d.text.includes("تکلیف اختصاصی گروه ۱")).map((d) => d.chat_id)).toEqual([8001]);
    expect(delivered.filter((d) => d.text.includes("تکلیف اختصاصی گروه ۲")).map((d) => d.chat_id).sort((a, b) => a - b)).toEqual([-100602, 8002]);
    expect(delivered.filter((d) => d.text.includes("امتحان مشترک میان‌ترم")).map((d) => d.chat_id)).toEqual([-100600]);

    // Duplicate prevention: running processDueReminders immediately again sends zero duplicates
    delivered.length = 0;
    const dupSweep = await processDueReminders(env, new Date(at24h.getTime() + 30_000));
    expect(dupSweep.sent).toBe(0);
    expect(delivered).toHaveLength(0);

    vi.useRealTimers();
  });

  it("E. triggers welcome menu on standalone 'گومبا' while preserving user section & active wizard", async () => {
    const sent: Array<{ chat_id: number; text: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as { chat_id: number; text: string };
        sent.push(body);
        return Response.json({ ok: true, result: { message_id: 950 + sent.length } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO users (telegram_user_id, first_name, display_name, language, private_chat_id, created_at, updated_at) VALUES (640422972, 'مدیر', 'مدیر', 'fa', 640422972, ?, ?), (9001, 'امیر', 'امیر', 'fa', 9001, ?, ?)",
    )
      .bind(now, now, now, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO workspaces (id, slug, title, timezone, primary_telegram_chat_id, default_reminder_offsets_json, class_reminder_minutes, created_by, created_at, updated_at) VALUES (1, 'ws-goomba', 'کلاس', 'Asia/Tehran', -100700, '[4320,1440]', 30, 640422972, ?, ?)",
    )
      .bind(now, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO groups (telegram_chat_id, workspace_id, title, chat_type, timezone, language, is_authorized, default_reminder_offsets_json, class_reminder_minutes, settings_json, created_at, updated_at) VALUES (-100700, 1, 'گروه تست', 'supergroup', 'Asia/Tehran', 'fa', 1, '[4320,1440]', 30, '{}', ?, ?)",
    )
      .bind(now, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO academic_sections (id, workspace_id, code, title, sort_order, is_active, created_at, updated_at) VALUES (1, 1, 'g1', 'گروه ۱', 1, 1, ?, ?)",
    )
      .bind(now, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO workspace_members (workspace_id, user_id, section_id, role, is_group_verified, created_at, updated_at) VALUES (1, 9001, 1, 'student', 1, ?, ?)",
    )
      .bind(now, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO group_members (chat_id, user_id, role, is_verified, added_by, created_at, updated_at) VALUES (-100700, 9001, 'student', 1, 9001, ?, ?)",
    )
      .bind(now, now)
      .run();

    // 1. Standalone "گومبا" in private chat -> opens main menu, keeps section_id = 1
    await exports.default.fetch(
      webhookRequest({
        update_id: 80001,
        message: {
          message_id: 1,
          date: 1800000000,
          chat: { id: 9001, type: "private" },
          from: { id: 9001, is_bot: false, first_name: "امیر" },
          text: "  گومبا  ",
        },
      }),
    );
    expect(sent[0].text).toContain("دستیار درسی");
    const mem = await env.DB.prepare("SELECT section_id FROM workspace_members WHERE user_id = 9001").first<{ section_id: number }>();
    expect(mem?.section_id).toBe(1);

    // 2. Standalone "گومبا" in authorized group -> opens menu
    await exports.default.fetch(
      webhookRequest({
        update_id: 80002,
        message: {
          message_id: 2,
          date: 1800000001,
          chat: { id: -100700, type: "supergroup", title: "گروه تست" },
          from: { id: 9001, is_bot: false, first_name: "امیر" },
          text: "گومبا",
        },
      }),
    );
    expect(sent[1].chat_id).toBe(-100700);
    expect(sent[1].text).toContain("دستیار درسی");

    // 3. Unrelated text containing گومبا must NOT trigger welcome menu
    const beforeCount = sent.length;
    await exports.default.fetch(
      webhookRequest({
        update_id: 80003,
        message: {
          message_id: 3,
          date: 1800000002,
          chat: { id: -100700, type: "supergroup", title: "گروه تست" },
          from: { id: 9001, is_bot: false, first_name: "امیر" },
          text: "سلام بچه‌ها گومبایا خوبه",
        },
      }),
    );
    expect(sent.length).toBe(beforeCount);

    // 4. Mid-wizard "گومبا" preserves active conversation_states
    const midSession = createWizardSession("add_task", "due", 1, {
      recordType: "assignment",
      title: "تمرین ۵",
      timezone: "Asia/Tehran",
      offsetsMinutes: [1440],
      sourceMessageId: 1,
      sourceChatId: 9001,
      sourceText: "تمرین ۵",
    });
    midSession.history = ["title"];
    await saveWizardSession(env.DB, 9001, 9001, midSession, 1);

    await exports.default.fetch(
      webhookRequest({
        update_id: 80004,
        message: {
          message_id: 4,
          date: 1800000005,
          chat: { id: 9001, type: "private" },
          from: { id: 9001, is_bot: false, first_name: "امیر" },
          text: "گومبا",
        },
      }),
    );
    expect(sent[sent.length - 1].text).toContain("مرحله نیمه‌تمام");
    const stillActive = await env.DB.prepare("SELECT state_type FROM conversation_states WHERE chat_id = 9001 AND user_id = 9001").first<{ state_type: string }>();
    expect(stillActive?.state_type).toBe("wiz:add_task:due");
  });
});
