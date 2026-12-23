import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hmacSha256Hex } from "../../src/lib/crypto";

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

describe("GitHub Actions metadata-only dispatch & authenticated D1 upload callback", () => {
  beforeEach(async () => {
    await env.DB.exec(
      "DELETE FROM materials; DELETE FROM upload_jobs; DELETE FROM processed_updates; DELETE FROM conversation_states; DELETE FROM rate_limits; DELETE FROM class_schedules; DELETE FROM courses; DELETE FROM professors; DELETE FROM workspace_members; DELETE FROM academic_sections; DELETE FROM group_members; DELETE FROM groups; DELETE FROM workspaces; DELETE FROM users; DELETE FROM bot_config;",
    );
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO workspaces (id, slug, title, timezone, language, default_reminder_offsets_json, class_reminder_minutes, section_change_locked, allow_private_registration, primary_telegram_chat_id, created_at, updated_at) VALUES (1, 'french-ws', 'French Group', 'Asia/Tehran', 'fa', '[4320,1440]', 30, 0, 0, -100300, ?, ?)",
    ).bind(now, now).run();
    await env.DB.prepare(
      "INSERT INTO groups (telegram_chat_id, title, chat_type, timezone, language, is_authorized, default_reminder_offsets_json, class_reminder_minutes, settings_json, workspace_id, created_at, updated_at) VALUES (-100300, 'French Group', 'supergroup', 'Asia/Tehran', 'fa', 1, '[4320,1440]', 30, '{}', 1, ?, ?)",
    ).bind(now, now).run();
    await env.DB.prepare(
      "INSERT INTO users (telegram_user_id, username, first_name, last_name, display_name, language, created_at, updated_at) VALUES (701, 'mohammad', 'محمد', NULL, 'محمد', 'fa', ?, ?)",
    ).bind(now, now).run();
    await env.DB.prepare(
      "INSERT INTO group_members (chat_id, user_id, role, is_verified, added_by, created_at, updated_at) VALUES (-100300, 701, 'student', 1, 701, ?, ?)",
    ).bind(now, now).run();
    await env.DB.prepare(
      "INSERT INTO courses (id, workspace_id, chat_id, section_id, code, slug, title, normalized_title, aliases_json, professor_id, notes, is_active, created_by, created_at, updated_at) VALUES (1, 1, -100300, NULL, 'FR', 'grammar', 'گرامر', 'گرامر', '[]', NULL, NULL, 1, 701, ?, ?)",
    ).bind(now, now).run();
    await env.DB.prepare(
      "INSERT INTO bot_config (key, value, updated_at) VALUES ('bot_username', 'study_test_bot', ?)",
    ).bind(now).run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("dispatches lightweight JSON metadata ONLY (no file download, no base64) and syncs D1 via HMAC callback", async () => {
    const tgReplies: string[] = [];
    const dispatchedRequests: Array<{ event_type: string; client_payload: { job: { id: string } } }> = [];
    let calledGetFile = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.includes("/getFile") || url.includes("/file/bot")) {
        calledGetFile = true;
        throw new Error("Worker must never download Telegram file bytes!");
      }
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        tgReplies.push(body.text);
        return Response.json({ ok: true, result: { message_id: 800 + tgReplies.length } });
      }
      if (url.endsWith("/editMessageText")) {
        return Response.json({ ok: true, result: true });
      }
      if (url === "https://api.github.com/repos/msk777980/holdbase/dispatches") {
        dispatchedRequests.push(JSON.parse(String(init?.body)) as (typeof dispatchedRequests)[number]);
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    await exports.default.fetch(
      webhookRequest({
        update_id: 301,
        message: {
          message_id: 55,
          date: 1800000000,
          chat: { id: -100300, type: "supergroup", title: "French Group" },
          from: { id: 701, is_bot: false, first_name: "محمد" },
          caption: "جزوه گرامر جلسه دوم",
          document: {
            file_id: "BQACAgQAAxkBAAIBZ123456",
            file_unique_id: "AgADZ123",
            file_name: "grammar-session-2.pdf",
            mime_type: "application/pdf",
            file_size: 245760,
          },
        },
      }),
    );

    expect(calledGetFile).toBe(false);
    expect(dispatchedRequests).toHaveLength(1);
    const dispatchedBody = dispatchedRequests[0];
    expect(dispatchedBody.event_type).toBe("telegram_material_upload");
    const serialized = JSON.stringify(dispatchedBody);
    expect(serialized.length).toBeLessThan(2048);
    expect(serialized).toContain("BQACAgQAAxkBAAIBZ123456");

    const clientPayload = dispatchedBody.client_payload;
    expect(Object.keys(clientPayload).length).toBeLessThanOrEqual(10);

    // Reject unauthenticated callback
    const unauthCb = await exports.default.fetch(
      new Request("https://study-assistant-bot.example.workers.dev/internal/upload-callback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ job_id: clientPayload.job.id, status: "completed" }),
      }),
    );
    expect(unauthCb.status).toBe(401);

    // Send authenticated HMAC-SHA256 callback simulating GitHub Actions runner completion
    const cbBody = JSON.stringify({
      job_id: clientPayload.job.id,
      status: "completed",
      sha256: "a".repeat(64),
      github_path: "materials/grammar/notes/2026-12-23_aaaaaaaa_grammar-session-2.pdf",
      github_url:
        "https://github.com/msk777980/holdbase/blob/main/materials/grammar/notes/2026-12-23_aaaaaaaa_grammar-session-2.pdf",
      commit_sha: "deadbeef1234",
      sanitized_filename: "2026-12-23_aaaaaaaa_grammar-session-2.pdf",
      file_size: 245760,
      telegram_notified: false,
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = await hmacSha256Hex("test-callback-secret", `${ts}.${cbBody}`);

    const okCb = await exports.default.fetch(
      new Request("https://study-assistant-bot.example.workers.dev/internal/upload-callback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Callback-Timestamp": String(ts),
          "X-Callback-Signature": `sha256=${sig}`,
        },
        body: cbBody,
      }),
    );
    expect(okCb.status).toBe(200);

    // Verify material search via natural language returns the verified GitHub URL
    await exports.default.fetch(
      webhookRequest({
        update_id: 302,
        message: {
          message_id: 56,
          date: 1800000010,
          chat: { id: -100300, type: "supergroup", title: "French Group" },
          from: { id: 701, is_bot: false, first_name: "محمد" },
          text: "جزوه گرامر رو برام پیدا کن",
        },
      }),
    );

    expect(tgReplies[1]).toContain("https://github.com/msk777980/holdbase/blob/main/materials/grammar/notes/");
    expect(tgReplies[1]).toContain("محمد");
  });

  it("rejects files over 20MB Telegram download limit and dangerous executables without dispatching", async () => {
    const replies: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        replies.push(body.text);
        return Response.json({ ok: true, result: { message_id: 900 + replies.length } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    await exports.default.fetch(
      webhookRequest({
        update_id: 303,
        message: {
          message_id: 60,
          date: 1800000000,
          chat: { id: -100300, type: "supergroup", title: "French Group" },
          from: { id: 701, is_bot: false, first_name: "محمد" },
          caption: "فایل حجیم",
          document: {
            file_id: "BIG1",
            file_unique_id: "UBIG1",
            file_name: "huge-video.pdf",
            mime_type: "application/pdf",
            file_size: 25 * 1024 * 1024,
          },
        },
      }),
    );
    expect(replies[0]).toContain("۲۰ مگابایت");

    await exports.default.fetch(
      webhookRequest({
        update_id: 304,
        message: {
          message_id: 61,
          date: 1800000001,
          chat: { id: -100300, type: "supergroup", title: "French Group" },
          from: { id: 701, is_bot: false, first_name: "محمد" },
          caption: "فایل اجرایی",
          document: {
            file_id: "EXE1",
            file_unique_id: "UEXE1",
            file_name: "notes.exe",
            mime_type: "application/octet-stream",
            file_size: 2048,
          },
        },
      }),
    );
    expect(replies[1]).toContain("مجاز نیست");
  });
});
