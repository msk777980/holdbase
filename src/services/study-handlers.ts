import {
  DEFAULT_MAX_TELEGRAM_DOWNLOAD_BYTES,
  MATERIAL_CATEGORIES,
} from "../config/constants";
import {
  AssignmentRepo,
  BotConfigRepo,
  CourseAndProfessorRepo,
  GroupAndUserRepo,
  MaterialAndUploadRepo,
  ReminderRepo,
  ScheduleRepo,
} from "../db/repositories";
import { formatJalaliDate, PERSIAN_WEEKDAYS } from "../lib/jalali";
import { logger } from "../lib/logger";
import {
  escapeHtml,
  isStartTriggerWord,
  normalizePersianText,
  toPersianDigits,
  validateUploadMetadata,
} from "../lib/sanitize";
import { tryAiExtractIntent } from "../nlp/ai-assistant";
import {
  detectCategoryFromText,
  parsePersianDateTime,
  parsePersianIntent,
  type ParsedPersianIntent,
} from "../nlp/persian-parser";
import { TelegramApiClient } from "../telegram/api";
import {
  courseDetailKeyboard,
  coursesOverviewKeyboard,
  myTasksKeyboard,
  scheduleMenuKeyboard,
  sectionOnboardingKeyboard,
  settingsMenuKeyboard,
  startMenuKeyboard,
  tasksMenuKeyboard,
  uploadCategoryPickerKeyboard,
  uploadCoursePickerKeyboard,
  uploadOfferKeyboard,
} from "../telegram/keyboards";
import type {
  AssignmentRecord,
  CourseRecord,
  MaterialRecord,
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramUpdate,
  UploadJobRecord,
} from "../types";
import { handleAdminCallback, handleAdminCommand, handleSetupCommand } from "./admin-handlers";
import { authorizeAndSyncActor, enforceRateLimit, type AuthContext } from "./auth";
import { dispatchMaterialUpload } from "./github-dispatch";
import { formatReminderList } from "./reminder-engine";
import {
  buildDayOverview,
  buildWeeklyScheduleOverview,
  findNextClassSessionUtc,
  formatDeadlinesList,
  formatSectionBadge,
} from "./schedule-service";
import { clearWizardSession, loadWizardSession } from "./wizard-engine";
import {
  handleWizardCallback,
  handleWizardTextInput,
  renderTaskConfirmationFromDraftCallback,
  startAddCourseWizard,
  startAddTaskWizard,
} from "./wizard-handlers";

export async function handleTelegramUpdate(
  update: TelegramUpdate,
  env: Env,
  originUrl: string,
): Promise<void> {
  const tg = new TelegramApiClient(env.TELEGRAM_BOT_TOKEN);

  if (update.callback_query) {
    await handleCallbackQuery(update.callback_query, env, tg, originUrl);
    return;
  }

  const message = update.message ?? update.edited_message;
  if (!message || !message.from || message.from.is_bot) return;

  const rawText = (message.text ?? message.caption ?? "").trim();
  const cmdInfo = parseSlashCommand(rawText);

  if (cmdInfo?.command === "setup") {
    await handleSetupCommand({ env, tg, message, fromUser: message.from });
    return;
  }

  const auth = await authorizeAndSyncActor({
    db: env.DB,
    tg,
    chat: message.chat,
    fromUser: message.from,
    defaultTimezone: env.DEFAULT_TIMEZONE || "Asia/Tehran",
    adminUserIds: env.ADMIN_USER_IDS,
  });

  if (!auth.authorized) {
    if (
      auth.reason === "unauthorized_group" &&
      !auth.isPrivateChat &&
      (cmdInfo?.command === "start" || cmdInfo?.command === "help")
    ) {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: "ℹ️ این گروه هنوز به دستیار آموزشی متصل نشده است.\nلطفاً یکی از مدیران گروه دستور <code>/setup</code> را ارسال کند.",
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
      });
    }
    return;
  }

  const hasFile = Boolean(message.document || (message.photo && message.photo.length > 0));
  const rateAllowed = await enforceRateLimit(
    env.DB,
    auth.workspace.id,
    auth.user.telegram_user_id,
    hasFile ? "upload" : "general",
  );
  if (!rateAllowed) {
    if (auth.isPrivateChat || cmdInfo || hasFile) {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: "⏳ تعداد درخواست‌های شما در دقیقه بیش از حد مجاز است. لطفاً چند لحظه بعد تلاش کنید.",
        reply_to_message_id: message.message_id,
      });
    }
    return;
  }

  if (hasFile) {
    await handleIncomingFileMessage({ env, tg, auth, message, originUrl, captionText: rawText });
    return;
  }

  if (!rawText) return;

  if (cmdInfo) {
    await handleCommand({
      env,
      tg,
      auth,
      message,
      command: cmdInfo.command,
      argsText: cmdInfo.args,
      originUrl,
    });
    return;
  }

  const botUsername = await getCachedBotUsername(env.DB, tg);
  const cleanedText = stripBotMention(rawText, botUsername);

  // Native start trigger: standalone "گومبا"
  if (isStartTriggerWord(cleanedText)) {
    await handleStartOrGoombaTrigger({ env, tg, auth, message, botUsername });
    return;
  }

  // Always check active wizard state for this (chat_id, user_id) without requiring a Telegram reply!
  const activeSession = await loadWizardSession<Record<string, unknown>>(
    env.DB,
    message.chat.id,
    auth.user.telegram_user_id,
  );
  if (activeSession) {
    const handled = await handleWizardTextInput({
      env,
      tg,
      auth,
      message,
      text: cleanedText,
    });
    if (handled) return;
  }

  const isReplyToBot = Boolean(message.reply_to_message?.from?.is_bot);
  const mentionsBot = Boolean(
    botUsername && rawText.toLowerCase().includes(`@${botUsername.toLowerCase()}`),
  );
  const isDirectInteraction = auth.isPrivateChat || mentionsBot || isReplyToBot;

  await handleNaturalLanguageMessage({
    env,
    tg,
    auth,
    message,
    text: cleanedText,
    isDirectInteraction,
  });
}

async function handleStartOrGoombaTrigger(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  message: TelegramMessage;
  botUsername: string | null;
  forceMenuEvenIfActive?: boolean;
}): Promise<void> {
  const { env, tg, auth, message, botUsername, forceMenuEvenIfActive } = params;

  if (!forceMenuEvenIfActive) {
    const active = await loadWizardSession<Record<string, unknown>>(
      env.DB,
      message.chat.id,
      auth.user.telegram_user_id,
    );
    if (active) {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: "⏳ شما در حال تکمیل یک مرحله نیمه‌تمام هستید. می‌خواهید ادامه دهید یا به منوی اصلی بروید؟",
        reply_to_message_id: message.message_id,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "▶️ ادامه مرحله قبلی", callback_data: `wiz:back:${active.token}` },
              { text: "🏠 منوی اصلی", callback_data: "nav:home" },
            ],
            [{ text: "❌ انصراف از عملیات", callback_data: `wiz:cancel:${active.token}` }],
          ],
        },
      });
      return;
    }
  }

  if (auth.isPrivateChat && auth.member.section_id === null) {
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: [
        `سلام <b>${escapeHtml(auth.user.display_name)}</b> 👋`,
        "به <b>دستیار درسی دانشگاه</b> خوش اومدی!",
        "",
        "برای اینکه برنامه کلاس‌ها و تکالیف مربوط به خودت را ببینی:",
        "",
        "<b>شما دانشجوی کدوم گروه هستید؟</b>",
      ].join("\n"),
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
      reply_markup: sectionOnboardingKeyboard(auth.sections, auth.isAdmin),
    });
    return;
  }

  await tg.sendMessage({
    chat_id: message.chat.id,
    text: buildMainMenuText(auth),
    parse_mode: "HTML",
    reply_to_message_id: message.message_id,
    reply_markup: startMenuKeyboard(auth, botUsername),
  });
}

function buildMainMenuText(auth: AuthContext): string {
  const secTitle = auth.member.section_title ?? (auth.isAdmin ? "همه گروه‌ها (مدیر)" : "انتخاب‌نشده");
  const dmOk = Boolean(auth.user.private_chat_id && auth.user.dm_blocked === 0 && auth.user.dm_notifications_enabled === 1);
  const dmStatus = auth.user.private_chat_id
    ? dmOk
      ? "✅ فعال"
      : "🔕 خاموش/مسدود"
    : "⚠️ برای دریافت پیام خصوصی، ربات را Start کنید";

  const lines = [
    `📚 <b>دستیار درسی شما</b> — خوش آمدید ${escapeHtml(auth.user.display_name)} 👋`,
    "",
    `👥 <b>گروه کلاسی شما:</b> ${escapeHtml(secTitle)}`,
    `🔔 <b>یادآور خصوصی:</b> ${dmStatus}`,
  ];
  if (auth.isAdmin && !auth.workspace.primary_telegram_chat_id && auth.isPrivateChat) {
    lines.push("🛠 <i>حالت پیکربندی قبل از گروه: می‌توانید از پنل مدیریت درس‌ها و برنامه را بسازید.</i>");
  }
  lines.push("", "از دکمه‌های زیر استفاده کنید یا سوالتان را به فارسی بنویسید:");
  return lines.join("\n");
}

function buildSettingsText(auth: AuthContext): string {
  const secTitle = auth.member.section_title ?? "هنوز انتخاب نشده";
  const dmOk = Boolean(auth.user.private_chat_id && auth.user.dm_blocked === 0 && auth.user.dm_notifications_enabled === 1);
  const dmLine = !auth.user.private_chat_id
    ? "⚠️ پی‌وی هنوز فعال نشده (باید یک‌بار ربات را در خصوصی Start کنید)"
    : auth.user.dm_blocked === 1
      ? "🚫 ربات در پی‌وی مسدود شده (در پی‌وی /start بزنید)"
      : dmOk
        ? "✅ فعال"
        : "🔕 موقتاً خاموش";
  const lockNote =
    !auth.isAdmin && (auth.workspace.section_change_locked === 1 || auth.member.section_locked === 1)
      ? "\n🔒 تغییر گروه توسط مدیر قفل شده است."
      : "\nمی‌توانید گروه کلاسی یا وضعیت یادآور خصوصی را تغییر دهید:";

  return [
    "⚙️ <b>تنظیمات کاربری</b>",
    "",
    `👥 <b>گروه کلاسی فعلی:</b> ${escapeHtml(secTitle)}`,
    `📩 <b>اعلان‌های خصوصی:</b> ${dmLine}`,
    lockNote,
  ].join("\n");
}

async function handleCommand(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  message: TelegramMessage;
  command: string;
  argsText: string;
  originUrl: string;
}): Promise<void> {
  const { env, tg, auth, message, command, argsText } = params;
  const ws = auth.workspace;
  const tz = ws.timezone || env.DEFAULT_TIMEZONE || "Asia/Tehran";
  const botUsername = await getCachedBotUsername(env.DB, tg);
  const viewSectionId = auth.member.section_id ?? auth.telegramSection?.id ?? null;
  const viewSectionTitle =
    viewSectionId ? auth.sections.find((s) => s.id === viewSectionId)?.title ?? null : null;

  switch (command) {
    case "start": {
      await handleStartOrGoombaTrigger({ env, tg, auth, message, botUsername });
      return;
    }

    case "help": {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: buildHelpMessage(auth.isAdmin),
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
        reply_markup: { inline_keyboard: [[{ text: "🏠 منوی اصلی", callback_data: "nav:home" }]] },
      });
      return;
    }

    case "settings": {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: buildSettingsText(auth),
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
        reply_markup: settingsMenuKeyboard(auth),
      });
      return;
    }

    case "today": {
      const text = await buildDayOverview(env.DB, ws.id, tz, 0, {
        sectionId: viewSectionId,
        sectionTitle: viewSectionTitle,
        viewerUserId: auth.user.telegram_user_id,
      });
      await tg.sendMessage({ chat_id: message.chat.id, text, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "tomorrow": {
      const text = await buildDayOverview(env.DB, ws.id, tz, 1, {
        sectionId: viewSectionId,
        sectionTitle: viewSectionTitle,
        viewerUserId: auth.user.telegram_user_id,
      });
      await tg.sendMessage({ chat_id: message.chat.id, text, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "week":
    case "schedule": {
      const text = await buildWeeklyScheduleOverview(env.DB, ws.id, tz, command === "week", {
        sectionId: viewSectionId,
        sectionTitle: viewSectionTitle,
        viewerUserId: auth.user.telegram_user_id,
      });
      await tg.sendMessage({ chat_id: message.chat.id, text, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "courses": {
      const courses = await CourseAndProfessorRepo.listCourses(env.DB, ws.id, {
        activeOnly: true,
        sectionId: auth.isAdmin ? null : viewSectionId,
        isWorkspaceId: true,
      });
      if (courses.length === 0) {
        await tg.sendMessage({
          chat_id: message.chat.id,
          text: auth.isAdmin
            ? "📚 هنوز درسی ثبت نشده است. از دکمه «🛠 پنل مدیریت» -> «➕ افزودن درس و کلاس» درس اضافه کنید."
            : "📚 هنوز درسی ثبت نشده است.",
          reply_to_message_id: message.message_id,
        });
        return;
      }
      const lines = ["📚 <b>درس‌های ثبت‌شده:</b>", ""];
      for (const c of courses) {
        const sec = c.section_title ? ` [${escapeHtml(c.section_title)}]` : "";
        lines.push(`• <b>${escapeHtml(c.title)}</b>${sec}${c.professor_name ? ` — 👨‍🏫 ${escapeHtml(c.professor_name)}` : ""}`);
      }
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: lines.join("\n"),
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
        reply_markup: coursesOverviewKeyboard(courses),
      });
      return;
    }

    case "deadlines": {
      const list = await AssignmentRepo.list(env.DB, ws.id, {
        isWorkspaceId: true,
        status: "active",
        sectionId: auth.isAdmin && !viewSectionId ? null : viewSectionId,
        viewerUserId: auth.user.telegram_user_id,
        limit: 20,
      });
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: formatDeadlinesList(list, tz),
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
      });
      return;
    }

    case "mytasks": {
      const tasks = await AssignmentRepo.list(env.DB, ws.id, {
        isWorkspaceId: true,
        status: "active",
        createdBy: auth.isAdmin ? undefined : auth.user.telegram_user_id,
        viewerUserId: auth.user.telegram_user_id,
        limit: 12,
      });
      const reminders = await ReminderRepo.listPending(env.DB, ws.id, {
        isWorkspaceId: true,
        createdBy: auth.isAdmin ? undefined : auth.user.telegram_user_id,
        viewerUserId: auth.user.telegram_user_id,
        limit: 10,
      });

      const parts = [
        tasks.length > 0
          ? formatDeadlinesList(tasks, tz)
          : "📝 تکلیف فعالی به نام شما ثبت نشده است.",
        "",
        formatReminderList(reminders, tz),
      ];
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: parts.join("\n"),
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
        reply_markup: myTasksKeyboard(tasks),
      });
      return;
    }

    case "cancel": {
      const trimmed = normalizePersianText(argsText);
      if (trimmed) {
        const id = Number.parseInt(trimmed.replace(/^#/, ""), 10);
        if (Number.isFinite(id)) {
          const item = await AssignmentRepo.getById(env.DB, ws.id, id, true);
          if (!item) {
            await tg.sendMessage({ chat_id: message.chat.id, text: "❌ رکوردی با این شناسه پیدا نشد.", reply_to_message_id: message.message_id });
            return;
          }
          if (!auth.isAdmin && item.created_by !== auth.user.telegram_user_id) {
            await tg.sendMessage({ chat_id: message.chat.id, text: "⛔ فقط ثبت‌کننده یا مدیر می‌تواند این مورد را لغو کند.", reply_to_message_id: message.message_id });
            return;
          }
          await AssignmentRepo.updateStatus(env.DB, ws.id, id, "canceled", true);
          await ReminderRepo.cancelPendingForAssignment(env.DB, id);
          await tg.sendMessage({ chat_id: message.chat.id, text: `✅ تکلیف #${id} و یادآورهای آن لغو شد.`, reply_to_message_id: message.message_id });
          return;
        }
      }
      await clearWizardSession(env.DB, message.chat.id, auth.user.telegram_user_id);
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: "✅ عملیات جاری بدون حذف اطلاعات قبلی لغو شد.",
        reply_to_message_id: message.message_id,
        reply_markup: { inline_keyboard: [[{ text: "🏠 منوی اصلی", callback_data: "nav:home" }]] },
      });
      return;
    }

    case "task":
    case "remind": {
      if (!argsText) {
        await startAddTaskWizard({
          db: env.DB,
          tg,
          auth,
          chatId: message.chat.id,
          replyToMessageId: message.message_id,
          prefill: { guided: true, sourceMessageId: message.message_id, sourceChatId: message.chat.id },
        });
        return;
      }
      await handleNaturalLanguageMessage({
        env,
        tg,
        auth,
        message,
        text: argsText,
        isDirectInteraction: true,
        forceCreate: true,
      });
      return;
    }

    case "materials": {
      const mats = argsText
        ? await MaterialAndUploadRepo.searchMaterials(env.DB, ws.id, { query: argsText, limit: 10, isWorkspaceId: true })
        : await MaterialAndUploadRepo.searchMaterials(env.DB, ws.id, { limit: 10, isWorkspaceId: true });
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: formatMaterialsList(mats, tz, argsText ? `نتایج جست‌وجو برای «${argsText}»` : "آخرین جزوه‌ها و فایل‌های ثبت‌شده"),
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
        disable_web_page_preview: true,
      });
      return;
    }

    case "upload": {
      const courses = await CourseAndProfessorRepo.listCourses(env.DB, ws.id, { activeOnly: true, isWorkspaceId: true });
      await MaterialAndUploadRepo.searchMaterials(env.DB, ws.id, { limit: 1, isWorkspaceId: true });
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: [
          "📤 <b>ارسال جزوه یا فایل درسی</b>",
          "کافی است فایل (PDF، تصویر، Word، PowerPoint و...) را همراه با کپشن (مثلاً نام درس) همینجا ارسال کنید.",
          courses.length > 0 ? `درس‌های موجود: ${courses.map((c) => escapeHtml(c.title)).join("، ")}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
      });
      return;
    }

    case "ask": {
      if (!argsText) {
        await tg.sendMessage({
          chat_id: message.chat.id,
          text: "❓ سوالتان را بعد از /ask بنویسید. مثال:\n<code>/ask ددلاین پروژه کیه؟</code>",
          parse_mode: "HTML",
          reply_to_message_id: message.message_id,
        });
        return;
      }
      await handleNaturalLanguageMessage({
        env,
        tg,
        auth,
        message,
        text: argsText,
        isDirectInteraction: true,
      });
      return;
    }

    case "admin": {
      await handleAdminCommand({ env, tg, auth, message, argsText });
      return;
    }

    default: {
      if (auth.isPrivateChat) {
        await tg.sendMessage({
          chat_id: message.chat.id,
          text: "❓ دستور ناشناخته است. برای مشاهده منو /start یا /help را بزنید.",
          reply_to_message_id: message.message_id,
        });
      }
    }
  }
}

async function handleNaturalLanguageMessage(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  message: TelegramMessage;
  text: string;
  isDirectInteraction: boolean;
  forceCreate?: boolean;
}): Promise<void> {
  const { env, tg, auth, message, text, isDirectInteraction, forceCreate } = params;
  const ws = auth.workspace;
  const tz = ws.timezone || env.DEFAULT_TIMEZONE || "Asia/Tehran";

  const [courses, professors] = await Promise.all([
    CourseAndProfessorRepo.listCourses(env.DB, ws.id, { activeOnly: true, isWorkspaceId: true }),
    CourseAndProfessorRepo.listProfessors(env.DB, ws.id, true),
  ]);

  let parsed = parsePersianIntent(text, {
    courses,
    professors,
    sections: auth.sections,
    timeZone: tz,
  });

  if (parsed.type === "unknown" && forceCreate) {
    parsed = {
      ...parsed,
      type: "create_assignment",
      confidence: "medium",
      title: text.slice(0, 120),
      description: text,
    };
  }

  if (parsed.type === "unknown" && isDirectInteraction) {
    const aiOut = await tryAiExtractIntent(env, text, courses, professors);
    if (aiOut && aiOut.intent !== "unknown") {
      const matchedCourse = aiOut.course_name
        ? await CourseAndProfessorRepo.findCourseByQuery(env.DB, ws.id, aiOut.course_name, true)
        : null;
      const matchedProf = aiOut.professor_name
        ? await CourseAndProfessorRepo.findProfessorByQuery(env.DB, ws.id, aiOut.professor_name, true)
        : null;
      const aiDate = aiOut.deadline_text
        ? parsePersianDateTime(aiOut.deadline_text, tz)
        : { found: false, dueAtUtc: null, hasExplicitTime: false, ambiguous: true };

      parsed = {
        ...parsed,
        type: aiOut.intent,
        confidence: "medium",
        course: matchedCourse ?? parsed.course,
        courseHint: matchedCourse?.title ?? aiOut.course_name ?? parsed.courseHint,
        professor: matchedProf ?? parsed.professor,
        professorHint: matchedProf?.name ?? aiOut.professor_name ?? parsed.professorHint,
        title: aiOut.title ?? text.slice(0, 100),
        queryKeywords: aiOut.search_query ?? text,
        dateResult: aiDate.found ? aiDate : parsed.dateResult,
      };
    }
  }

  if (parsed.type === "unknown") {
    if (isDirectInteraction) {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: "🤔 متوجه منظور دقیق نشدم. می‌توانید /start بزنید یا جمله‌ای مثل زیر بنویسید:\n• «تکالیف ما چیه؟»\n• «برنامه هفتگی ما چیه؟»\n• «استاد احمدی گفته تمرین صفحه ۲۵ رو تا شنبه تحویل بدیم»",
        reply_to_message_id: message.message_id,
      });
    }
    return;
  }

  const resolvedViewSectionId = resolveEffectiveSectionIdForQuery(auth, parsed);
  const resolvedViewSectionTitle = resolvedViewSectionId
    ? auth.sections.find((s) => s.id === resolvedViewSectionId)?.title ?? null
    : null;

  switch (parsed.type) {
    case "create_course_wizard": {
      if (!auth.isAdmin) {
        if (isDirectInteraction) {
          await tg.sendMessage({
            chat_id: message.chat.id,
            text: "⛔ افزودن یا ویرایش درس‌ها فقط برای مدیران مجاز است.",
            reply_to_message_id: message.message_id,
          });
        }
        return;
      }
      await startAddCourseWizard({
        db: env.DB,
        tg,
        auth,
        chatId: message.chat.id,
        replyToMessageId: message.message_id,
        prefill: parsed.sectionScope
          ? {
              sectionScope: parsed.sectionScope,
              sectionId: parsed.section?.id ?? null,
              sectionLabel: parsed.section?.title ?? (auth.sections.length === 2 ? "هر دو گروه" : "همه گروه‌ها"),
            }
          : undefined,
      });
      return;
    }

    case "schedule_today": {
      const out = await buildDayOverview(env.DB, ws.id, tz, 0, {
        sectionId: resolvedViewSectionId,
        sectionTitle: resolvedViewSectionTitle,
        viewerUserId: auth.user.telegram_user_id,
      });
      await tg.sendMessage({ chat_id: message.chat.id, text: out, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "schedule_tomorrow": {
      const out = await buildDayOverview(env.DB, ws.id, tz, 1, {
        sectionId: resolvedViewSectionId,
        sectionTitle: resolvedViewSectionTitle,
        viewerUserId: auth.user.telegram_user_id,
      });
      await tg.sendMessage({ chat_id: message.chat.id, text: out, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "schedule_week": {
      const out = await buildWeeklyScheduleOverview(env.DB, ws.id, tz, true, {
        sectionId: resolvedViewSectionId,
        sectionTitle: resolvedViewSectionTitle,
        viewerUserId: auth.user.telegram_user_id,
      });
      await tg.sendMessage({ chat_id: message.chat.id, text: out, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "schedule_query": {
      await handleScheduleSpecificQuery(env.DB, tg, message, ws.id, resolvedViewSectionId, parsed);
      return;
    }

    case "material_search": {
      await handleMaterialSearchQuery(env.DB, tg, message, ws.id, tz, parsed);
      return;
    }

    case "retrieval_query": {
      await handleRetrievalQuery(env.DB, tg, auth, message, tz, resolvedViewSectionId, parsed);
      return;
    }

    case "create_assignment":
    case "create_reminder": {
      await initiateAssignmentWizard({ env, tg, auth, message, parsed, rawText: text });
      return;
    }
  }
}

function resolveEffectiveSectionIdForQuery(auth: AuthContext, parsed: ParsedPersianIntent): number | null {
  // Admins can ask explicitly for any section or all sections
  if (auth.isAdmin) {
    if (parsed.sectionScope === "shared") return null;
    if (parsed.sectionScope === "section" && parsed.section) return parsed.section.id;
    return auth.member.section_id ?? auth.telegramSection?.id ?? null;
  }
  // Students strictly see their own assigned section + shared items (never another section!)
  return auth.member.section_id ?? auth.telegramSection?.id ?? null;
}

async function handleScheduleSpecificQuery(
  db: D1Database,
  tg: TelegramApiClient,
  message: TelegramMessage,
  workspaceId: number,
  sectionId: number | null,
  parsed: ParsedPersianIntent,
): Promise<void> {
  const all = await ScheduleRepo.list(db, workspaceId, { sectionId, isWorkspaceId: true });
  const filtered = all.filter((s) => {
    if (parsed.course && s.course_id === parsed.course.id) return true;
    if (parsed.professor && s.professor_id === parsed.professor.id) return true;
    if (parsed.courseHint && s.course_title && normalizePersianText(s.course_title).includes(normalizePersianText(parsed.courseHint))) return true;
    if (parsed.professorHint && s.professor_name && normalizePersianText(s.professor_name).includes(normalizePersianText(parsed.professorHint))) return true;
    return false;
  });

  if (filtered.length === 0) {
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: "📭 رکورد تاییدشده‌ای برای این کلاس در برنامه هفتگی ثبت نشده است. با /week برنامه کامل را ببینید.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  const lines = ["🎓 <b>زمان برگزاری کلاس‌های یافت‌شده:</b>", ""];
  for (const s of filtered) {
    const secTag = s.section_title ? ` [${escapeHtml(s.section_title)}]` : "";
    lines.push(
      `• <b>${escapeHtml(s.course_title ?? "درس")}</b>${secTag}${s.professor_name ? ` (استاد ${escapeHtml(s.professor_name)})` : ""}: <b>${PERSIAN_WEEKDAYS[s.weekday]}</b>، ساعت ${toPersianDigits(s.start_time)} تا ${toPersianDigits(s.end_time)}`,
    );
  }
  await tg.sendMessage({ chat_id: message.chat.id, text: lines.join("\n"), parse_mode: "HTML", reply_to_message_id: message.message_id });
}

async function handleMaterialSearchQuery(
  db: D1Database,
  tg: TelegramApiClient,
  message: TelegramMessage,
  workspaceId: number,
  tz: string,
  parsed: ParsedPersianIntent,
): Promise<void> {
  let results: MaterialRecord[] = [];
  if (parsed.wantsRecent) {
    results = await MaterialAndUploadRepo.searchMaterials(db, workspaceId, {
      isWorkspaceId: true,
      courseId: parsed.course?.id,
      categorySlug: parsed.categorySlug ?? undefined,
      limit: 8,
    });
  } else {
    results = await MaterialAndUploadRepo.searchMaterials(db, workspaceId, {
      isWorkspaceId: true,
      courseId: parsed.course?.id,
      categorySlug: parsed.categorySlug ?? undefined,
      uploaderNameQuery: parsed.uploaderHint ?? undefined,
      limit: 10,
    });

    if (results.length === 0 && parsed.courseHint) {
      results = await MaterialAndUploadRepo.searchMaterials(db, workspaceId, {
        isWorkspaceId: true,
        query: parsed.courseHint,
        limit: 10,
      });
    }
    if (results.length === 0 && parsed.queryKeywords) {
      const kw = extractSearchTerm(parsed.queryKeywords);
      if (kw) {
        results = await MaterialAndUploadRepo.searchMaterials(db, workspaceId, {
          isWorkspaceId: true,
          query: kw,
          limit: 10,
        });
      }
    }
  }

  if (results.length === 0) {
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: "📭 فایل یا جزوه تاییدشده‌ای مطابق درخواست شما در مخزن ثبت نشده است. با /materials همه فایل‌ها را ببینید.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  await tg.sendMessage({
    chat_id: message.chat.id,
    text: formatMaterialsList(results, tz, "نتایج جست‌وجوی جزوه‌ها و منابع"),
    parse_mode: "HTML",
    reply_to_message_id: message.message_id,
    disable_web_page_preview: true,
  });
}

async function handleRetrievalQuery(
  db: D1Database,
  tg: TelegramApiClient,
  auth: AuthContext,
  message: TelegramMessage,
  tz: string,
  sectionId: number | null,
  parsed: ParsedPersianIntent,
): Promise<void> {
  const wsId = auth.workspace.id;
  const viewerId = auth.user.telegram_user_id;
  let records: AssignmentRecord[] = [];

  if (parsed.course || parsed.professor) {
    records = await AssignmentRepo.list(db, wsId, {
      isWorkspaceId: true,
      status: "all",
      courseId: parsed.course?.id,
      professorId: parsed.professor?.id,
      sectionId,
      viewerUserId: viewerId,
      limit: 10,
    });
  }

  if (records.length === 0 && (parsed.courseHint || parsed.professorHint)) {
    const q = parsed.courseHint ?? parsed.professorHint ?? "";
    records = await AssignmentRepo.search(db, wsId, q, 10, {
      isWorkspaceId: true,
      sectionId,
      viewerUserId: viewerId,
    });
  }

  if (records.length === 0 && parsed.queryKeywords) {
    const kw = extractSearchTerm(parsed.queryKeywords);
    if (kw) {
      records = await AssignmentRepo.search(db, wsId, kw, 10, {
        isWorkspaceId: true,
        sectionId,
        viewerUserId: viewerId,
      });
    } else {
      // Broad query like "تکالیف ما چیه؟" -> list active assignments for user's section + shared!
      records = await AssignmentRepo.list(db, wsId, {
        isWorkspaceId: true,
        status: "active",
        sectionId,
        viewerUserId: viewerId,
        limit: 10,
      });
    }
  }

  if (records.length === 0) {
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: "📭 رکورد تاییدشده‌ای در پایگاه داده برای گروه شما ثبت نشده است.\nاگر تکلیف جدیدی دارید، کافی است بنویسید تا ثبت و یادآوری شود.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  const secNote = sectionId
    ? ` (${escapeHtml(auth.sections.find((s) => s.id === sectionId)?.title ?? "")} و مشترک)`
    : "";
  const lines = [`🔎 <b>اطلاعات ثبت‌شده در پایگاه داده${secNote}:</b>`, ""];
  for (const r of records.slice(0, 6)) {
    const course = r.course_title || r.course_name_cache || "عمومی";
    const prof = r.professor_name || r.professor_name_cache || "نامشخص";
    const secLabel = r.visibility_scope === "personal" ? "شخصی" : formatSectionBadge(r.section_title);
    const due = r.due_at_utc ? formatJalaliDate(r.due_at_utc, tz, true) : "ندارد";
    const created = formatJalaliDate(r.created_at, tz, true);
    const statusBadge = r.status === "active" ? "🟢 فعال" : r.status === "completed" ? "✅ انجام‌شده" : r.status === "expired" ? "⌛ منقضی" : "❌ لغو";
    lines.push(
      `• <code>#${r.id}</code> <b>${escapeHtml(r.title)}</b> [${statusBadge}]`,
      `  📚 درس: ${escapeHtml(course)} | 👥 گروه: ${escapeHtml(secLabel)} | 👨‍🏫 استاد: ${escapeHtml(prof)}`,
      `  📅 مهلت: ${escapeHtml(due)}`,
      `  👤 ثبت‌شده توسط: ${escapeHtml(r.creator_name ?? String(r.created_by))} در ${escapeHtml(created)}`,
    );
    if (r.source_text) {
      lines.push(`  💬 متن مرجع: «${escapeHtml(r.source_text.slice(0, 120))}»`);
    }
  }

  await tg.sendMessage({
    chat_id: message.chat.id,
    text: lines.join("\n"),
    parse_mode: "HTML",
    reply_to_message_id: message.message_id,
  });
}

async function initiateAssignmentWizard(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  message: TelegramMessage;
  parsed: ParsedPersianIntent;
  rawText: string;
}): Promise<void> {
  const { env, tg, auth, message, parsed, rawText } = params;
  const ws = auth.workspace;
  const tz = ws.timezone || env.DEFAULT_TIMEZONE || "Asia/Tehran";

  let resolvedCourse: CourseRecord | null = parsed.course;
  if (!resolvedCourse && parsed.professor) {
    const allCourses = await CourseAndProfessorRepo.listCourses(env.DB, ws.id, { activeOnly: true, isWorkspaceId: true });
    const profCourses = allCourses.filter((c) => c.professor_id === parsed.professor!.id);
    if (profCourses.length === 1) resolvedCourse = profCourses[0];
  }

  const explicitSectionId = parsed.sectionScope === "section" ? (parsed.section?.id ?? null) : null;
  const defaultSectionId = auth.member.section_id ?? auth.telegramSection?.id ?? null;
  const effectiveSectionId =
    parsed.sectionScope === "shared" ? null : (explicitSectionId ?? defaultSectionId);

  let dueAtUtc = parsed.dateResult.dueAtUtc;
  let ambiguityReason = parsed.dateResult.reasonFa;

  if (parsed.dateResult.needsNextClassSession && resolvedCourse) {
    const nextSession = await findNextClassSessionUtc(env.DB, ws.id, resolvedCourse.id, tz, effectiveSectionId);
    if (nextSession) {
      dueAtUtc = nextSession;
      ambiguityReason = "تاریخ بر اساس جلسه بعدی این درس در برنامه کلاسی محاسبه شد. لطفاً تایید کنید.";
    } else {
      ambiguityReason = "جلسه‌ای برای این درس در برنامه کلاسی پیدا نشد. لطفاً تاریخ دقیق را وارد کنید.";
    }
  }

  const isPrivateOnlyUser = !auth.isAdmin && !auth.isGroupVerified && ws.allow_private_registration === 0;
  const sectionScope = isPrivateOnlyUser
    ? "personal"
    : parsed.sectionScope === "shared"
      ? "shared"
      : effectiveSectionId
        ? "section"
        : "shared";

  await startAddTaskWizard({
    db: env.DB,
    tg,
    auth,
    chatId: message.chat.id,
    replyToMessageId: message.message_id,
    prefill: {
      recordType: parsed.recordType,
      title: parsed.title || rawText.slice(0, 100),
      description: rawText,
      courseId: resolvedCourse?.id ?? null,
      courseNameCache: resolvedCourse?.title ?? parsed.courseHint,
      professorId: parsed.professor?.id ?? resolvedCourse?.professor_id ?? null,
      professorNameCache: parsed.professor?.name ?? resolvedCourse?.professor_name ?? parsed.professorHint,
      sectionScope,
      sectionId: effectiveSectionId,
      dueAtUtc,
      hasExplicitTime: parsed.dateResult.hasExplicitTime,
      timezone: tz,
      ambiguityNote: ambiguityReason,
      sourceMessageId: message.message_id,
      sourceChatId: message.chat.id,
      sourceText: rawText.slice(0, 400),
    },
  });
}

async function handleIncomingFileMessage(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  message: TelegramMessage;
  originUrl: string;
  captionText: string;
}): Promise<void> {
  const { env, tg, auth, message, originUrl, captionText } = params;
  const ws = auth.workspace;
  const maxBytes = Number.parseInt(env.MAX_TELEGRAM_DOWNLOAD_BYTES || String(DEFAULT_MAX_TELEGRAM_DOWNLOAD_BYTES), 10);

  let fileId = "";
  let fileUniqueId = "";
  let originalFilename = "";
  let mimeType: string | null = null;
  let fileSize: number | null = null;
  let isPhoto = false;

  if (message.document) {
    fileId = message.document.file_id;
    fileUniqueId = message.document.file_unique_id;
    originalFilename = message.document.file_name || `document_${message.message_id}`;
    mimeType = message.document.mime_type ?? null;
    fileSize = message.document.file_size ?? null;
  } else if (message.photo && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    fileId = largest.file_id;
    fileUniqueId = largest.file_unique_id;
    originalFilename = `note_${message.message_id}.jpg`;
    mimeType = "image/jpeg";
    fileSize = largest.file_size ?? null;
    isPhoto = true;
  } else {
    return;
  }

  const check = validateUploadMetadata({
    filename: originalFilename,
    mimeType,
    fileSize,
    maxBytes,
  });
  if (!check.ok) {
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: check.reasonFa,
      reply_to_message_id: message.message_id,
    });
    return;
  }

  const botUsername = await getCachedBotUsername(env.DB, tg);
  const cleanedCaption = stripBotMention(captionText, botUsername).replace(/^\/upload\b/i, "").trim();
  const hasUploadCue =
    auth.isPrivateChat ||
    /^\/upload\b/i.test(captionText) ||
    Boolean(botUsername && captionText.toLowerCase().includes(`@${botUsername.toLowerCase()}`)) ||
    Boolean(detectCategoryFromText(cleanedCaption));

  if (!hasUploadCue && isPhoto) {
    return;
  }

  const courses = await CourseAndProfessorRepo.listCourses(env.DB, ws.id, { activeOnly: true, isWorkspaceId: true });
  let matchedCourse: CourseRecord | null = null;
  if (cleanedCaption) {
    for (const c of courses) {
      if (normalizePersianText(cleanedCaption).includes(normalizePersianText(c.title))) {
        matchedCourse = c;
        break;
      }
    }
  }
  const detectedCat = detectCategoryFromText(cleanedCaption);

  const idempotencyKey = `${message.chat.id}:${message.message_id}:${fileUniqueId}`;
  const jobId = crypto.randomUUID();

  const { job, created } = await MaterialAndUploadRepo.createOrGetUploadJob(env.DB, {
    id: jobId,
    idempotencyKey,
    workspaceId: ws.id,
    chatId: message.chat.id,
    sectionId: auth.telegramSection?.id ?? auth.member.section_id ?? null,
    uploaderId: auth.user.telegram_user_id,
    uploaderName: auth.user.display_name,
    sourceMessageId: message.message_id,
    telegramFileId: fileId,
    telegramFileUniqueId: fileUniqueId,
    originalFilename,
    mimeType,
    fileSize,
    courseId: matchedCourse?.id ?? null,
    courseSlug: matchedCourse?.slug ?? "general",
    categorySlug: detectedCat?.slug ?? "notes",
    title: cleanedCaption || originalFilename,
    description: cleanedCaption || null,
    status: "awaiting_category",
  });

  if (!created && (job.status === "dispatched" || job.status === "processing" || job.status === "completed")) {
    return;
  }

  if (matchedCourse && detectedCat) {
    await dispatchJobToGitHub({
      env,
      tg,
      job,
      courseTitle: matchedCourse.title,
      timezone: ws.timezone,
      replyChatId: message.chat.id,
      replyToMessageId: message.message_id,
      originUrl,
    });
    return;
  }

  if (!hasUploadCue && !isPhoto) {
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: `📄 فایل <b>${escapeHtml(originalFilename)}</b> دریافت شد. آیا مایل هستید در مخزن جزوه‌های گیت‌هاب ذخیره شود؟`,
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
      reply_markup: uploadOfferKeyboard(job.id),
    });
    return;
  }

  if (matchedCourse) {
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: `📂 درس <b>${escapeHtml(matchedCourse.title)}</b> انتخاب شد. لطفاً دسته‌بندی فایل را انتخاب کنید:`,
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
      reply_markup: uploadCategoryPickerKeyboard(job.id),
    });
  } else {
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: `📚 فایل <b>${escapeHtml(originalFilename)}</b> مربوط به کدام درس است؟`,
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
      reply_markup: uploadCoursePickerKeyboard(job.id, courses),
    });
  }
}

async function dispatchJobToGitHub(params: {
  env: Env;
  tg: TelegramApiClient;
  job: UploadJobRecord;
  courseTitle: string;
  timezone: string;
  replyChatId: number;
  replyToMessageId?: number;
  editMessageId?: number;
  originUrl: string;
}): Promise<void> {
  const { env, tg, job, courseTitle, timezone, replyChatId, replyToMessageId, editMessageId, originUrl } = params;
  const cat = MATERIAL_CATEGORIES.find((c) => c.slug === job.category_slug);
  const categoryLabel = cat?.labelFa ?? "عمومی";
  const pendingMsg = `⏳ فایل <b>${escapeHtml(job.original_filename)}</b> در صف پردازش و ثبت در گیت‌هاب قرار گرفت...\n📚 درس: ${escapeHtml(courseTitle)} (${escapeHtml(categoryLabel)})`;

  let statusMsgId = editMessageId ?? job.status_message_id;
  if (editMessageId) {
    await tg.editMessageText({
      chat_id: replyChatId,
      message_id: editMessageId,
      text: pendingMsg,
      parse_mode: "HTML",
    });
  } else {
    const sent = await tg.sendMessage({
      chat_id: replyChatId,
      text: pendingMsg,
      parse_mode: "HTML",
      reply_to_message_id: replyToMessageId,
    });
    statusMsgId = sent?.message_id ?? null;
  }

  await MaterialAndUploadRepo.updateUploadJob(env.DB, job.id, {
    status: "queued",
    statusMessageId: statusMsgId,
    attemptsDelta: 1,
  });

  const callbackUrl = `${originUrl.replace(/\/$/, "")}/internal/upload-callback`;
  const dispatchRes = await dispatchMaterialUpload(env, {
    job: {
      id: job.id,
      idempotency_key: job.idempotency_key,
      chat_id: job.chat_id,
      source_message_id: job.source_message_id,
      status_message_id: statusMsgId,
    },
    file: {
      telegram_file_id: job.telegram_file_id,
      telegram_file_unique_id: job.telegram_file_unique_id,
      original_filename: job.original_filename,
      mime_type: job.mime_type,
      expected_size: job.file_size,
    },
    course: {
      id: job.course_id,
      slug: job.course_slug,
      title: courseTitle,
      category_slug: job.category_slug,
      category_label: categoryLabel,
      material_title: job.title || job.original_filename,
      description: job.description,
    },
    uploader: {
      id: job.uploader_id,
      name: job.uploader_name,
      timezone,
    },
    callback: {
      url: callbackUrl,
    },
  });

  if (!dispatchRes.ok) {
    await MaterialAndUploadRepo.updateUploadJob(env.DB, job.id, {
      status: "failed",
      errorMessage: dispatchRes.error.slice(0, 400),
    });
    const failText = "❌ ارسال دستور پردازش فایل به GitHub Actions با خطا مواجه شد. لطفاً تنظیمات توکن گیت‌هاب را بررسی کنید.";
    if (statusMsgId) {
      await tg.editMessageText({ chat_id: replyChatId, message_id: statusMsgId, text: failText });
    } else {
      await tg.sendMessage({ chat_id: replyChatId, text: failText, reply_to_message_id: replyToMessageId });
    }
    return;
  }

  await MaterialAndUploadRepo.updateUploadJob(env.DB, job.id, { status: "dispatched" });
}

async function handleCallbackQuery(
  query: TelegramCallbackQuery,
  env: Env,
  tg: TelegramApiClient,
  originUrl: string,
): Promise<void> {
  const data = query.data ?? "";
  const msg = query.message;
  if (!msg) {
    await tg.answerCallbackQuery(query.id);
    return;
  }

  const auth = await authorizeAndSyncActor({
    db: env.DB,
    tg,
    chat: msg.chat,
    fromUser: query.from,
    defaultTimezone: env.DEFAULT_TIMEZONE || "Asia/Tehran",
    adminUserIds: env.ADMIN_USER_IDS,
  });

  if (!auth.authorized) {
    await tg.answerCallbackQuery(query.id, "⛔ شما مجوز دسترسی ندارید.", true);
    return;
  }

  const ws = auth.workspace;
  const tz = ws.timezone || env.DEFAULT_TIMEZONE || "Asia/Tehran";
  const botUsername = await getCachedBotUsername(env.DB, tg);
  const viewSectionId = auth.member.section_id ?? auth.telegramSection?.id ?? null;
  const viewSectionTitle = viewSectionId
    ? auth.sections.find((s) => s.id === viewSectionId)?.title ?? null
    : null;

  // Section onboarding / settings pick
  if (data.startsWith("sec:pick:")) {
    const canChange =
      auth.isAdmin ||
      auth.member.section_id === null ||
      (ws.section_change_locked === 0 && auth.member.section_locked === 0);
    if (!canChange) {
      await tg.answerCallbackQuery(query.id, "🔒 تغییر گروه توسط مدیر قفل شده است.", true);
      return;
    }
    const sectionId = Number.parseInt(data.slice("sec:pick:".length), 10);
    const chosen = auth.sections.find((s) => s.id === sectionId);
    if (!chosen) {
      await tg.answerCallbackQuery(query.id, "❌ گروه انتخاب‌شده پیدا نشد.", true);
      return;
    }
    await GroupAndUserRepo.upsertWorkspaceMember(env.DB, ws.id, auth.user.telegram_user_id, {
      sectionId: chosen.id,
    });
    const verified = await GroupAndUserRepo.getWorkspaceMember(env.DB, ws.id, auth.user.telegram_user_id);
    if (!verified || verified.section_id !== chosen.id) {
      await tg.answerCallbackQuery(query.id, "❌ خطا در ذخیره گروه کلاسی.", true);
      return;
    }
    auth.member = verified;
    await tg.answerCallbackQuery(query.id, `${chosen.title} ثبت شد!`);
    await tg.editMessageText({
      chat_id: msg.chat.id,
      message_id: msg.message_id,
      text: `✅ گروه کلاسی شما روی <b>${escapeHtml(chosen.title)}</b> ثبت شد!\n\n${buildMainMenuText(auth)}`,
      parse_mode: "HTML",
      reply_markup: startMenuKeyboard(auth, botUsername),
    });
    return;
  }

  // Toggle DM notifications
  if (data === "cfg:toggle_dm") {
    const next = auth.user.dm_notifications_enabled === 0;
    const updatedUser = await GroupAndUserRepo.updateUserDmSettings(env.DB, auth.user.telegram_user_id, {
      dmNotificationsEnabled: next,
      dmBlocked: false,
    });
    auth.user = updatedUser;
    await tg.answerCallbackQuery(query.id, next ? "یادآور خصوصی روشن شد" : "یادآور خصوصی خاموش شد");
    await tg.editMessageText({
      chat_id: msg.chat.id,
      message_id: msg.message_id,
      text: buildSettingsText(auth),
      parse_mode: "HTML",
      reply_markup: settingsMenuKeyboard(auth),
    });
    return;
  }

  // Unified Wizard callbacks
  if (data.startsWith("wiz:")) {
    const notice = await handleWizardCallback({
      env,
      tg,
      auth,
      chatId: msg.chat.id,
      messageId: msg.message_id,
      data,
    });
    await tg.answerCallbackQuery(query.id, notice, Boolean(notice?.startsWith("⛔")));
    return;
  }

  // Draft assignment callbacks
  if (data.startsWith("draft:")) {
    const [, action, token, offsetArg] = data.split(":");
    const notice = await renderTaskConfirmationFromDraftCallback({
      env,
      tg,
      auth,
      chatId: msg.chat.id,
      messageId: msg.message_id,
      action: action as "confirm" | "cancel" | "off",
      token: token ?? "",
      offsetArg,
    });
    await tg.answerCallbackQuery(query.id, notice, Boolean(notice?.startsWith("⏳")));
    return;
  }

  // Navigation menu callbacks
  if (data.startsWith("nav:")) {
    const dest = data.slice("nav:".length);
    await tg.answerCallbackQuery(query.id);

    if (dest === "home") {
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: buildMainMenuText(auth),
        parse_mode: "HTML",
        reply_markup: startMenuKeyboard(auth, botUsername),
      });
    } else if (dest === "sched_menu") {
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: `📅 <b>منوی برنامه کلاسی</b>${viewSectionTitle ? ` (${escapeHtml(viewSectionTitle)})` : ""}`,
        parse_mode: "HTML",
        reply_markup: scheduleMenuKeyboard(auth.isAdmin, auth.sections),
      });
    } else if (dest === "tasks_menu") {
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: `📝 <b>منوی تکالیف و ددلاین‌ها</b>${viewSectionTitle ? ` (${escapeHtml(viewSectionTitle)})` : ""}`,
        parse_mode: "HTML",
        reply_markup: tasksMenuKeyboard(),
      });
    } else if (dest === "settings") {
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: buildSettingsText(auth),
        parse_mode: "HTML",
        reply_markup: settingsMenuKeyboard(auth),
      });
    } else if (dest === "today" || dest === "tomorrow") {
      const offset = dest === "today" ? 0 : 1;
      const text = await buildDayOverview(env.DB, ws.id, tz, offset, {
        sectionId: viewSectionId,
        sectionTitle: viewSectionTitle,
        viewerUserId: auth.user.telegram_user_id,
      });
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text,
        parse_mode: "HTML",
        reply_markup: scheduleMenuKeyboard(auth.isAdmin, auth.sections),
      });
    } else if (dest === "week" || dest === "week_all" || dest.startsWith("week_sec:")) {
      let targetSecId: number | null = viewSectionId;
      let targetSecTitle: string | null = viewSectionTitle;
      if (dest === "week_all" && auth.isAdmin) {
        targetSecId = null;
        targetSecTitle = null;
      } else if (dest.startsWith("week_sec:") && auth.isAdmin) {
        targetSecId = Number.parseInt(dest.slice("week_sec:".length), 10);
        targetSecTitle = auth.sections.find((s) => s.id === targetSecId)?.title ?? null;
      }
      const text = await buildWeeklyScheduleOverview(env.DB, ws.id, tz, true, {
        sectionId: targetSecId,
        sectionTitle: targetSecTitle,
        viewerUserId: auth.user.telegram_user_id,
      });
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text,
        parse_mode: "HTML",
        reply_markup: scheduleMenuKeyboard(auth.isAdmin, auth.sections),
      });
    } else if (dest === "deadlines" || dest === "expired") {
      const status = dest === "expired" ? "expired" : "active";
      const list = await AssignmentRepo.list(env.DB, ws.id, {
        isWorkspaceId: true,
        status,
        sectionId: auth.isAdmin && !viewSectionId ? null : viewSectionId,
        viewerUserId: auth.user.telegram_user_id,
        limit: 20,
      });
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: formatDeadlinesList(
          list,
          tz,
          new Date(),
          dest === "expired" ? "تکالیف منقضی‌شده" : "فهرست ددلاین‌ها و تکالیف فعال",
        ),
        parse_mode: "HTML",
        reply_markup: tasksMenuKeyboard(),
      });
    } else if (dest === "new_task") {
      await startAddTaskWizard({
        db: env.DB,
        tg,
        auth,
        chatId: msg.chat.id,
        editMessageId: msg.message_id,
        prefill: { guided: true, sourceMessageId: msg.message_id, sourceChatId: msg.chat.id },
      });
    } else if (dest === "reminders") {
      const reminders = await ReminderRepo.listPending(env.DB, ws.id, {
        isWorkspaceId: true,
        sectionId: auth.isAdmin && !viewSectionId ? null : viewSectionId,
        viewerUserId: auth.user.telegram_user_id,
        limit: 15,
      });
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: formatReminderList(reminders, tz),
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "➕ ثبت یادآور جدید", callback_data: "nav:new_task" }], [{ text: "🔙 بازگشت به منو", callback_data: "nav:home" }]] },
      });
    } else if (dest === "courses") {
      const courses = await CourseAndProfessorRepo.listCourses(env.DB, ws.id, {
        activeOnly: true,
        sectionId: auth.isAdmin ? null : viewSectionId,
        isWorkspaceId: true,
      });
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: courses.length ? "🎓 <b>درس‌های شما</b>\nروی هر درس بزنید:" : "📚 هنوز درسی ثبت نشده است.",
        parse_mode: "HTML",
        reply_markup: courses.length
          ? coursesOverviewKeyboard(courses)
          : { inline_keyboard: [[{ text: "🔙 بازگشت به منو", callback_data: "nav:home" }]] },
      });
    } else if (dest === "materials") {
      const mats = await MaterialAndUploadRepo.searchMaterials(env.DB, ws.id, { limit: 10, isWorkspaceId: true });
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: formatMaterialsList(mats, tz, "آخرین جزوه‌ها و فایل‌های ثبت‌شده"),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: [[{ text: "🔙 بازگشت به منو", callback_data: "nav:home" }]] },
      });
    } else if (dest === "upload_hint") {
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: "📤 <b>ارسال جزوه به مخزن گیت‌هاب</b>\n\nکافی است فایل PDF، عکس جزوه، Word یا PowerPoint را مستقیماً در همین چت ارسال کنید (ترجیحاً همراه با نام درس در کپشن).",
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "🔙 بازگشت به منو", callback_data: "nav:home" }]] },
      });
    } else if (dest === "mytasks") {
      const tasks = await AssignmentRepo.list(env.DB, ws.id, {
        isWorkspaceId: true,
        status: "active",
        createdBy: auth.isAdmin ? undefined : auth.user.telegram_user_id,
        viewerUserId: auth.user.telegram_user_id,
        limit: 10,
      });
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: tasks.length ? formatDeadlinesList(tasks, tz) : "📝 تکلیف فعالی ثبت نشده است.",
        parse_mode: "HTML",
        reply_markup: myTasksKeyboard(tasks),
      });
    } else if (dest === "help") {
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: buildHelpMessage(auth.isAdmin),
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "🔙 بازگشت به منو", callback_data: "nav:home" }]] },
      });
    }
    return;
  }

  // Course details callbacks
  if (data.startsWith("course:")) {
    await tg.answerCallbackQuery(query.id);
    const [, action, idStr] = data.split(":");
    const courseId = Number.parseInt(idStr ?? "", 10);
    const course = await CourseAndProfessorRepo.getCourseById(env.DB, ws.id, courseId, true);
    if (!course) return;

    if (action === "info") {
      const schedules = (await ScheduleRepo.list(env.DB, ws.id, { sectionId: auth.isAdmin ? null : viewSectionId, isWorkspaceId: true })).filter(
        (s) => s.course_id === courseId,
      );
      const schedLines = schedules.map(
        (s) => `• [${escapeHtml(s.section_title ?? "مشترک")}] ${PERSIAN_WEEKDAYS[s.weekday]} ${toPersianDigits(s.start_time)}–${toPersianDigits(s.end_time)}`,
      );
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: [
          `📘 <b>${escapeHtml(course.title)}</b>`,
          course.professor_name ? `👨‍🏫 استاد: ${escapeHtml(course.professor_name)}` : "",
          schedLines.length ? `\n📅 <b>ساعات کلاس:</b>\n${schedLines.join("\n")}` : "\n📅 برنامه کلاسی ثبت نشده است.",
        ]
          .filter(Boolean)
          .join("\n"),
        parse_mode: "HTML",
        reply_markup: courseDetailKeyboard(courseId),
      });
    } else if (action === "mats") {
      const mats = await MaterialAndUploadRepo.searchMaterials(env.DB, ws.id, { courseId, limit: 15, isWorkspaceId: true });
      await tg.sendMessage({
        chat_id: msg.chat.id,
        text: formatMaterialsList(mats, tz, `فایل‌های درس ${course.title}`),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
    } else if (action === "tasks") {
      const tasks = await AssignmentRepo.list(env.DB, ws.id, {
        isWorkspaceId: true,
        courseId,
        sectionId: auth.isAdmin ? null : viewSectionId,
        viewerUserId: auth.user.telegram_user_id,
        status: "active",
        limit: 15,
      });
      await tg.sendMessage({
        chat_id: msg.chat.id,
        text: formatDeadlinesList(tasks, tz),
        parse_mode: "HTML",
      });
    }
    return;
  }

  // Task completion/cancel callbacks
  if (data.startsWith("task:")) {
    const [, action, idStr] = data.split(":");
    const id = Number.parseInt(idStr ?? "", 10);
    const item = await AssignmentRepo.getById(env.DB, ws.id, id, true);
    if (!item) {
      await tg.answerCallbackQuery(query.id, "رکورد پیدا نشد", true);
      return;
    }
    if (!auth.isAdmin && item.created_by !== auth.user.telegram_user_id) {
      await tg.answerCallbackQuery(query.id, "⛔ فقط ثبت‌کننده یا مدیر مجاز است.", true);
      return;
    }
    const newStatus = action === "done" ? "completed" : "canceled";
    await AssignmentRepo.updateStatus(env.DB, ws.id, id, newStatus, true);
    await ReminderRepo.cancelPendingForAssignment(env.DB, id);
    await tg.answerCallbackQuery(query.id, newStatus === "completed" ? "انجام شد" : "لغو شد");
    await tg.sendMessage({
      chat_id: msg.chat.id,
      text: `${newStatus === "completed" ? "✅" : "🗑"} تکلیف #${id} (${escapeHtml(item.title)}) ${newStatus === "completed" ? "تکمیل" : "لغو"} و یادآورهای آن متوقف شد.`,
      parse_mode: "HTML",
    });
    return;
  }

  // File upload categorization callbacks
  if (data.startsWith("up:")) {
    const [, action, jobId, arg] = data.split(":");
    const job = await MaterialAndUploadRepo.getUploadJobById(env.DB, jobId ?? "");
    if (!job || job.workspace_id !== ws.id) {
      await tg.answerCallbackQuery(query.id, "درخواست آپلود پیدا نشد", true);
      return;
    }
    if (!auth.isAdmin && job.uploader_id !== auth.user.telegram_user_id) {
      await tg.answerCallbackQuery(query.id, "⛔ فقط فرستنده فایل یا مدیر می‌تواند دسته‌بندی کند.", true);
      return;
    }

    if (action === "cancel") {
      await MaterialAndUploadRepo.updateUploadJob(env.DB, job.id, { status: "canceled" });
      await tg.answerCallbackQuery(query.id, "لغو شد");
      await tg.editMessageText({ chat_id: msg.chat.id, message_id: msg.message_id, text: "🚫 آپلود این فایل لغو شد." });
      return;
    }

    if (action === "start") {
      const courses = await CourseAndProfessorRepo.listCourses(env.DB, ws.id, { activeOnly: true, isWorkspaceId: true });
      await tg.answerCallbackQuery(query.id);
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: `📚 فایل <b>${escapeHtml(job.original_filename)}</b> مربوط به کدام درس است؟`,
        parse_mode: "HTML",
        reply_markup: uploadCoursePickerKeyboard(job.id, courses),
      });
      return;
    }

    if (action === "course") {
      const courseId = Number.parseInt(arg ?? "0", 10);
      const course = courseId > 0 ? await CourseAndProfessorRepo.getCourseById(env.DB, ws.id, courseId, true) : null;
      await MaterialAndUploadRepo.updateUploadJob(env.DB, job.id, {
        courseId: course?.id ?? null,
        courseSlug: course?.slug ?? "general",
      });
      await tg.answerCallbackQuery(query.id);
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: `📂 درس <b>${escapeHtml(course?.title ?? "عمومی")}</b> انتخاب شد. حالا دسته‌بندی فایل را انتخاب کنید:`,
        parse_mode: "HTML",
        reply_markup: uploadCategoryPickerKeyboard(job.id),
      });
      return;
    }

    if (action === "cat") {
      const categorySlug = arg || "general";
      await MaterialAndUploadRepo.updateUploadJob(env.DB, job.id, { categorySlug });
      const freshJob = await MaterialAndUploadRepo.getUploadJobById(env.DB, job.id);
      if (!freshJob) return;
      const course = freshJob.course_id
        ? await CourseAndProfessorRepo.getCourseById(env.DB, ws.id, freshJob.course_id, true)
        : null;
      await tg.answerCallbackQuery(query.id, "در صف گیت‌هاب قرار گرفت");
      await dispatchJobToGitHub({
        env,
        tg,
        job: freshJob,
        courseTitle: course?.title ?? "عمومی",
        timezone: tz,
        replyChatId: msg.chat.id,
        editMessageId: msg.message_id,
        originUrl,
      });
      return;
    }
  }

  // Admin callbacks
  if (data.startsWith("adm:")) {
    const notice = await handleAdminCallback({
      env,
      tg,
      auth,
      chatId: msg.chat.id,
      messageId: msg.message_id,
      data,
    });
    await tg.answerCallbackQuery(query.id, notice, Boolean(notice?.startsWith("⛔")));
    return;
  }

  await tg.answerCallbackQuery(query.id);
}

function formatMaterialsList(materials: MaterialRecord[], tz: string, heading: string): string {
  if (materials.length === 0) {
    return "📁 هیچ جزوه یا فایلی در مخزن ثبت نشده است.";
  }
  const lines = [`📁 <b>${escapeHtml(heading)}</b>`, ""];
  for (const m of materials) {
    const course = m.course_title || m.course_slug;
    const when = formatJalaliDate(m.created_at, tz, false);
    lines.push(
      `• 📄 <b>${escapeHtml(m.title)}</b> (${escapeHtml(course)} — ${escapeHtml(m.category_label)})`,
      `  👤 ${escapeHtml(m.uploader_name)} | 📅 ${escapeHtml(when)}`,
      `  🔗 <a href="${escapeHtml(m.github_url)}">مشاهده و دانلود در گیت‌هاب</a>`,
    );
  }
  return lines.join("\n");
}

function extractSearchTerm(normText: string): string {
  const stopWords = new Set([
    "استاد", "دکتر", "درس", "کلاس", "جزوه", "فایل", "تکلیف", "تکالیف", "تمرین",
    "اطلاعیه", "پروژه", "جلسه", "قبل", "قبلی", "رو", "را", "برام", "پیدا", "کن",
    "بده", "نشون", "چی", "چیه", "بود", "چه", "کیه", "کدومه", "چیا", "هستن", "که",
    "گذاشت", "فرستاد", "فرستاده", "داده", "گفته", "برای", "آخرین", "اخرین",
    "ددلاین", "آماده", "کنیم", "ما", "گروه", "داریم",
  ]);

  const tokens = normalizePersianText(normText)
    .replace(/[؟?!.,،]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stopWords.has(t));

  return tokens.join(" ").trim();
}

function parseSlashCommand(text: string): { command: string; args: string } | null {
  if (!text.startsWith("/")) return null;
  const match = text.match(/^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return {
    command: match[1].toLowerCase(),
    args: (match[2] ?? "").trim(),
  };
}

function stripBotMention(text: string, botUsername: string | null): string {
  if (!botUsername) return text;
  const escaped = botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`@${escaped}\\b`, "gi"), "").trim();
}

async function getCachedBotUsername(db: D1Database, tg: TelegramApiClient): Promise<string | null> {
  const cached = await BotConfigRepo.get(db, "bot_username");
  if (cached) return cached;
  try {
    const me = await tg.getMe();
    if (me?.username) {
      await BotConfigRepo.set(db, "bot_username", me.username);
      return me.username;
    }
  } catch (err) {
    logger.warn("Could not fetch getMe for bot username", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return null;
}

function buildHelpMessage(isAdmin: boolean): string {
  const lines = [
    "📖 <b>راهنمای دستیار درسی</b>",
    "",
    "• برای باز کردن منو، دستور /start یا کلمه <b>گومبا</b> را بفرستید.",
    "• برای تنظیم گروه کلاسی (گروه ۱ یا ۲) و یادآور خصوصی، وارد <b>⚙️ تنظیمات</b> (/settings) شوید.",
    "",
    "<b>📅 برنامه و ددلاین‌ها:</b>",
    "• /today — کلاس‌ها و کارهای امروز",
    "• /tomorrow — برنامه فردا",
    "• /week — برنامه هفتگی گروه شما",
    "• /courses — لیست درس‌ها",
    "• /deadlines — فهرست تکالیف و ددلاین‌ها",
    "",
    "<b>📝 تکالیف و جزوه‌ها:</b>",
    "• /task — ثبت مرحله‌به‌مرحله تکلیف و یادآوری (۷۲ و ۲۴ ساعت قبل)",
    "• /mytasks — مدیریت یا تکمیل تکالیف",
    "• /materials — جست‌وجوی جزوه‌های گیت‌هاب",
    "• /cancel یا <b>انصراف</b> — لغو عملیات جاری",
  ];
  if (isAdmin) {
    lines.push("", "<b>🛠 مدیریت:</b>", "• /admin — پنل مدیریت، ثبت درس مرحله‌ای و تنظیم گروه‌ها", "• /setup — اتصال گروه تلگرام به محیط درسی");
  }
  return lines.join("\n");
}
