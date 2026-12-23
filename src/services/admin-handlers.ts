import {
  AssignmentRepo,
  BotConfigRepo,
  CourseAndProfessorRepo,
  GroupAndUserRepo,
  MaterialAndUploadRepo,
  ReminderRepo,
  ScheduleRepo,
  WorkspaceRepo,
} from "../db/repositories";
import { isValidIanaTimeZone, parseWeekdayName, PERSIAN_WEEKDAYS } from "../lib/jalali";
import { logger } from "../lib/logger";
import { escapeHtml, normalizePersianText, toPersianDigits, toSafeSlug } from "../lib/sanitize";
import type { InlineKeyboardButton, TelegramApiClient } from "../telegram/api";
import { adminMainKeyboard, adminScheduleListKeyboard } from "../telegram/keyboards";
import type { TelegramChat, TelegramMessage, TelegramUser } from "../types";
import { isTelegramGroupAdmin, isUserSystemAdmin, type AuthContext } from "./auth";
import { createWizardSession, saveWizardSession } from "./wizard-engine";
import { startAddCourseWizard, startEditScheduleStep } from "./wizard-handlers";

export async function handleSetupCommand(params: {
  env: Env;
  tg: TelegramApiClient;
  message: TelegramMessage;
  fromUser: TelegramUser;
}): Promise<void> {
  const { env, tg, message, fromUser } = params;
  const chat = message.chat;

  if (chat.type === "private") {
    await tg.sendMessage({
      chat_id: chat.id,
      text: [
        "ℹ️ دستور <code>/setup</code> برای اتصال <b>گروه تلگرام کلاس</b> به ربات است.",
        "اگر می‌خواهید پیش از اضافه‌کردن به گروه، درس‌ها و برنامه کلاسی را تنظیم کنید، از دکمه /admin یا «🛠 پنل مدیریت» همینجا استفاده کنید.",
      ].join("\n"),
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  const isTgAdmin = await isTelegramGroupAdmin(tg, chat.id, fromUser.id);
  const isSysAdmin = await isUserSystemAdmin(env.DB, fromUser.id, env.ADMIN_USER_IDS);

  if (!isTgAdmin && !isSysAdmin) {
    await tg.sendMessage({
      chat_id: chat.id,
      text: "⛔ تنها مدیر یا سازنده گروه تلگرام می‌تواند ربات را برای این گروه فعال کند.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  const authorizedCount = await GroupAndUserRepo.countAuthorizedGroups(env.DB);
  const existingGroup = await GroupAndUserRepo.getGroup(env.DB, chat.id);

  if (authorizedCount > 0 && existingGroup?.is_authorized !== 1 && !isSysAdmin) {
    await tg.sendMessage({
      chat_id: chat.id,
      text: "⛔ این ربات قبلاً به یک گروه اصلی متصل شده است. برای اتصال گروه جدید (یا گروه اختصاصی یکی از بخش‌ها)، مالک اصلی ربات باید در این گروه /setup را بزند.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  await GroupAndUserRepo.upsertUser(env.DB, fromUser);
  const ws = await WorkspaceRepo.ensureDefault(env.DB, {
    title: chat.title ?? "کلاس دانشگاه",
    timezone: env.DEFAULT_TIMEZONE || "Asia/Tehran",
    createdBy: fromUser.id,
  });

  const sections = await WorkspaceRepo.listSections(env.DB, ws.id, true);
  const group = await GroupAndUserRepo.upsertGroup(env.DB, chat, {
    timezone: ws.timezone || env.DEFAULT_TIMEZONE || "Asia/Tehran",
    isAuthorized: true,
    workspaceId: ws.id,
  });
  await GroupAndUserRepo.upsertMember(env.DB, group.telegram_chat_id, fromUser.id, "admin", fromUser.id);
  await GroupAndUserRepo.upsertWorkspaceMember(env.DB, ws.id, fromUser.id, {
    role: isSysAdmin ? "owner" : "admin",
    isGroupVerified: true,
  });
  await BotConfigRepo.setIfAbsent(env.DB, "owner_user_id", String(fromUser.id));

  if (!ws.primary_telegram_chat_id) {
    await WorkspaceRepo.updateSettings(env.DB, ws.id, { primaryTelegramChatId: group.telegram_chat_id });
  }

  let me = null;
  try {
    me = await tg.getMe();
    if (me?.username) {
      await BotConfigRepo.set(env.DB, "bot_username", me.username);
    }
  } catch (err) {
    logger.warn("getMe failed during /setup", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const privacyWarn =
    me && me.can_read_all_group_messages === false
      ? "\n\n⚠️ <b>نکته Privacy Mode:</b> ربات در این گروه پیام‌های دارای دستور (/...)، ریپلای، منشن و کپشن را دریافت می‌کند؛ برای دریافت کلمه تنها <code>گومبا</code> یا پیام‌های عادی، در @BotFather مقدار Privacy Mode را Disable کنید یا ربات را Admin گروه نمایید."
      : "";

  const reply = [
    "✅ <b>اتصال گروه با موفقیت انجام شد!</b>",
    "",
    `🏫 <b>گروه:</b> ${escapeHtml(group.title ?? String(group.telegram_chat_id))}`,
    `🆔 <b>شناسه گروه:</b> <code>${group.telegram_chat_id}</code>`,
    `📚 <b>محیط درسی متصل:</b> ${escapeHtml(ws.title)}`,
    `👤 <b>مدیر:</b> ${escapeHtml(fromUser.first_name)} (<code>${fromUser.id}</code>)`,
    privacyWarn,
    "",
    "اگر این گروه تلگرام فقط مخصوص یکی از گروه‌های کلاسی (مثلاً گروه ۱ یا گروه ۲) است، پایین انتخاب کنید:",
  ].join("\n");

  const linkRow = sections.map((s) => ({
    text: `فقط ${s.title}`,
    callback_data: `adm:link_grp_sec:${s.id}`,
  }));

  await tg.sendMessage({
    chat_id: chat.id,
    text: reply,
    parse_mode: "HTML",
    reply_to_message_id: message.message_id,
    reply_markup: {
      inline_keyboard: [
        [{ text: "🌐 گروه اصلی کل کلاس (مشترک)", callback_data: "adm:link_grp_sec:main" }],
        linkRow,
        [{ text: "🛠 پنل مدیریت", callback_data: "adm:menu" }],
      ],
    },
  });
}

export async function handleAdminCommand(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  message: TelegramMessage;
  argsText: string;
}): Promise<void> {
  const { env, tg, auth, message, argsText } = params;
  const chat = message.chat;

  if (!auth.isAdmin) {
    await tg.sendMessage({
      chat_id: chat.id,
      text: "⛔ این بخش فقط برای مدیران تاییدشده در دسترس است.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  const ws = auth.workspace;
  const trimmed = normalizePersianText(argsText);
  if (!trimmed) {
    await tg.sendMessage({
      chat_id: chat.id,
      text: buildAdminHelpText(ws.timezone, ws.class_reminder_minutes, auth.isPrivateChat, Boolean(ws.primary_telegram_chat_id)),
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
      reply_markup: adminMainKeyboard(auth.isPrivateChat),
    });
    return;
  }

  const [subcmd, ...rest] = trimmed.split(" ");
  const restStr = rest.join(" ").trim();

  if (subcmd === "add_course") {
    if (!restStr || !restStr.includes("|")) {
      await startAddCourseWizard({
        db: env.DB,
        tg,
        auth,
        chatId: chat.id,
        replyToMessageId: message.message_id,
        prefill: restStr ? { title: restStr } : undefined,
      });
      return;
    }
    await executeLegacyAddCourse(env.DB, tg, auth, chat.id, message.message_id, restStr);
    return;
  }

  if (subcmd === "del_course") {
    const id = Number.parseInt(restStr, 10);
    if (!Number.isFinite(id)) {
      await tg.sendMessage({ chat_id: chat.id, text: "فرمت صحیح: <code>/admin del_course شناسه_درس</code>", parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }
    const ok = await CourseAndProfessorRepo.deleteCourse(env.DB, ws.id, id, true);
    await tg.sendMessage({
      chat_id: chat.id,
      text: ok ? `✅ درس #${id} غیرفعال/حذف شد.` : "❌ درسی با این شناسه پیدا نشد.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  if (subcmd === "add_schedule") {
    if (!restStr || !restStr.includes("|")) {
      await startAddCourseWizard({
        db: env.DB,
        tg,
        auth,
        chatId: chat.id,
        replyToMessageId: message.message_id,
        prefill: restStr ? { title: restStr } : undefined,
      });
      return;
    }
    await executeLegacyAddSchedule(env.DB, tg, auth, chat.id, message.message_id, restStr);
    return;
  }

  if (subcmd === "del_schedule") {
    const id = Number.parseInt(restStr, 10);
    if (!Number.isFinite(id)) {
      await tg.sendMessage({ chat_id: chat.id, text: "فرمت صحیح: <code>/admin del_schedule شناسه_برنامه</code>", parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }
    const ok = await ScheduleRepo.delete(env.DB, ws.id, id, true);
    await tg.sendMessage({
      chat_id: chat.id,
      text: ok ? `✅ جلسه کلاسی #${id} حذف شد.` : "❌ جلسه‌ای با این شناسه پیدا نشد.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  if (subcmd === "timezone") {
    if (!restStr || !isValidIanaTimeZone(restStr)) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: "❌ منطقه زمانی نامعتبر است. مثال: <code>/admin timezone Asia/Tehran</code>",
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
      });
      return;
    }
    await WorkspaceRepo.updateSettings(env.DB, ws.id, { timezone: restStr });
    await tg.sendMessage({
      chat_id: chat.id,
      text: `✅ منطقه زمانی به <code>${escapeHtml(restStr)}</code> تغییر یافت.`,
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  if (subcmd === "class_reminder") {
    const mins = Number.parseInt(restStr, 10);
    if (!Number.isFinite(mins) || mins < 0 || mins > 240) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: "❌ مقدار باید بین ۰ تا ۲۴۰ دقیقه باشد.",
        reply_to_message_id: message.message_id,
      });
      return;
    }
    await WorkspaceRepo.updateSettings(env.DB, ws.id, { classReminderMinutes: mins });
    await tg.sendMessage({
      chat_id: chat.id,
      text: mins === 0
        ? "✅ یادآوری پیش از شروع کلاس غیرفعال شد."
        : `✅ یادآوری پیش از کلاس روی <b>${toPersianDigits(mins)} دقیقه</b> تنظیم شد.`,
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  if (subcmd === "default_offsets") {
    const hours = restStr
      .split(",")
      .map((s) => Number.parseFloat(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0 && n <= 720);
    if (hours.length === 0) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: "❌ مثال صحیح (بر حسب ساعت): <code>/admin default_offsets 72,24</code>",
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
      });
      return;
    }
    const mins = hours.map((h) => Math.round(h * 60));
    await WorkspaceRepo.updateSettings(env.DB, ws.id, { defaultReminderOffsets: mins });
    await tg.sendMessage({
      chat_id: chat.id,
      text: `✅ زمان‌بندی پیش‌فرض یادآوری تکالیف روی ${hours.map((h) => toPersianDigits(h)).join(" و ")} ساعت قبل تنظیم شد.`,
      reply_to_message_id: message.message_id,
    });
    return;
  }

  if (subcmd === "promote" || subcmd === "demote" || subcmd === "ban" || subcmd === "unban") {
    const targetId = Number.parseInt(restStr, 10);
    if (!Number.isFinite(targetId)) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: `فرمت صحیح: <code>/admin ${subcmd} شناسه_عددی_کاربر</code>`,
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
      });
      return;
    }
    const newRole = subcmd === "promote" ? "admin" : subcmd === "ban" ? "banned" : "student";
    await env.DB.prepare(
      `INSERT OR IGNORE INTO users (telegram_user_id, username, first_name, last_name, display_name, language, dm_notifications_enabled, dm_blocked, created_at, updated_at)
       VALUES (?, NULL, NULL, NULL, ?, 'fa', 1, 0, ?, ?)`,
    )
      .bind(targetId, `کاربر ${targetId}`, new Date().toISOString(), new Date().toISOString())
      .run();
    await GroupAndUserRepo.upsertWorkspaceMember(env.DB, ws.id, targetId, { role: newRole });
    if (ws.primary_telegram_chat_id) {
      await GroupAndUserRepo.upsertMember(env.DB, ws.primary_telegram_chat_id, targetId, newRole, auth.user.telegram_user_id);
    }
    await tg.sendMessage({
      chat_id: chat.id,
      text: `✅ نقش کاربر <code>${targetId}</code> به <b>${newRole}</b> تغییر یافت.`,
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  if (subcmd === "users") {
    const members = await GroupAndUserRepo.listWorkspaceMembers(env.DB, ws.id);
    const lines = ["👥 <b>اعضای ثبت‌شده:</b>", ""];
    for (const m of members.slice(0, 30)) {
      const uname = m.username ? ` (@${escapeHtml(m.username)})` : "";
      const sec = m.section_title ? ` [${escapeHtml(m.section_title)}]` : "";
      const dm = m.private_chat_id && m.dm_blocked === 0 ? "📩" : "⚠️بدون پی‌وی";
      lines.push(`• <code>${m.user_id}</code> — ${escapeHtml(m.display_name)}${uname}${sec} (${m.role}) ${dm}`);
    }
    await tg.sendMessage({ chat_id: chat.id, text: lines.join("\n"), parse_mode: "HTML", reply_to_message_id: message.message_id });
    return;
  }

  if (subcmd === "authorize_group") {
    if (!auth.isSystemAdmin) {
      await tg.sendMessage({ chat_id: chat.id, text: "⛔ تنها مالک اصلی ربات می‌تواند گروه جدید تایید کند.", reply_to_message_id: message.message_id });
      return;
    }
    const targetChatId = Number.parseInt(restStr, 10);
    if (!Number.isFinite(targetChatId)) {
      await tg.sendMessage({ chat_id: chat.id, text: "فرمت: <code>/admin authorize_group -100123456789</code>", parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }
    await GroupAndUserRepo.upsertGroup(
      env.DB,
      { id: targetChatId, type: "supergroup", title: `Group ${targetChatId}` } as TelegramChat,
      { isAuthorized: true, timezone: ws.timezone, workspaceId: ws.id },
    );
    await GroupAndUserRepo.upsertMember(env.DB, targetChatId, auth.user.telegram_user_id, "admin", auth.user.telegram_user_id);
    await tg.sendMessage({ chat_id: chat.id, text: `✅ گروه <code>${targetChatId}</code> مجاز شد.`, parse_mode: "HTML", reply_to_message_id: message.message_id });
    return;
  }

  if (subcmd === "del_task") {
    const taskId = Number.parseInt(restStr, 10);
    if (!Number.isFinite(taskId)) {
      await tg.sendMessage({ chat_id: chat.id, text: "فرمت: <code>/admin del_task شناسه_تکلیف</code>", parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }
    const ok = await AssignmentRepo.updateStatus(env.DB, ws.id, taskId, "canceled", true);
    if (ok) await ReminderRepo.cancelPendingForAssignment(env.DB, taskId);
    await tg.sendMessage({
      chat_id: chat.id,
      text: ok ? `✅ رکورد #${taskId} لغو و یادآورهای آن متوقف شد.` : "❌ رکوردی با این شناسه پیدا نشد.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  await tg.sendMessage({
    chat_id: chat.id,
    text: buildAdminHelpText(ws.timezone, ws.class_reminder_minutes, auth.isPrivateChat, Boolean(ws.primary_telegram_chat_id)),
    parse_mode: "HTML",
    reply_to_message_id: message.message_id,
    reply_markup: adminMainKeyboard(auth.isPrivateChat),
  });
}

export async function handleAdminCallback(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  messageId: number;
  data: string;
}): Promise<string | undefined> {
  const { env, tg, auth, chatId, messageId, data } = params;
  if (!auth.isAdmin) {
    return "⛔ فقط مدیران دسترسی دارند.";
  }
  const ws = auth.workspace;

  if (data === "adm:menu") {
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: buildAdminHelpText(ws.timezone, ws.class_reminder_minutes, auth.isPrivateChat, Boolean(ws.primary_telegram_chat_id)),
      parse_mode: "HTML",
      reply_markup: adminMainKeyboard(auth.isPrivateChat),
    });
    return;
  }

  if (data === "adm:add_course") {
    await startAddCourseWizard({ db: env.DB, tg, auth, chatId, editMessageId: messageId });
    return;
  }

  if (data.startsWith("adm:add_more_sched:")) {
    const courseId = Number.parseInt(data.slice("adm:add_more_sched:".length), 10);
    const course = await CourseAndProfessorRepo.getCourseById(env.DB, ws.id, courseId, true);
    if (!course) return "درس پیدا نشد.";
    await startAddCourseWizard({
      db: env.DB,
      tg,
      auth,
      chatId,
      editMessageId: messageId,
      prefill: { title: course.title, professorName: course.professor_name ?? null },
    });
    return;
  }

  if (data === "adm:sched_list") {
    const schedules = await ScheduleRepo.list(env.DB, ws.id, { isWorkspaceId: true });
    if (schedules.length === 0) {
      await tg.editMessageText({
        chat_id: chatId,
        message_id: messageId,
        text: "📆 هنوز هیچ جلسه کلاسی ثبت نشده است. برای ثبت اولین درس دکمه زیر را بزنید:",
        reply_markup: {
          inline_keyboard: [
            [{ text: "➕ افزودن درس و کلاس", callback_data: "adm:add_course" }],
            [{ text: "🔙 پنل مدیریت", callback_data: "adm:menu" }],
          ],
        },
      });
      return;
    }
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: "📆 <b>مدیریت برنامه کلاسی</b>\nروی هر جلسه بزنید تا آن را ویرایش یا حذف کنید:",
      parse_mode: "HTML",
      reply_markup: adminScheduleListKeyboard(schedules),
    });
    return;
  }

  if (data.startsWith("adm:sched_edit:")) {
    const schedId = Number.parseInt(data.slice("adm:sched_edit:".length), 10);
    const s = await ScheduleRepo.getById(env.DB, ws.id, schedId, true);
    if (!s) return "جلسه پیدا نشد.";
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: [
        `📘 <b>${escapeHtml(s.course_title ?? "درس")}</b>`,
        `👥 گروه: <b>${escapeHtml(s.section_title ?? "هر دو گروه")}</b>`,
        `📅 روز: <b>${PERSIAN_WEEKDAYS[s.weekday]}</b>`,
        `🕒 ساعت: <b>${toPersianDigits(s.start_time)} تا ${toPersianDigits(s.end_time)}</b>`,
      ].join("\n"),
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "📅 تغییر روز", callback_data: `adm:se_f:${s.id}:weekday` },
            { text: "🕒 تغییر ساعت", callback_data: `adm:se_f:${s.id}:time_start` },
          ],
          [
            { text: "👥 تغییر گروه", callback_data: `adm:se_f:${s.id}:section` },
            { text: "🗑 حذف جلسه", callback_data: `adm:del_sched:${s.id}` },
          ],
          [{ text: "🔙 لیست برنامه‌ها", callback_data: "adm:sched_list" }],
        ],
      },
    });
    return;
  }

  if (data.startsWith("adm:se_f:")) {
    const [, , idStr, field] = data.split(":");
    const schedId = Number.parseInt(idStr ?? "", 10);
    const s = await ScheduleRepo.getById(env.DB, ws.id, schedId, true);
    if (!s) return "جلسه پیدا نشد.";
    await startEditScheduleStep({
      db: env.DB,
      tg,
      auth,
      chatId,
      messageId,
      schedule: s,
      field: field as "weekday" | "time_start" | "section",
    });
    return;
  }

  if (data === "adm:del_course_menu") {
    const courses = await CourseAndProfessorRepo.listCourses(env.DB, ws.id, { activeOnly: true, isWorkspaceId: true });
    if (courses.length === 0) return "هنوز درسی ثبت نشده است.";
    const buttons = courses.map((c) => [
      { text: `🗑 حذف ${c.title}`, callback_data: `adm:del_course:${c.id}` },
    ]);
    buttons.push([{ text: "🔙 بازگشت", callback_data: "adm:menu" }]);
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: "🗑 کدام درس غیرفعال/حذف شود؟",
      reply_markup: { inline_keyboard: buttons },
    });
    return;
  }

  if (data.startsWith("adm:del_course:")) {
    const courseId = Number.parseInt(data.slice("adm:del_course:".length), 10);
    await CourseAndProfessorRepo.deleteCourse(env.DB, ws.id, courseId, true);
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: "✅ درس با موفقیت حذف شد.",
      reply_markup: adminMainKeyboard(auth.isPrivateChat),
    });
    return "حذف شد";
  }

  if (data.startsWith("adm:del_sched:")) {
    const schedId = Number.parseInt(data.slice("adm:del_sched:".length), 10);
    await ScheduleRepo.delete(env.DB, ws.id, schedId, true);
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: "✅ جلسه کلاسی حذف شد.",
      reply_markup: adminMainKeyboard(auth.isPrivateChat),
    });
    return "حذف شد";
  }

  if (data === "adm:sections") {
    const members = await GroupAndUserRepo.listWorkspaceMembers(env.DB, ws.id);
    const lines = [
      "🏫 <b>مدیریت گروه‌های کلاسی</b>",
      "",
      `قفل تغییر گروه توسط دانشجو: <b>${ws.section_change_locked ? "🔒 قفل" : "🔓 باز"}</b>`,
      "",
    ];
    for (const s of auth.sections) {
      const cnt = members.filter((m) => m.section_id === s.id && m.role !== "banned").length;
      const tgLink = s.telegram_chat_id ? ` | گروه تلگرام اختصاصی: <code>${s.telegram_chat_id}</code>` : "";
      lines.push(`• <b>${escapeHtml(s.title)}</b> — ${toPersianDigits(cnt)} دانشجو${tgLink}`);
    }
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: lines.join("\n"),
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "➕ افزودن گروه کلاسی جدید", callback_data: "adm:add_section" }],
          [
            {
              text: ws.section_change_locked ? "🔓 باز کردن تغییر گروه" : "🔒 قفل کردن تغییر گروه",
              callback_data: "adm:toggle_sec_lock",
            },
          ],
          [{ text: "🔙 پنل مدیریت", callback_data: "adm:menu" }],
        ],
      },
    });
    return;
  }

  if (data === "adm:add_section") {
    const session = createWizardSession("manage_sections", "title", ws.id, { action: "add_section" }, messageId);
    await saveWizardSession(env.DB, chatId, auth.user.telegram_user_id, session, messageId);
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: "🏫 نام گروه کلاسی جدید را بنویسید (مثلاً: <code>گروه ۳</code>):\n\nبرای لغو «انصراف» یا /cancel بزنید.",
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "❌ انصراف", callback_data: `wiz:cancel:${session.token}` }]] },
    });
    return;
  }

  if (data === "adm:toggle_sec_lock") {
    const next = ws.section_change_locked === 0;
    await WorkspaceRepo.updateSettings(env.DB, ws.id, { sectionChangeLocked: next });
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: next
        ? "🔒 تغییر گروه کلاسی توسط دانشجویان قفل شد (فقط مدیران می‌توانند گروه دانشجو را تغییر دهند)."
        : "🔓 دانشجویان می‌توانند گروه کلاسی خود را از بخش تنظیمات تغییر دهند.",
      reply_markup: adminMainKeyboard(auth.isPrivateChat),
    });
    return "ذخیره شد";
  }

  if (data === "adm:members") {
    const members = await GroupAndUserRepo.listWorkspaceMembers(env.DB, ws.id);
    const lines = ["👥 <b>اعضای ثبت‌شده و گروه‌بندی</b>", ""];
    const rows: InlineKeyboardButton[][] = [];
    for (const m of members.slice(0, 12)) {
      const sec = m.section_title ?? "تعیین‌نشده";
      const dm = m.private_chat_id && m.dm_blocked === 0 ? "📩" : "⚠️بدون پی‌وی";
      lines.push(`• ${escapeHtml(m.display_name)} — ${escapeHtml(sec)} [${m.role}] ${dm}`);
      rows.push([{ text: `👤 ${m.display_name} (${sec})`, callback_data: `adm:mem_edit:${m.user_id}` }]);
    }
    rows.push([{ text: "🔙 پنل مدیریت", callback_data: "adm:menu" }]);
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: lines.join("\n"),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: rows },
    });
    return;
  }

  if (data.startsWith("adm:mem_edit:")) {
    const targetId = Number.parseInt(data.slice("adm:mem_edit:".length), 10);
    const m = await GroupAndUserRepo.getWorkspaceMember(env.DB, ws.id, targetId);
    const user = await GroupAndUserRepo.getUser(env.DB, targetId);
    if (!m || !user) return "کاربر پیدا نشد.";
    const secButtons = auth.sections.map((s) => ({
      text: `${m.section_id === s.id ? "✅ " : ""}${s.title}`,
      callback_data: `adm:mem_sec:${targetId}:${s.id}`,
    }));
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: [
        `👤 <b>مدیریت عضو:</b> ${escapeHtml(user.display_name)} (<code>${targetId}</code>)`,
        `👥 گروه فعلی: <b>${escapeHtml(m.section_title ?? "انتخاب‌نشده")}</b>`,
        `🛡 نقش: <b>${m.role}</b>`,
        `📩 وضعیت پی‌وی: ${user.private_chat_id && user.dm_blocked === 0 ? "✅ متصل" : "⚠️ غیرفعال / Start نشده"}`,
      ].join("\n"),
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          secButtons,
          [{ text: m.role === "admin" ? "👤 تبدیل به دانشجو" : "⭐️ ارتقا به مدیر", callback_data: `adm:mem_role:${targetId}:${m.role === "admin" ? "student" : "admin"}` }],
          [{ text: "🔙 لیست اعضا", callback_data: "adm:members" }],
        ],
      },
    });
    return;
  }

  if (data.startsWith("adm:mem_sec:")) {
    const [, , uidStr, sidStr] = data.split(":");
    const targetId = Number.parseInt(uidStr ?? "", 10);
    const sectionId = Number.parseInt(sidStr ?? "", 10);
    await GroupAndUserRepo.upsertWorkspaceMember(env.DB, ws.id, targetId, { sectionId });
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: "✅ گروه کلاسی دانشجو با موفقیت تغییر داده شد.",
      reply_markup: { inline_keyboard: [[{ text: "🔙 لیست اعضا", callback_data: "adm:members" }]] },
    });
    return "تغییر یافت";
  }

  if (data.startsWith("adm:mem_role:")) {
    const [, , uidStr, roleStr] = data.split(":");
    const targetId = Number.parseInt(uidStr ?? "", 10);
    if (roleStr !== "admin" && roleStr !== "student") return "نامعتبر";
    await GroupAndUserRepo.upsertWorkspaceMember(env.DB, ws.id, targetId, { role: roleStr });
    if (ws.primary_telegram_chat_id) {
      await GroupAndUserRepo.upsertMember(env.DB, ws.primary_telegram_chat_id, targetId, roleStr, auth.user.telegram_user_id);
    }
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: `✅ نقش کاربر به <b>${roleStr === "admin" ? "مدیر" : "دانشجو"}</b> تغییر یافت.`,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "🔙 لیست اعضا", callback_data: "adm:members" }]] },
    });
    return "تغییر یافت";
  }

  if (data === "adm:group_link_menu" && !auth.isPrivateChat) {
    const secButtons = auth.sections.map((s) => ({
      text: `فقط ${s.title}`,
      callback_data: `adm:link_grp_sec:${s.id}`,
    }));
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: "🔗 این گروه تلگرام برای کدام بخش استفاده شود؟",
      reply_markup: {
        inline_keyboard: [
          [{ text: "🌐 گروه اصلی کل کلاس (اعلان‌های مشترک)", callback_data: "adm:link_grp_sec:main" }],
          secButtons,
          [{ text: "🔙 پنل مدیریت", callback_data: "adm:menu" }],
        ],
      },
    });
    return;
  }

  if (data.startsWith("adm:link_grp_sec:") && !auth.isPrivateChat) {
    const arg = data.slice("adm:link_grp_sec:".length);
    if (arg === "main") {
      await WorkspaceRepo.updateSettings(env.DB, ws.id, { primaryTelegramChatId: chatId });
      await GroupAndUserRepo.updateGroupSettings(env.DB, chatId, { workspaceId: ws.id, sectionId: null });
      await tg.editMessageText({
        chat_id: chatId,
        message_id: messageId,
        text: "✅ این گروه تلگرام به عنوان <b>گروه اصلی کل کلاس (اعلان‌های مشترک)</b> تنظیم شد.",
        parse_mode: "HTML",
        reply_markup: adminMainKeyboard(false),
      });
      return "متصل شد";
    }
    const sectionId = Number.parseInt(arg, 10);
    const sec = await WorkspaceRepo.updateSectionGroupLink(env.DB, ws.id, sectionId, chatId);
    if (!sec) return "گروه کلاسی پیدا نشد.";
    await GroupAndUserRepo.updateGroupSettings(env.DB, chatId, { workspaceId: ws.id, sectionId: sec.id });
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: `✅ این گروه تلگرام منحصراً به <b>${escapeHtml(sec.title)}</b> متصل شد.`,
      parse_mode: "HTML",
      reply_markup: adminMainKeyboard(false),
    });
    return "متصل شد";
  }

  if (data === "adm:class_rem_menu") {
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: `🔔 <b>تنظیمات یادآوری</b>\n\n🕒 یادآور اختیاری پیش از کلاس: <b>${ws.class_reminder_minutes > 0 ? `${toPersianDigits(ws.class_reminder_minutes)} دقیقه قبل` : "غیرفعال (اولویت با تکالیف)"}</b>`,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "🔕 خاموش (فقط تکالیف)", callback_data: "adm:set_crem:0" },
            { text: "۱۵ دقیقه قبل", callback_data: "adm:set_crem:15" },
          ],
          [
            { text: "۳۰ دقیقه قبل", callback_data: "adm:set_crem:30" },
            { text: "۶۰ دقیقه قبل", callback_data: "adm:set_crem:60" },
          ],
          [{ text: "🔙 پنل مدیریت", callback_data: "adm:menu" }],
        ],
      },
    });
    return;
  }

  if (data.startsWith("adm:set_crem:")) {
    const mins = Number.parseInt(data.slice("adm:set_crem:".length), 10);
    await WorkspaceRepo.updateSettings(env.DB, ws.id, { classReminderMinutes: mins });
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: mins === 0
        ? "✅ یادآور شروع کلاس خاموش شد (اولویت روی یادآوری تکالیف و ددلاین‌ها)."
        : `✅ یادآور پیش از شروع کلاس روی ${toPersianDigits(mins)} دقیقه تنظیم شد.`,
      reply_markup: adminMainKeyboard(auth.isPrivateChat),
    });
    return "ذخیره شد";
  }

  if (data === "adm:tz_menu") {
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: `🌍 منطقه زمانی فعلی: <code>${escapeHtml(ws.timezone)}</code>\nیک گزینه انتخاب کنید یا با <code>/admin timezone Area/City</code> تغییر دهید:`,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "🇮🇷 Asia/Tehran", callback_data: "adm:set_tz:Asia/Tehran" },
            { text: "🌐 UTC", callback_data: "adm:set_tz:UTC" },
          ],
          [
            {
              text: ws.allow_private_registration ? "🔓 ثبت عمومی پی‌وی: باز" : "🔒 ثبت عمومی پی‌وی: محدود به شخصی",
              callback_data: "adm:toggle_priv_reg",
            },
          ],
          [{ text: "🔙 پنل مدیریت", callback_data: "adm:menu" }],
        ],
      },
    });
    return;
  }

  if (data === "adm:toggle_priv_reg") {
    const next = ws.allow_private_registration === 0;
    await WorkspaceRepo.updateSettings(env.DB, ws.id, { allowPrivateRegistration: next });
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: next
        ? "✅ کاربران پی‌وی خارج از گروه هم می‌توانند برای گروه‌های کلاسی تکلیف ثبت کنند."
        : "✅ کاربران پی‌وی که هنوز عضو گروه درسی نشده‌اند، فقط یادآور شخصی ثبت می‌کنند.",
      reply_markup: adminMainKeyboard(auth.isPrivateChat),
    });
    return "ذخیره شد";
  }

  if (data.startsWith("adm:set_tz:")) {
    const tz = data.slice("adm:set_tz:".length);
    if (isValidIanaTimeZone(tz)) {
      await WorkspaceRepo.updateSettings(env.DB, ws.id, { timezone: tz });
      await tg.editMessageText({
        chat_id: chatId,
        message_id: messageId,
        text: `✅ منطقه زمانی به <code>${escapeHtml(tz)}</code> تغییر یافت.`,
        parse_mode: "HTML",
        reply_markup: adminMainKeyboard(auth.isPrivateChat),
      });
      return "تغییر یافت";
    }
    return "منطقه زمانی نامعتبر";
  }

  if (data === "adm:stats") {
    const [courses, schedules, assignments, materials, pendingReminders, members] = await Promise.all([
      CourseAndProfessorRepo.listCourses(env.DB, ws.id, { activeOnly: true, isWorkspaceId: true }),
      ScheduleRepo.list(env.DB, ws.id, { isWorkspaceId: true }),
      AssignmentRepo.list(env.DB, ws.id, { status: "active", limit: 100, isWorkspaceId: true }),
      MaterialAndUploadRepo.searchMaterials(env.DB, ws.id, { limit: 50, isWorkspaceId: true }),
      ReminderRepo.listPending(env.DB, ws.id, { limit: 100, isWorkspaceId: true }),
      GroupAndUserRepo.listWorkspaceMembers(env.DB, ws.id),
    ]);

    const statsText = [
      "📊 <b>آمار محیط درسی</b>",
      "",
      `🏫 گروه تلگرام اصلی: ${ws.primary_telegram_chat_id ? `<code>${ws.primary_telegram_chat_id}</code>` : "هنوز متصل نشده (پیکربندی خصوصی)"}`,
      `👥 اعضای ثبت‌شده: <b>${toPersianDigits(members.length)}</b>`,
      `📚 درس‌های فعال: <b>${toPersianDigits(courses.length)}</b>`,
      `📆 جلسات کلاسی هفتگی: <b>${toPersianDigits(schedules.length)}</b>`,
      `📝 تکالیف/اطلاعیه‌های فعال: <b>${toPersianDigits(assignments.length)}</b>`,
      `⏰ یادآورهای در صف: <b>${toPersianDigits(pendingReminders.length)}</b>`,
      `📁 فایل‌های گیت‌هاب: <b>${toPersianDigits(materials.length)}</b>`,
    ].join("\n");

    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: statsText,
      parse_mode: "HTML",
      reply_markup: adminMainKeyboard(auth.isPrivateChat),
    });
    return;
  }

  return undefined;
}

async function executeLegacyAddCourse(
  db: D1Database,
  tg: TelegramApiClient,
  auth: AuthContext,
  replyChatId: number,
  replyToMessageId: number,
  rawArgs: string,
): Promise<void> {
  const parts = rawArgs.split("|").map((p) => normalizePersianText(p));
  const title = parts[0];
  const profName = parts[1];
  const slugInput = parts[2];

  if (!title) {
    await tg.sendMessage({
      chat_id: replyChatId,
      text: "❌ نام درس مشخص نیست.",
      reply_to_message_id: replyToMessageId,
    });
    return;
  }

  let professorId: number | null = null;
  if (profName) {
    const prof = await CourseAndProfessorRepo.upsertProfessor(db, auth.workspace.id, profName, [], null, true);
    professorId = prof.id;
  }

  const course = await CourseAndProfessorRepo.createOrUpdateCourse(db, {
    workspaceId: auth.workspace.id,
    chatId: auth.workspace.primary_telegram_chat_id ?? null,
    title,
    slug: slugInput ? toSafeSlug(slugInput, "course") : undefined,
    professorId,
    createdBy: auth.user.telegram_user_id,
  });

  await tg.sendMessage({
    chat_id: replyChatId,
    text: [
      "✅ <b>درس با موفقیت ثبت شد:</b>",
      `📘 درس: <b>${escapeHtml(course.title)}</b> (<code>#${course.id}</code>)`,
      `📂 مسیر گیت‌هاب: <code>materials/${escapeHtml(course.slug)}/</code>`,
      course.professor_name ? `👨‍🏫 استاد: ${escapeHtml(course.professor_name)}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    parse_mode: "HTML",
    reply_to_message_id: replyToMessageId,
  });
}

async function executeLegacyAddSchedule(
  db: D1Database,
  tg: TelegramApiClient,
  auth: AuthContext,
  replyChatId: number,
  replyToMessageId: number,
  rawArgs: string,
): Promise<void> {
  const parts = rawArgs.split("|").map((p) => normalizePersianText(p));
  if (parts.length < 4) {
    await tg.sendMessage({
      chat_id: replyChatId,
      text: "❌ برای ثبت آسان و مرحله‌به‌مرحله برنامه کلاسی، فقط بزنید: <code>/admin add_course</code>",
      parse_mode: "HTML",
      reply_to_message_id: replyToMessageId,
    });
    return;
  }

  const [courseQuery, weekdayStr, startRaw, endRaw, location, notes] = parts;
  const weekday = parseWeekdayName(weekdayStr);
  if (weekday === null || !/^\d{1,2}:\d{2}$/.test(startRaw) || !/^\d{1,2}:\d{2}$/.test(endRaw)) {
    await tg.sendMessage({
      chat_id: replyChatId,
      text: "❌ روز هفته یا فرمت ساعت نامعتبر است.",
      reply_to_message_id: replyToMessageId,
    });
    return;
  }

  let course = await CourseAndProfessorRepo.findCourseByQuery(db, auth.workspace.id, courseQuery, true);
  if (!course) {
    course = await CourseAndProfessorRepo.createOrUpdateCourse(db, {
      workspaceId: auth.workspace.id,
      title: courseQuery,
      createdBy: auth.user.telegram_user_id,
    });
  }

  const sched = await ScheduleRepo.create(db, {
    workspaceId: auth.workspace.id,
    courseId: course.id,
    professorId: course.professor_id,
    weekday,
    startTime: padTime(startRaw),
    endTime: padTime(endRaw),
    location: location || null,
    notes: notes || null,
    timezone: auth.workspace.timezone,
    createdBy: auth.user.telegram_user_id,
  });

  await tg.sendMessage({
    chat_id: replyChatId,
    text: [
      "✅ <b>جلسه کلاسی ثبت شد:</b>",
      `📘 درس: <b>${escapeHtml(sched.course_title ?? course.title)}</b> (<code>#${sched.id}</code>)`,
      `📅 روز: <b>${PERSIAN_WEEKDAYS[sched.weekday]}</b>`,
      `🕒 ساعت: ${toPersianDigits(sched.start_time)} تا ${toPersianDigits(sched.end_time)}`,
      sched.location ? `📍 مکان: ${escapeHtml(sched.location)}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    parse_mode: "HTML",
    reply_to_message_id: replyToMessageId,
  });
}

function padTime(hhmm: string): string {
  const [h, m] = hhmm.split(":");
  return `${String(Number.parseInt(h, 10)).padStart(2, "0")}:${m.padStart(2, "0")}`;
}

function buildAdminHelpText(
  timezone: string,
  classReminderMinutes: number,
  isPrivateChat: boolean,
  hasMainGroup: boolean,
): string {
  return [
    "🛠 <b>پنل مدیریت دستیار درسی</b>",
    "",
    `🌍 منطقه زمانی: <code>${escapeHtml(timezone)}</code>`,
    `🕒 یادآور پیش از کلاس: <b>${classReminderMinutes > 0 ? `${toPersianDigits(classReminderMinutes)} دقیقه قبل` : "غیرفعال (اولویت روی تکالیف)"}</b>`,
    `🏫 اتصال گروه تلگرام: <b>${hasMainGroup ? "متصل" : "هنوز متصل نشده (پیکربندی پی‌وی فعال است)"}</b>`,
    "",
    isPrivateChat
      ? "می‌توانید همینجا درس‌ها، گروه‌های ۱ و ۲ و برنامه کلاسی را تنظیم کنید و بعد ربات را به گروه کلاس اضافه کنید."
      : "از دکمه‌های زیر برای ثبت مرحله‌به‌مرحله درس و مدیریت گروه‌ها استفاده کنید.",
  ].join("\n");
}
