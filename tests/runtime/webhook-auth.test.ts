import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hmacSha256Hex } from "../../src/lib/crypto";

function webhookRequest(body: unknown, secret = "test-webhook-secret"): Request {
  return new Request("https://study-assistant-bot.example.workers.dev/telegram/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": secret,
    },
    body: JSON.stringify(body),
  });
}

describe("Webhook authentication, idempotency, setup, and RBAC", () => {
  beforeEach(async () => {
    await env.DB.exec(
      "DELETE FROM processed_updates; DELETE FROM conversation_states; DELETE FROM rate_limits; DELETE FROM reminder_deliveries; DELETE FROM reminders; DELETE FROM assignments; DELETE FROM materials; DELETE FROM upload_jobs; DELETE FROM class_schedules; DELETE FROM courses; DELETE FROM professors; DELETE FROM workspace_members; DELETE FROM academic_sections; DELETE FROM group_members; DELETE FROM groups; DELETE FROM workspaces; DELETE FROM users; DELETE FROM bot_config;",
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("responds healthy on GET /health without leaking secrets", async () => {
    const res = await exports.default.fetch("https://study-assistant-bot.example.workers.dev/health");
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(JSON.stringify(json)).not.toContain("test-bot-token");
  });

  it("rejects Telegram webhook requests with invalid or missing secret token", async () => {
    const badRes = await exports.default.fetch(webhookRequest({ update_id: 1 }, "wrong-secret"));
    expect(badRes.status).toBe(401);
  });

  it("allows /setup only by verified Telegram group admin and deduplicates repeat update_id", async () => {
    let sendCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/getChatMember")) {
        return Response.json({
          ok: true,
          result: { status: "administrator", user: { id: 1001, is_bot: false, first_name: "Ali" } },
        });
      }
      if (url.endsWith("/getMe")) {
        return Response.json({
          ok: true,
          result: {
            id: 9999,
            is_bot: true,
            first_name: "Goomba",
            username: "lazygoombabot",
            can_read_all_group_messages: false,
          },
        });
      }
      if (url.endsWith("/sendMessage")) {
        sendCount++;
        return Response.json({ ok: true, result: { message_id: 50 + sendCount } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const update = {
      update_id: 90001,
      message: {
        message_id: 10,
        date: 1800000000,
        chat: { id: -100123456, type: "supergroup", title: "کلاس فرانسه" },
        from: { id: 1001, is_bot: false, first_name: "Ali", username: "ali_admin" },
        text: "/setup",
      },
    };

    const res1 = await exports.default.fetch(webhookRequest(update));
    expect(res1.status).toBe(200);
    expect(sendCount).toBe(1);

    // Duplicate update_id must be deduplicated cleanly
    const res2 = await exports.default.fetch(webhookRequest(update));
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { deduplicated?: boolean };
    expect(body2.deduplicated).toBe(true);
    expect(sendCount).toBe(1);

    const grp = await env.DB.prepare("SELECT is_authorized FROM groups WHERE telegram_chat_id = ?")
      .bind(-100123456)
      .first<{ is_authorized: number }>();
    expect(grp?.is_authorized).toBe(1);

    const member = await env.DB.prepare("SELECT role FROM group_members WHERE chat_id = ? AND user_id = ?")
      .bind(-100123456, 1001)
      .first<{ role: string }>();
    expect(member?.role).toBe("admin");
  });

  it("denies /setup from a non-admin group member", async () => {
    const sentTexts: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/getChatMember")) {
        return Response.json({
          ok: true,
          result: { status: "member", user: { id: 2002, is_bot: false, first_name: "Student" } },
        });
      }
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        sentTexts.push(body.text);
        return Response.json({ ok: true, result: { message_id: 77 } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await exports.default.fetch(
      webhookRequest({
        update_id: 90002,
        message: {
          message_id: 11,
          date: 1800000000,
          chat: { id: -100999, type: "supergroup", title: "Random Group" },
          from: { id: 2002, is_bot: false, first_name: "Student" },
          text: "/setup",
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(sentTexts[0]).toContain("تنها مدیر");
  });

  it("blocks banned users without replying in group", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO groups (telegram_chat_id, title, chat_type, timezone, language, is_authorized, default_reminder_offsets_json, class_reminder_minutes, settings_json, created_at, updated_at) VALUES (-10055, 'Test', 'supergroup', 'Asia/Tehran', 'fa', 1, '[4320,1440]', 30, '{}', ?, ?)",
    ).bind(now, now).run();
    await env.DB.prepare(
      "INSERT INTO users (telegram_user_id, username, first_name, last_name, display_name, language, created_at, updated_at) VALUES (3003, 'banned', 'Bad', NULL, 'Bad', 'fa', ?, ?)",
    ).bind(now, now).run();
    await env.DB.prepare(
      "INSERT INTO group_members (chat_id, user_id, role, is_verified, added_by, created_at, updated_at) VALUES (-10055, 3003, 'banned', 1, 1001, ?, ?)",
    ).bind(now, now).run();

    let botReplied = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      botReplied = true;
      return Response.json({ ok: true, result: { message_id: 99 } });
    });

    await exports.default.fetch(
      webhookRequest({
        update_id: 90003,
        message: {
          message_id: 12,
          date: 1800000000,
          chat: { id: -10055, type: "supergroup", title: "Test" },
          from: { id: 3003, is_bot: false, first_name: "Bad" },
          text: "/today",
        },
      }),
    );

    expect(botReplied).toBe(false);
  });

  it("authenticates /internal/admin/sync-telegram via HMAC-SHA256 and registers bot commands & webhook", async () => {
    const unauth = await exports.default.fetch(
      new Request("https://study-assistant-bot.example.workers.dev/internal/admin/sync-telegram", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(unauth.status).toBe(401);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/getMe")) {
        return Response.json({ ok: true, result: { id: 123456789, is_bot: true, first_name: "StudyBot", username: "study_test_bot" } });
      }
      if (url.endsWith("/setMyCommands") || url.endsWith("/setWebhook")) {
        return Response.json({ ok: true, result: true });
      }
      if (url.endsWith("/getWebhookInfo")) {
        return Response.json({ ok: true, result: { url: "https://study-assistant-bot.example.workers.dev/telegram/webhook", pending_update_count: 0 } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const body = JSON.stringify({ action: "sync" });
    const ts = Math.floor(Date.now() / 1000);
    const sig = await hmacSha256Hex("test-callback-secret", `${ts}.${body}`);
    const res = await exports.default.fetch(
      new Request("https://study-assistant-bot.example.workers.dev/internal/admin/sync-telegram", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Callback-Timestamp": String(ts),
          "X-Callback-Signature": `sha256=${sig}`,
        },
        body,
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; bot?: { username?: string }; webhookSet: boolean };
    expect(json.ok).toBe(true);
    expect(json.bot?.username).toBe("study_test_bot");
    expect(json.webhookSet).toBe(true);
  });
});
