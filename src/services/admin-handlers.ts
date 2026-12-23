import {
  AssignmentRepo,
  BotConfigRepo,
  ConversationStateRepo,
  CourseAndProfessorRepo,
  GroupAndUserRepo,
  MaterialAndUploadRepo,
  ReminderRepo,
  ScheduleRepo,
} from "../db/repositories";
import { isValidIanaTimeZone, parseWeekdayName, PERSIAN_WEEKDAYS } from "../lib/jalali";
import { escapeHtml, normalizePersianText, toPersianDigits, toSafeSlug } from "../lib/sanitize";
import type { TelegramApiClient } from "../telegram/api";
import { adminMainKeyboard } from "../telegram/keyboards";
import type { TelegramChat, TelegramMessage, TelegramUser } from "../types";
import { isTelegramGroupAdmin, type AuthContext } from "./auth";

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
      text: "ℹ️ دستور /setup باید داخل گروه درسی (توسط مدیر یا سازنده گروه) اجرا شود.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  const isTgAdmin = await isTelegramGroupAdmin(tg, chat.id, fromUser.id);
  const currentOwner = await BotConfigRepo.get(env.DB, "owner_user_id");
  const isOwner = currentOwner !== null && currentOwner === String(fromUser.id);

  if (!isTgAdmin && !isOwner) {
    await tg.sendMessage({
      chat_id: chat.id,
      text: "⛔ تنها مدیر یا سازنده گروه تلگرام می‌تواند ربات را برای این گروه فعال کند.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  const authorizedCount = await GroupAndUserRepo.countAuthorizedGroups(env.DB);
  const existingGroup = await GroupAndUserRepo.getGroup(env.DB, chat.id);

  if (authorizedCount > 0 && existingGroup?.is_authorized !== 1 && !isOwner) {
    await tg.sendMessage({
      chat_id: chat.id,
      text: "⛔ این ربات قبلاً به یک گروه اصلی متصل شده است. برای فعال‌سازی گروه جدید، مالک اصلی ربات باید از /admin گروه را تایید کند.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  await GroupAndUserRepo.upsertUser(env.DB, fromUser);
  const group = await GroupAndUserRepo.upsertGroup(env.DB, chat, {
    timezone: env.DEFAULT_TIMEZONE || "Asia/Tehran",
    isAuthorized: true,
  });
  await GroupAndUserRepo.upsertMember(env.DB, group.telegram_chat_id, fromUser.id, "admin", fromUser.id);
  await BotConfigRepo.setIfAbsent(env.DB, "owner_user_id", String(fromUser.id));

  const reply = [
    "✅ <b>راه‌اندازی گروه با موفقیت انجام شد!</b>",
    "",
    `🏫 <b>گروه:</b> ${escapeHtml(group.title ?? String(group.telegram_chat_id))}`,
    `🆔 <b>شناسه گروه:</b> <code>${group.telegram_chat_id}</code>`,
    `👤 <b>مدیر ثبت‌شده:</b> ${escapeHtml(fromUser.first_name)} (<code>${fromUser.id}</code>)`,
    `🌍 <b>منطقه زمانی:</b> <code>${escapeHtml(group.timezone)}</code>`,
    "",
    "برای مدیریت درس‌ها و برنامه هفتگی از دستور /admin استفاده کنید، یا مستقیم با ربات گفت‌وگو کنید.",
  ].join("\n");

  await tg.sendMessage({
    chat_id: chat.id,
    text: reply,
    parse_mode: "HTML",
    reply_to_message_id: message.message_id,
    reply_markup: adminMainKeyboard(),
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

  if (!auth.isAdmin || !auth.activeGroup) {
    await tg.sendMessage({
      chat_id: chat.id,
      text: "⛔ این بخش فقط برای مدیران تاییدشده گروه در دسترس است.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  const groupId = auth.activeGroup.telegram_chat_id;
  const trimmed = normalizePersianText(argsText);
  if (!trimmed) {
    await tg.sendMessage({
      chat_id: chat.id,
      text: buildAdminHelpText(auth.activeGroup.timezone, auth.activeGroup.class_reminder_minutes),
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
      reply_markup: adminMainKeyboard(),
    });
    return;
  }

  const [subcmd, ...rest] = trimmed.split(" ");
  const restStr = rest.join(" ").trim();

  if (subcmd === "add_course") {
    await executeAddCourse(env.DB, tg, chat.id, message.message_id, groupId, auth.user.telegram_user_id, restStr);
    return;
  }

  if (subcmd === "del_course") {
    const id = Number.parseInt(restStr, 10);
    if (!Number.isFinite(id)) {
      await tg.sendMessage({ chat_id: chat.id, text: "فرمت صحیح: <code>/admin del_course شناسه_درس</code>", parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }
    const ok = await CourseAndProfessorRepo.deleteCourse(env.DB, groupId, id);
    await tg.sendMessage({
      chat_id: chat.id,
      text: ok ? `✅ درس #${id} غیرفعال/حذف شد.` : "❌ درسی با این شناسه پیدا نشد.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  if (subcmd === "add_schedule") {
    await executeAddSchedule(
      env.DB,
      tg,
      chat.id,
      message.message_id,
      groupId,
      auth.activeGroup.timezone,
      auth.user.telegram_user_id,
      restStr,
    );
    return;
  }

  if (subcmd === "del_schedule") {
    const id = Number.parseInt(restStr, 10);
    if (!Number.isFinite(id)) {
      await tg.sendMessage({ chat_id: chat.id, text: "فرمت صحیح: <code>/admin del_schedule شناسه_برنامه</code>", parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }
    const ok = await ScheduleRepo.delete(env.DB, groupId, id);
    await tg.sendMessage({
      chat_id: chat.id,
      text: ok ? `✅ جلسه کلاسی #${id} حذف شد.` : "❌ جلسه‌ای با این شناسه پیدا نشد.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  if (subcmd === "edit_schedule") {
    // Format: /admin edit_schedule id | weekday | start | end | location
    const parts = restStr.split("|").map((p) => p.trim());
    const id = Number.parseInt(parts[0] ?? "", 10);
    if (!Number.isFinite(id) || parts.length < 4) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: "فرمت صحیح:\n<code>/admin edit_schedule شناسه | روز | شروع | پایان | مکان</code>",
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
      });
      return;
    }
    const wd = parseWeekdayName(parts[1]);
    if (wd === null || !/^\d{1,2}:\d{2}$/.test(parts[2]) || !/^\d{1,2}:\d{2}$/.test(parts[3])) {
      await tg.sendMessage({ chat_id: chat.id, text: "❌ روز هفته یا فرمت ساعت (HH:MM) نامعتبر است.", reply_to_message_id: message.message_id });
      return;
    }
    const ok = await ScheduleRepo.update(env.DB, groupId, id, {
      weekday: wd,
      startTime: padTime(parts[2]),
      endTime: padTime(parts[3]),
      location: parts[4] || null,
    });
    await tg.sendMessage({
      chat_id: chat.id,
      text: ok ? `✅ برنامه کلاسی #${id} ویرایش شد.` : "❌ برنامه کلاسی پیدا نشد.",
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
    await GroupAndUserRepo.updateGroupSettings(env.DB, groupId, { timezone: restStr });
    await tg.sendMessage({
      chat_id: chat.id,
      text: `✅ منطقه زمانی گروه به <code>${escapeHtml(restStr)}</code> تغییر یافت.`,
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
        text: "❌ مقدار باید بین ۰ تا ۲۴۰ دقیقه باشد. مثال: <code>/admin class_reminder 30</code>",
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
      });
      return;
    }
    await GroupAndUserRepo.updateGroupSettings(env.DB, groupId, { classReminderMinutes: mins });
    await tg.sendMessage({
      chat_id: chat.id,
      text: mins === 0
        ? "✅ یادآوری پیش از شروع کلاس غیرفعال شد."
        : `✅ یادآوری پیش از کلاس روی <b>${toPersianDigits(mins)} دقیقه</b> قبل از شروع تنظیم شد.`,
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  if (subcmd === "default_offsets") {
    // e.g. /admin default_offsets 72,24,2 (in hours)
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
    await GroupAndUserRepo.updateGroupSettings(env.DB, groupId, { defaultReminderOffsets: mins });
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
      `INSERT OR IGNORE INTO users (telegram_user_id, username, first_name, last_name, display_name, language, created_at, updated_at)
       VALUES (?, NULL, NULL, NULL, ?, 'fa', ?, ?)`,
    )
      .bind(targetId, `کاربر ${targetId}`, new Date().toISOString(), new Date().toISOString())
      .run();
    await GroupAndUserRepo.upsertMember(env.DB, groupId, targetId, newRole, auth.user.telegram_user_id);
    await tg.sendMessage({
      chat_id: chat.id,
      text: `✅ نقش کاربر <code>${targetId}</code> به <b>${newRole}</b> تغییر یافت.`,
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  if (subcmd === "users") {
    const members = await GroupAndUserRepo.listMembers(env.DB, groupId);
    const lines = ["👥 <b>کاربران ثبت‌شده گروه:</b>", ""];
    for (const m of members.slice(0, 30)) {
      const uname = m.username ? ` (@${escapeHtml(m.username)})` : "";
      lines.push(`• <code>${m.user_id}</code> — ${escapeHtml(m.display_name)}${uname} [${m.role}]`);
    }
    await tg.sendMessage({ chat_id: chat.id, text: lines.join("\n"), parse_mode: "HTML", reply_to_message_id: message.message_id });
    return;
  }

  if (subcmd === "authorize_group") {
    const ownerId = await BotConfigRepo.get(env.DB, "owner_user_id");
    if (ownerId !== String(auth.user.telegram_user_id)) {
      await tg.sendMessage({ chat_id: chat.id, text: "⛔ تنها مالک اصلی ربات می‌تواند گروه جدید تایید کند.", reply_to_message_id: message.message_id });
      return;
    }
    const targetChatId = Number.parseInt(restStr, 10);
    if (!Number.isFinite(targetChatId)) {
      await tg.sendMessage({ chat_id: chat.id, text: "فرمت: <code>/admin authorize_group -100123456789</code>", parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }
    await GroupAndUserRepo.upsertGroup(env.DB, { id: targetChatId, type: "supergroup", title: `Group ${targetChatId}` } as TelegramChat, {
      isAuthorized: true,
      timezone: env.DEFAULT_TIMEZONE || "Asia/Tehran",
    });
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
    const ok = await AssignmentRepo.updateStatus(env.DB, groupId, taskId, "canceled");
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
    text: buildAdminHelpText(auth.activeGroup.timezone, auth.activeGroup.class_reminder_minutes),
    parse_mode: "HTML",
    reply_to_message_id: message.message_id,
    reply_markup: adminMainKeyboard(),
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
  if (!auth.isAdmin || !auth.activeGroup) {
    return "⛔ فقط مدیران دسترسی دارند.";
  }
  const groupId = auth.activeGroup.telegram_chat_id;

  if (data === "adm:menu") {
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: buildAdminHelpText(auth.activeGroup.timezone, auth.activeGroup.class_reminder_minutes),
      parse_mode: "HTML",
      reply_markup: adminMainKeyboard(),
    });
    return;
  }

  if (data === "adm:add_course") {
    await ConversationStateRepo.set(
      env.DB,
      chatId,
      auth.user.telegram_user_id,
      "admin_add_course",
      { groupId },
      messageId,
    );
    await tg.sendMessage({
      chat_id: chatId,
      text: "📘 لطفاً مشخصات درس جدید را با این فرمت ارسال کنید (برای لغو /cancel):\n<code>نام درس | نام استاد | کد یا اسلاگ انگلیسی اختیاری</code>\n\nمثال:\n<code>متن پایه | دکتر احمدی | basic-text</code>",
      parse_mode: "HTML",
    });
    return;
  }

  if (data === "adm:add_schedule") {
    const courses = await CourseAndProfessorRepo.listCourses(env.DB, groupId);
    const sample = courses[0]?.title ?? "متن پایه";
    await ConversationStateRepo.set(
      env.DB,
      chatId,
      auth.user.telegram_user_id,
      "admin_add_schedule",
      { groupId },
      messageId,
    );
    await tg.sendMessage({
      chat_id: chatId,
      text: `📅 لطفاً برنامه جلسه کلاسی را با این فرمت ارسال کنید (برای لغو /cancel):\n<code>نام درس | روز هفته | ساعت شروع | ساعت پایان | مکان اختیاری</code>\n\nمثال:\n<code>${escapeHtml(sample)} | شنبه | 10:30 | 12:00 | کلاس ۲۰۴</code>`,
      parse_mode: "HTML",
    });
    return;
  }

  if (data === "adm:del_course_menu") {
    const courses = await CourseAndProfessorRepo.listCourses(env.DB, groupId);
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
    await CourseAndProfessorRepo.deleteCourse(env.DB, groupId, courseId);
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: "✅ درس با موفقیت حذف شد.",
      reply_markup: adminMainKeyboard(),
    });
    return "حذف شد";
  }

  if (data === "adm:del_schedule_menu") {
    const schedules = await ScheduleRepo.list(env.DB, groupId);
    if (schedules.length === 0) return "برنامه کلاسی فعالی ثبت نشده است.";
    const buttons = schedules.slice(0, 12).map((s) => [
      {
        text: `🗑 ${s.course_title} (${PERSIAN_WEEKDAYS[s.weekday]} ${s.start_time})`,
        callback_data: `adm:del_sched:${s.id}`,
      },
    ]);
    buttons.push([{ text: "🔙 بازگشت", callback_data: "adm:menu" }]);
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: "🗑 کدام جلسه کلاسی حذف شود؟",
      reply_markup: { inline_keyboard: buttons },
    });
    return;
  }

  if (data.startsWith("adm:del_sched:")) {
    const schedId = Number.parseInt(data.slice("adm:del_sched:".length), 10);
    await ScheduleRepo.delete(env.DB, groupId, schedId);
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: "✅ جلسه کلاسی حذف شد.",
      reply_markup: adminMainKeyboard(),
    });
    return "حذف شد";
  }

  if (data === "adm:class_rem_menu") {
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: `🕒 زمان یادآوری پیش از شروع کلاس را انتخاب کنید (فعلی: ${toPersianDigits(auth.activeGroup.class_reminder_minutes)} دقیقه):`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "۱۵ دقیقه قبل", callback_data: "adm:set_crem:15" },
            { text: "۳۰ دقیقه قبل", callback_data: "adm:set_crem:30" },
          ],
          [
            { text: "۶۰ دقیقه قبل", callback_data: "adm:set_crem:60" },
            { text: "🔕 غیرفعال", callback_data: "adm:set_crem:0" },
          ],
          [{ text: "🔙 بازگشت", callback_data: "adm:menu" }],
        ],
      },
    });
    return;
  }

  if (data.startsWith("adm:set_crem:")) {
    const mins = Number.parseInt(data.slice("adm:set_crem:".length), 10);
    await GroupAndUserRepo.updateGroupSettings(env.DB, groupId, { classReminderMinutes: mins });
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: mins === 0
        ? "✅ یادآوری پیش از کلاس غیرفعال شد."
        : `✅ یادآوری پیش از کلاس روی ${toPersianDigits(mins)} دقیقه تنظیم شد.`,
      reply_markup: adminMainKeyboard(),
    });
    return "ذخیره شد";
  }

  if (data === "adm:tz_menu") {
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: `🌍 منطقه زمانی فعلی: <code>${escapeHtml(auth.activeGroup.timezone)}</code>\nیکی از گزینه‌ها را انتخاب کنید یا با <code>/admin timezone Area/City</code> تغییر دهید:`,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "🇮🇷 Asia/Tehran", callback_data: "adm:set_tz:Asia/Tehran" },
            { text: "🌐 UTC", callback_data: "adm:set_tz:UTC" },
          ],
          [{ text: "🇫🇷 Europe/Paris", callback_data: "adm:set_tz:Europe/Paris" }],
          [{ text: "🔙 بازگشت", callback_data: "adm:menu" }],
        ],
      },
    });
    return;
  }

  if (data.startsWith("adm:set_tz:")) {
    const tz = data.slice("adm:set_tz:".length);
    if (isValidIanaTimeZone(tz)) {
      await GroupAndUserRepo.updateGroupSettings(env.DB, groupId, { timezone: tz });
      await tg.editMessageText({
        chat_id: chatId,
        message_id: messageId,
        text: `✅ منطقه زمانی به <code>${escapeHtml(tz)}</code> تغییر یافت.`,
        parse_mode: "HTML",
        reply_markup: adminMainKeyboard(),
      });
      return "تغییر یافت";
    }
    return "منطقه زمانی نامعتبر";
  }

  if (data === "adm:sync_admins") {
    const members = await GroupAndUserRepo.listMembers(env.DB, groupId);
    let updated = 0;
    for (const m of members) {
      if (m.role === "banned") continue;
      const isTgAdm = await isTelegramGroupAdmin(tg, groupId, m.user_id);
      if (isTgAdm && m.role !== "admin") {
        await GroupAndUserRepo.upsertMember(env.DB, groupId, m.user_id, "admin", auth.user.telegram_user_id);
        updated++;
      }
    }
    return `همگام‌سازی انجام شد (${updated} ارتقا).`;
  }

  if (data === "adm:stats") {
    const [courses, schedules, assignments, materials, pendingReminders] = await Promise.all([
      CourseAndProfessorRepo.listCourses(env.DB, groupId),
      ScheduleRepo.list(env.DB, groupId),
      AssignmentRepo.list(env.DB, groupId, { status: "active", limit: 100 }),
      MaterialAndUploadRepo.searchMaterials(env.DB, groupId, { limit: 50 }),
      ReminderRepo.listPending(env.DB, groupId, { limit: 100 }),
    ]);

    const statsText = [
      "📊 <b>آمار پایگاه داده گروه</b>",
      "",
      `📚 درس‌های فعال: <b>${toPersianDigits(courses.length)}</b>`,
      `📆 جلسات کلاسی هفتگی: <b>${toPersianDigits(schedules.length)}</b>`,
      `📝 تکالیف/اطلاعیه‌های فعال: <b>${toPersianDigits(assignments.length)}</b>`,
      `⏰ یادآورهای در صف: <b>${toPersianDigits(pendingReminders.length)}</b>`,
      `📁 فایل‌های ثبت‌شده در گیت‌هاب: <b>${toPersianDigits(materials.length)}</b>`,
    ].join("\n");

    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: statsText,
      parse_mode: "HTML",
      reply_markup: adminMainKeyboard(),
    });
    return;
  }

  return undefined;
}

export async function handleAdminWizardInput(params: {
  db: D1Database;
  tg: TelegramApiClient;
  chatId: number;
  messageId: number;
  userId: number;
  stateType: string;
  groupId: number;
  timeZone: string;
  text: string;
}): Promise<boolean> {
  const { db, tg, chatId, messageId, userId, stateType, groupId, timeZone, text } = params;
  if (stateType === "admin_add_course") {
    await ConversationStateRepo.clear(db, chatId, userId);
    await executeAddCourse(db, tg, chatId, messageId, groupId, userId, text);
    return true;
  }
  if (stateType === "admin_add_schedule") {
    await ConversationStateRepo.clear(db, chatId, userId);
    await executeAddSchedule(db, tg, chatId, messageId, groupId, timeZone, userId, text);
    return true;
  }
  return false;
}

async function executeAddCourse(
  db: D1Database,
  tg: TelegramApiClient,
  replyChatId: number,
  replyToMessageId: number,
  groupId: number,
  userId: number,
  rawArgs: string,
): Promise<void> {
  const parts = rawArgs.split("|").map((p) => normalizePersianText(p));
  const title = parts[0];
  const profName = parts[1];
  const slugInput = parts[2];

  if (!title) {
    await tg.sendMessage({
      chat_id: replyChatId,
      text: "❌ نام درس مشخص نیست. مثال:\n<code>/admin add_course متن پایه | دکتر احمدی | basic-text</code>",
      parse_mode: "HTML",
      reply_to_message_id: replyToMessageId,
    });
    return;
  }

  let professorId: number | null = null;
  if (profName) {
    const prof = await CourseAndProfessorRepo.upsertProfessor(db, groupId, profName);
    professorId = prof.id;
  }

  const course = await CourseAndProfessorRepo.createOrUpdateCourse(db, {
    chatId: groupId,
    title,
    slug: slugInput ? toSafeSlug(slugInput, "course") : undefined,
    professorId,
    createdBy: userId,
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

async function executeAddSchedule(
  db: D1Database,
  tg: TelegramApiClient,
  replyChatId: number,
  replyToMessageId: number,
  groupId: number,
  timeZone: string,
  userId: number,
  rawArgs: string,
): Promise<void> {
  // Format: course | weekday | start_time | end_time | location? | notes?
  const parts = rawArgs.split("|").map((p) => normalizePersianText(p));
  if (parts.length < 4) {
    await tg.sendMessage({
      chat_id: replyChatId,
      text: "❌ فرمت صحیح:\n<code>/admin add_schedule نام درس | روز هفته | ساعت شروع | ساعت پایان | مکان</code>\nمثال:\n<code>/admin add_schedule متن پایه | شنبه | 10:30 | 12:00 | کلاس ۲۰۴</code>",
      parse_mode: "HTML",
      reply_to_message_id: replyToMessageId,
    });
    return;
  }

  const [courseQuery, weekdayStr, startRaw, endRaw, location, notes] = parts;
  const weekday = parseWeekdayName(weekdayStr);
  if (weekday === null) {
    await tg.sendMessage({
      chat_id: replyChatId,
      text: `❌ روز هفته «${escapeHtml(weekdayStr)}» نامعتبر است (مثلاً شنبه، یکشنبه، دوشنبه...).`,
      parse_mode: "HTML",
      reply_to_message_id: replyToMessageId,
    });
    return;
  }

  if (!/^\d{1,2}:\d{2}$/.test(startRaw) || !/^\d{1,2}:\d{2}$/.test(endRaw)) {
    await tg.sendMessage({
      chat_id: replyChatId,
      text: "❌ ساعت شروع و پایان باید به فرمت <code>HH:MM</code> باشند (مثلاً 10:30).",
      parse_mode: "HTML",
      reply_to_message_id: replyToMessageId,
    });
    return;
  }

  let course = await CourseAndProfessorRepo.findCourseByQuery(db, groupId, courseQuery);
  if (!course) {
    course = await CourseAndProfessorRepo.createOrUpdateCourse(db, {
      chatId: groupId,
      title: courseQuery,
      createdBy: userId,
    });
  }

  const sched = await ScheduleRepo.create(db, {
    chatId: groupId,
    courseId: course.id,
    professorId: course.professor_id,
    weekday,
    startTime: padTime(startRaw),
    endTime: padTime(endRaw),
    location: location || null,
    notes: notes || null,
    timezone: timeZone,
    createdBy: userId,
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

function buildAdminHelpText(timezone: string, classReminderMinutes: number): string {
  return [
    "⚙️ <b>پنل مدیریت دستیار آموزشی</b>",
    "",
    `🌍 منطقه زمانی فعلی: <code>${escapeHtml(timezone)}</code>`,
    `🕒 یادآور پیش از کلاس: <b>${classReminderMinutes > 0 ? `${toPersianDigits(classReminderMinutes)} دقیقه قبل` : "غیرفعال"}</b>`,
    "",
    "<b>دستورات سریع مدیریت:</b>",
    "• <code>/admin add_course نام درس | نام استاد | اسلاگ</code>",
    "• <code>/admin add_schedule نام درس | روز | شروع | پایان | مکان</code>",
    "• <code>/admin edit_schedule شناسه | روز | شروع | پایان | مکان</code>",
    "• <code>/admin del_schedule شناسه</code> | <code>/admin del_course شناسه</code>",
    "• <code>/admin del_task شناسه_تکلیف</code>",
    "• <code>/admin timezone Asia/Tehran</code>",
    "• <code>/admin class_reminder 30</code>",
    "• <code>/admin default_offsets 72,24</code>",
    "• <code>/admin users</code> | <code>promote/demote/ban ID</code>",
  ].join("\n");
}
