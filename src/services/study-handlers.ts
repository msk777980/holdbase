import {
  DEFAULT_MAX_TELEGRAM_DOWNLOAD_BYTES,
  DEFAULT_REMINDER_OFFSETS_MINUTES,
  MATERIAL_CATEGORIES,
} from "../config/constants";
import {
  AssignmentRepo,
  BotConfigRepo,
  ConversationStateRepo,
  CourseAndProfessorRepo,
  MaterialAndUploadRepo,
  ReminderRepo,
  ScheduleRepo,
} from "../db/repositories";
import { generateRandomTokenHex } from "../lib/crypto";
import { formatJalaliDate, PERSIAN_WEEKDAYS } from "../lib/jalali";
import { logger } from "../lib/logger";
import {
  escapeHtml,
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
  confirmDraftKeyboard,
  courseDetailKeyboard,
  coursesOverviewKeyboard,
  myTasksKeyboard,
  startMenuKeyboard,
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
import { handleAdminCallback, handleAdminCommand, handleAdminWizardInput, handleSetupCommand } from "./admin-handlers";
import { authorizeAndSyncActor, enforceRateLimit, type AuthContext } from "./auth";
import { dispatchMaterialUpload } from "./github-dispatch";
import { formatReminderList } from "./reminder-engine";
import {
  buildDayOverview,
  buildWeeklyScheduleOverview,
  findNextClassSessionUtc,
  formatDeadlinesList,
} from "./schedule-service";

interface DraftAssignmentState {
  token: string;
  groupId: number;
  recordType: "assignment" | "exam" | "project" | "announcement";
  title: string;
  description: string | null;
  courseId: number | null;
  courseNameCache: string | null;
  professorId: number | null;
  professorNameCache: string | null;
  dueAtUtc: string | null;
  hasExplicitTime: boolean;
  timezone: string;
  sourceMessageId: number;
  sourceChatId: number;
  sourceText: string;
  offsetsMinutes: number[];
  awaitingDateClarification?: boolean;
}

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
  });

  if (!auth.authorized || !auth.activeGroup) {
    if (message.chat.type === "private" || cmdInfo?.command === "start" || cmdInfo?.command === "help") {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: buildUnauthorizedMessage(auth.reason, message.chat.type),
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
      });
    }
    return;
  }

  const group = auth.activeGroup;
  const hasFile = Boolean(message.document || (message.photo && message.photo.length > 0));
  const rateAllowed = await enforceRateLimit(
    env.DB,
    group.telegram_chat_id,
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

  // Handle file upload (document or photo)
  if (hasFile) {
    await handleIncomingFileMessage({ env, tg, auth, message, originUrl, captionText: rawText });
    return;
  }

  if (!rawText) return;

  // Handle slash commands
  if (cmdInfo) {
    await handleCommand({ env, tg, auth, message, command: cmdInfo.command, argsText: cmdInfo.args, originUrl });
    return;
  }

  // Check active conversation state (e.g. reply to bot clarification, /upload flow, admin wizard)
  const activeState = await ConversationStateRepo.get(env.DB, message.chat.id, auth.user.telegram_user_id);
  const botUsername = await getCachedBotUsername(env.DB, tg);
  const isReplyToBot = Boolean(message.reply_to_message?.from?.is_bot);
  const mentionsBot = Boolean(
    botUsername && rawText.toLowerCase().includes(`@${botUsername.toLowerCase()}`),
  );

  if (activeState && (isReplyToBot || auth.isPrivateChat || mentionsBot)) {
    const handled = await handleActiveStateInput({
      env,
      tg,
      auth,
      message,
      stateType: activeState.state_type,
      payloadJson: activeState.payload_json,
      text: stripBotMention(rawText, botUsername),
    });
    if (handled) return;
  }

  const cleanedText = stripBotMention(rawText, botUsername);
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
  const group = auth.activeGroup!;
  const groupId = group.telegram_chat_id;
  const tz = group.timezone || env.DEFAULT_TIMEZONE || "Asia/Tehran";

  switch (command) {
    case "start": {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: [
          `سلام <b>${escapeHtml(auth.user.display_name)}</b> 👋`,
          "من <b>دستیار آموزشی هوشمند کلاس</b> هستم.",
          "",
          "می‌توانید با زبان طبیعی فارسی یا از دکمه‌های زیر استفاده کنید:",
          "• ثبت تکلیف و یادآوری (مثلاً: «استاد احمدی گفته تمرین صفحه ۲۵ رو تا هفته آینده تحویل بدید»)",
          "• برنامه امروز، فردا و هفتگی کلاس‌ها",
          "• جست‌وجوی تکالیف، اطلاعیه‌ها و جزوه‌ها",
          "• ارسال فایل/عکس جزوه و آرشیو خودکار در گیت‌هاب",
        ].join("\n"),
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
        reply_markup: startMenuKeyboard(auth.isAdmin),
      });
      return;
    }

    case "help": {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: buildHelpMessage(),
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
      });
      return;
    }

    case "today": {
      const text = await buildDayOverview(env.DB, groupId, tz, 0);
      await tg.sendMessage({ chat_id: message.chat.id, text, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "tomorrow": {
      const text = await buildDayOverview(env.DB, groupId, tz, 1);
      await tg.sendMessage({ chat_id: message.chat.id, text, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "week":
    case "schedule": {
      const text = await buildWeeklyScheduleOverview(env.DB, groupId, tz, command === "week");
      await tg.sendMessage({ chat_id: message.chat.id, text, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "courses": {
      const courses = await CourseAndProfessorRepo.listCourses(env.DB, groupId);
      if (courses.length === 0) {
        await tg.sendMessage({
          chat_id: message.chat.id,
          text: "📚 هنوز درسی ثبت نشده است. مدیر گروه می‌تواند از /admin درس‌ها را اضافه کند.",
          reply_to_message_id: message.message_id,
        });
        return;
      }
      const lines = ["📚 <b>درس‌های ثبت‌شده کلاس:</b>", ""];
      for (const c of courses) {
        lines.push(`• <b>${escapeHtml(c.title)}</b>${c.professor_name ? ` — 👨‍🏫 ${escapeHtml(c.professor_name)}` : ""}`);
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
      const list = await AssignmentRepo.list(env.DB, groupId, { status: "active", limit: 20 });
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: formatDeadlinesList(list, tz),
        parse_mode: "HTML",
        reply_to_message_id: message.message_id,
      });
      return;
    }

    case "mytasks": {
      const tasks = await AssignmentRepo.list(env.DB, groupId, {
        status: "active",
        createdBy: auth.isAdmin ? undefined : auth.user.telegram_user_id,
        limit: 12,
      });
      const reminders = await ReminderRepo.listPending(env.DB, groupId, {
        createdBy: auth.isAdmin ? undefined : auth.user.telegram_user_id,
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
        reply_markup: tasks.length > 0 ? myTasksKeyboard(tasks) : undefined,
      });
      return;
    }

    case "cancel": {
      const trimmed = normalizePersianText(argsText);
      if (trimmed) {
        const id = Number.parseInt(trimmed.replace(/^#/, ""), 10);
        if (Number.isFinite(id)) {
          const item = await AssignmentRepo.getById(env.DB, groupId, id);
          if (!item) {
            await tg.sendMessage({ chat_id: message.chat.id, text: "❌ رکوردی با این شناسه پیدا نشد.", reply_to_message_id: message.message_id });
            return;
          }
          if (!auth.isAdmin && item.created_by !== auth.user.telegram_user_id) {
            await tg.sendMessage({ chat_id: message.chat.id, text: "⛔ فقط ثبت‌کننده یا مدیر گروه می‌تواند این مورد را لغو کند.", reply_to_message_id: message.message_id });
            return;
          }
          await AssignmentRepo.updateStatus(env.DB, groupId, id, "canceled");
          await ReminderRepo.cancelPendingForAssignment(env.DB, id);
          await tg.sendMessage({ chat_id: message.chat.id, text: `✅ تکلیف #${id} و یادآورهای آن لغو شد.`, reply_to_message_id: message.message_id });
          return;
        }
      }
      await ConversationStateRepo.clear(env.DB, message.chat.id, auth.user.telegram_user_id);
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: "✅ عملیات جاری لغو شد.",
        reply_to_message_id: message.message_id,
      });
      return;
    }

    case "task":
    case "remind": {
      if (!argsText) {
        await ConversationStateRepo.set(
          env.DB,
          message.chat.id,
          auth.user.telegram_user_id,
          "awaiting_task_text",
          { groupId },
          message.message_id,
        );
        await tg.sendMessage({
          chat_id: message.chat.id,
          text: "📝 متن تکلیف یا یادآوری را به صورت فارسی بنویسید (برای لغو /cancel):\nمثال:\n«استاد احمدی گفته تمرین صفحه ۲۵ رو تا پنج‌شنبه ۱۰ دی ساعت ۱۸ تحویل بدید»",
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
        forceCreate: true,
      });
      return;
    }

    case "materials": {
      const mats = argsText
        ? await MaterialAndUploadRepo.searchMaterials(env.DB, groupId, { query: argsText, limit: 10 })
        : await MaterialAndUploadRepo.searchMaterials(env.DB, groupId, { limit: 10 });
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
      const courses = await CourseAndProfessorRepo.listCourses(env.DB, groupId);
      await ConversationStateRepo.set(
        env.DB,
        message.chat.id,
        auth.user.telegram_user_id,
        "awaiting_upload_file",
        { groupId, captionHint: argsText || null },
        message.message_id,
      );
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: [
          "📤 <b>ارسال جزوه یا فایل درسی</b>",
          "لطفاً فایل (PDF، تصویر، Word، PowerPoint و...) را همراه با کپشن یا در همین چت ارسال کنید.",
          courses.length > 0 ? `درس‌های موجود: ${courses.map((c) => escapeHtml(c.title)).join("، ")}` : "",
          "برای انصراف /cancel را بزنید.",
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
          text: "❓ دستور ناشناخته است. برای مشاهده دستورات /help را بزنید.",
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
  const group = auth.activeGroup!;
  const groupId = group.telegram_chat_id;
  const tz = group.timezone || env.DEFAULT_TIMEZONE || "Asia/Tehran";

  const [courses, professors] = await Promise.all([
    CourseAndProfessorRepo.listCourses(env.DB, groupId),
    CourseAndProfessorRepo.listProfessors(env.DB, groupId),
  ]);

  let parsed = parsePersianIntent(text, { courses, professors, timeZone: tz });

  if (parsed.type === "unknown" && forceCreate) {
    parsed = {
      ...parsed,
      type: "create_assignment",
      confidence: "medium",
      title: text.slice(0, 120),
      description: text,
    };
  }

  // Optional grounded Workers AI fallback ONLY when directed at the bot and deterministic parser returned unknown
  if (parsed.type === "unknown" && isDirectInteraction) {
    const aiOut = await tryAiExtractIntent(env, text, courses, professors);
    if (aiOut && aiOut.intent !== "unknown") {
      const matchedCourse = aiOut.course_name
        ? await CourseAndProfessorRepo.findCourseByQuery(env.DB, groupId, aiOut.course_name)
        : null;
      const matchedProf = aiOut.professor_name
        ? await CourseAndProfessorRepo.findProfessorByQuery(env.DB, groupId, aiOut.professor_name)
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

  // In group chat without direct mention/reply, ignore casual non-educational messages
  if (parsed.type === "unknown") {
    if (isDirectInteraction) {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: "🤔 متوجه منظور دقیق نشدم. می‌توانید از /help یا نمونه‌های زیر استفاده کنید:\n• «تکلیف درس متن پایه چی بود؟»\n• «جزوه گرامر رو پیدا کن»\n• «امروز چه کلاس‌هایی داریم؟»\n• «استاد احمدی گفته تمرین صفحه ۲۵ رو تا پنج‌شنبه ۱۰ دی تحویل بدید»",
        reply_to_message_id: message.message_id,
      });
    }
    return;
  }

  // Route parsed intents
  switch (parsed.type) {
    case "schedule_today": {
      const out = await buildDayOverview(env.DB, groupId, tz, 0);
      await tg.sendMessage({ chat_id: message.chat.id, text: out, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "schedule_tomorrow": {
      const out = await buildDayOverview(env.DB, groupId, tz, 1);
      await tg.sendMessage({ chat_id: message.chat.id, text: out, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "schedule_week": {
      const out = await buildWeeklyScheduleOverview(env.DB, groupId, tz, true);
      await tg.sendMessage({ chat_id: message.chat.id, text: out, parse_mode: "HTML", reply_to_message_id: message.message_id });
      return;
    }

    case "schedule_query": {
      await handleScheduleSpecificQuery(env.DB, tg, message, groupId, parsed);
      return;
    }

    case "material_search": {
      await handleMaterialSearchQuery(env.DB, tg, message, groupId, tz, parsed);
      return;
    }

    case "retrieval_query": {
      await handleRetrievalQuery(env.DB, tg, message, groupId, tz, parsed);
      return;
    }

    case "create_assignment":
    case "create_reminder": {
      await initiateAssignmentConfirmation({ env, tg, auth, message, parsed, rawText: text });
      return;
    }
  }
}

async function handleScheduleSpecificQuery(
  db: D1Database,
  tg: TelegramApiClient,
  message: TelegramMessage,
  groupId: number,
  parsed: ParsedPersianIntent,
): Promise<void> {
  const all = await ScheduleRepo.list(db, groupId);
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
      text: "📭 رکورد تاییدشده‌ای برای این کلاس در برنامه هفتگی ثبت نشده است. می‌توانید با /week برنامه کامل را ببینید.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  const lines = ["🎓 <b>زمان برگزاری کلاس‌های یافت‌شده:</b>", ""];
  for (const s of filtered) {
    lines.push(
      `• <b>${escapeHtml(s.course_title ?? "درس")}</b>${s.professor_name ? ` (استاد ${escapeHtml(s.professor_name)})` : ""}: <b>${PERSIAN_WEEKDAYS[s.weekday]}</b>، ساعت ${toPersianDigits(s.start_time)} تا ${toPersianDigits(s.end_time)}${s.location ? ` — 📍 ${escapeHtml(s.location)}` : ""}`,
    );
  }
  await tg.sendMessage({ chat_id: message.chat.id, text: lines.join("\n"), parse_mode: "HTML", reply_to_message_id: message.message_id });
}

async function handleMaterialSearchQuery(
  db: D1Database,
  tg: TelegramApiClient,
  message: TelegramMessage,
  groupId: number,
  tz: string,
  parsed: ParsedPersianIntent,
): Promise<void> {
  let results: MaterialRecord[] = [];
  if (parsed.wantsRecent) {
    results = await MaterialAndUploadRepo.searchMaterials(db, groupId, {
      courseId: parsed.course?.id,
      categorySlug: parsed.categorySlug ?? undefined,
      limit: 8,
    });
  } else {
    results = await MaterialAndUploadRepo.searchMaterials(db, groupId, {
      courseId: parsed.course?.id,
      categorySlug: parsed.categorySlug ?? undefined,
      uploaderNameQuery: parsed.uploaderHint ?? undefined,
      limit: 10,
    });

    if (results.length === 0 && parsed.courseHint) {
      results = await MaterialAndUploadRepo.searchMaterials(db, groupId, {
        query: parsed.courseHint,
        limit: 10,
      });
    }
    if (results.length === 0 && parsed.queryKeywords) {
      // Extract meaningful keywords (excluding stop words)
      const kw = extractSearchTerm(parsed.queryKeywords);
      if (kw) {
        results = await MaterialAndUploadRepo.searchMaterials(db, groupId, { query: kw, limit: 10 });
      }
    }
  }

  if (results.length === 0) {
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: "📭 فایل یا جزوه تاییدشده‌ای مطابق درخواست شما در مخزن ثبت نشده است. با /materials می‌توانید همه فایل‌ها را ببینید.",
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
  message: TelegramMessage,
  groupId: number,
  tz: string,
  parsed: ParsedPersianIntent,
): Promise<void> {
  let records: AssignmentRecord[] = [];

  if (parsed.course || parsed.professor) {
    records = await AssignmentRepo.list(db, groupId, {
      status: "all",
      courseId: parsed.course?.id,
      professorId: parsed.professor?.id,
      limit: 10,
    });
  }

  if (records.length === 0 && (parsed.courseHint || parsed.professorHint)) {
    const q = parsed.courseHint ?? parsed.professorHint ?? "";
    records = await AssignmentRepo.search(db, groupId, q, 10);
  }

  if (records.length === 0 && parsed.queryKeywords) {
    const kw = extractSearchTerm(parsed.queryKeywords);
    if (kw) {
      records = await AssignmentRepo.search(db, groupId, kw, 10);
    }
  }

  if (records.length === 0) {
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: "📭 رکورد تاییدشده‌ای در پایگاه داده برای این پرسش ثبت نشده است.\nاگر مورد جدیدی از طرف استاد اعلام شده، می‌توانید آن را ارسال کنید تا ثبت و یادآوری شود.",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  const lines = ["🔎 <b>اطلاعات ثبت‌شده در پایگاه داده:</b>", ""];
  for (const r of records.slice(0, 6)) {
    const course = r.course_title || r.course_name_cache || "عمومی";
    const prof = r.professor_name || r.professor_name_cache || "نامشخص";
    const due = r.due_at_utc ? formatJalaliDate(r.due_at_utc, tz, true) : "ندارد";
    const created = formatJalaliDate(r.created_at, tz, true);
    const statusBadge = r.status === "active" ? "🟢 فعال" : r.status === "completed" ? "✅ انجام‌شده" : r.status === "expired" ? "⌛ منقضی" : "❌ لغو";
    lines.push(
      `• <code>#${r.id}</code> <b>${escapeHtml(r.title)}</b> [${statusBadge}]`,
      `  📚 درس: ${escapeHtml(course)} | 👨‍🏫 استاد: ${escapeHtml(prof)}`,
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

async function initiateAssignmentConfirmation(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  message: TelegramMessage;
  parsed: ParsedPersianIntent;
  rawText: string;
}): Promise<void> {
  const { env, tg, auth, message, parsed, rawText } = params;
  const group = auth.activeGroup!;
  const groupId = group.telegram_chat_id;
  const tz = group.timezone || env.DEFAULT_TIMEZONE || "Asia/Tehran";

  // Link course from professor if only professor matched and professor has 1 course
  let resolvedCourse: CourseRecord | null = parsed.course;
  if (!resolvedCourse && parsed.professor) {
    const allCourses = await CourseAndProfessorRepo.listCourses(env.DB, groupId);
    const profCourses = allCourses.filter((c) => c.professor_id === parsed.professor!.id);
    if (profCourses.length === 1) resolvedCourse = profCourses[0];
  }

  let dueAtUtc = parsed.dateResult.dueAtUtc;
  let ambiguityReason = parsed.dateResult.reasonFa;

  if (parsed.dateResult.needsNextClassSession && resolvedCourse) {
    const nextSession = await findNextClassSessionUtc(env.DB, groupId, resolvedCourse.id, tz);
    if (nextSession) {
      dueAtUtc = nextSession;
      ambiguityReason = "تاریخ بر اساس زمان جلسه بعدی این درس در برنامه هفتگی محاسبه شد. لطفاً تایید کنید.";
    } else {
      ambiguityReason = "جلسه‌ای برای این درس در برنامه هفتگی پیدا نشد. لطفاً تاریخ دقیق را وارد کنید (مثلاً: ۱۰ دی ساعت ۱۸).";
    }
  }

  let defaultOffsets: number[] = [...DEFAULT_REMINDER_OFFSETS_MINUTES];
  try {
    const parsedOffsets = JSON.parse(group.default_reminder_offsets_json) as number[];
    if (Array.isArray(parsedOffsets) && parsedOffsets.length > 0) defaultOffsets = parsedOffsets;
  } catch {
    // keep defaults
  }

  const token = generateRandomTokenHex(4);
  const draft: DraftAssignmentState = {
    token,
    groupId,
    recordType: parsed.recordType,
    title: parsed.title || rawText.slice(0, 100),
    description: rawText,
    courseId: resolvedCourse?.id ?? null,
    courseNameCache: resolvedCourse?.title ?? parsed.courseHint,
    professorId: parsed.professor?.id ?? resolvedCourse?.professor_id ?? null,
    professorNameCache: parsed.professor?.name ?? resolvedCourse?.professor_name ?? parsed.professorHint,
    dueAtUtc,
    hasExplicitTime: parsed.dateResult.hasExplicitTime,
    timezone: tz,
    sourceMessageId: message.message_id,
    sourceChatId: message.chat.id,
    sourceText: rawText.slice(0, 400),
    offsetsMinutes: defaultOffsets,
    awaitingDateClarification: !dueAtUtc && parsed.recordType !== "announcement",
  };

  if (draft.awaitingDateClarification) {
    await ConversationStateRepo.set(
      env.DB,
      message.chat.id,
      auth.user.telegram_user_id,
      "clarify_draft_date",
      draft,
      message.message_id,
    );
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: [
        "❓ <b>برای ثبت دقیق تکلیف و یادآور، زمان مهلت مشخص نیست:</b>",
        `📝 موضوع تشخیص‌داده‌شده: <b>${escapeHtml(draft.title)}</b>`,
        draft.courseNameCache ? `📚 درس: ${escapeHtml(draft.courseNameCache)}` : "",
        "",
        ambiguityReason ? `⚠️ ${escapeHtml(ambiguityReason)}` : "لطفاً تاریخ و ساعت دقیق تحویل را در پاسخ همین پیام بنویسید (مثلاً: <code>پنج‌شنبه ۱۰ دی ساعت ۱۸</code> یا <code>۱۴۰۵/۱۰/۱۰</code>)، یا اگر بدون مهلت است /cancel بزنید.",
      ]
        .filter(Boolean)
        .join("\n"),
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
    });
    return;
  }

  await ConversationStateRepo.set(
    env.DB,
    message.chat.id,
    auth.user.telegram_user_id,
    "confirm_draft_assignment",
    draft,
    message.message_id,
  );

  await tg.sendMessage({
    chat_id: message.chat.id,
    text: formatDraftPreviewHtml(draft, ambiguityReason),
    parse_mode: "HTML",
    reply_to_message_id: message.message_id,
    reply_markup: confirmDraftKeyboard(token),
  });
}

function formatDraftPreviewHtml(draft: DraftAssignmentState, note?: string): string {
  const dueStr = draft.dueAtUtc
    ? formatJalaliDate(draft.dueAtUtc, draft.timezone, true)
    : "بدون مهلت مشخص";
  const hoursStr = draft.offsetsMinutes.map((m) => toPersianDigits(Math.round(m / 60))).join(" و ");

  const lines = [
    "📋 <b>پیش‌نمایش ثبت تکلیف / یادآوری (لطفاً تایید کنید)</b>",
    "",
    `📚 <b>درس:</b> ${escapeHtml(draft.courseNameCache ?? "عمومی / نامشخص")}`,
    `👨‍🏫 <b>استاد:</b> ${escapeHtml(draft.professorNameCache ?? "نامشخص")}`,
    `📝 <b>عنوان:</b> ${escapeHtml(draft.title)}`,
    `📅 <b>مهلت تحویل:</b> ${escapeHtml(dueStr)}${!draft.hasExplicitTime && draft.dueAtUtc ? " (پیش‌فرض پایان روز)" : ""}`,
    draft.dueAtUtc ? `⏰ <b>یادآوری خودکار:</b> ${hoursStr} ساعت قبل از مهلت` : "",
  ];
  if (note) {
    lines.push("", `⚠️ <i>${escapeHtml(note)}</i>`);
  }
  lines.push("", "اگر تاریخ یا ساعت نیاز به تغییر دارد، مستقیم تاریخ جدید را در پاسخ بنویسید یا دکمه تایید را بزنید.");
  return lines.filter(Boolean).join("\n");
}

async function handleActiveStateInput(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  message: TelegramMessage;
  stateType: string;
  payloadJson: string;
  text: string;
}): Promise<boolean> {
  const { env, tg, auth, message, stateType, payloadJson, text } = params;
  const group = auth.activeGroup!;

  if (stateType === "admin_add_course" || stateType === "admin_add_schedule") {
    return handleAdminWizardInput({
      db: env.DB,
      tg,
      chatId: message.chat.id,
      messageId: message.message_id,
      userId: auth.user.telegram_user_id,
      stateType,
      groupId: group.telegram_chat_id,
      timeZone: group.timezone,
      text,
    });
  }

  if (stateType === "awaiting_task_text") {
    await ConversationStateRepo.clear(env.DB, message.chat.id, auth.user.telegram_user_id);
    await handleNaturalLanguageMessage({
      env,
      tg,
      auth,
      message,
      text,
      isDirectInteraction: true,
      forceCreate: true,
    });
    return true;
  }

  if (stateType === "clarify_draft_date" || stateType === "confirm_draft_assignment") {
    const draft = JSON.parse(payloadJson) as DraftAssignmentState;
    const norm = normalizePersianText(text);

    if (norm === "تایید" || norm === "بله" || norm === "اوکی" || norm === "ثبت") {
      if (draft.dueAtUtc) {
        await finalizeDraftAssignment(env.DB, tg, auth, message.chat.id, message.message_id, draft);
        await ConversationStateRepo.clear(env.DB, message.chat.id, auth.user.telegram_user_id);
        return true;
      }
    }

    const parsedDate = parsePersianDateTime(text, draft.timezone);
    if (!parsedDate.found || !parsedDate.dueAtUtc) {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: "⚠️ هنوز تاریخ معتبری در پاسخ شما تشخیص داده نشد. لطفاً مثال «۱۰ دی ساعت ۱۸» یا «۱۴۰۵/۱۰/۱۰» را بنویسید، یا /cancel بزنید.",
        reply_to_message_id: message.message_id,
      });
      return true;
    }

    draft.dueAtUtc = parsedDate.dueAtUtc;
    draft.hasExplicitTime = parsedDate.hasExplicitTime;
    draft.awaitingDateClarification = false;

    await ConversationStateRepo.set(
      env.DB,
      message.chat.id,
      auth.user.telegram_user_id,
      "confirm_draft_assignment",
      draft,
      message.message_id,
    );
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: formatDraftPreviewHtml(draft, parsedDate.reasonFa),
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
      reply_markup: confirmDraftKeyboard(draft.token),
    });
    return true;
  }

  return false;
}

async function finalizeDraftAssignment(
  db: D1Database,
  tg: TelegramApiClient,
  auth: AuthContext,
  replyChatId: number,
  replyToMessageId: number | undefined,
  draft: DraftAssignmentState,
): Promise<void> {
  const assignment = await AssignmentRepo.create(db, {
    chatId: draft.groupId,
    courseId: draft.courseId,
    professorId: draft.professorId,
    recordType: draft.recordType,
    title: draft.title,
    description: draft.description,
    courseNameCache: draft.courseNameCache,
    professorNameCache: draft.professorNameCache,
    dueAtUtc: draft.dueAtUtc,
    hasExplicitTime: draft.hasExplicitTime,
    timezone: draft.timezone,
    sourceMessageId: draft.sourceMessageId,
    sourceChatId: draft.sourceChatId,
    sourceText: draft.sourceText,
    reminderOffsets: draft.offsetsMinutes,
    createdBy: auth.user.telegram_user_id,
  });

  const remCount = await ReminderRepo.createAssignmentOffsetReminders(db, assignment, draft.offsetsMinutes);
  const dueDisplay = assignment.due_at_utc
    ? formatJalaliDate(assignment.due_at_utc, draft.timezone, true)
    : "ثبت‌شده (بدون ددلاین)";

  await tg.sendMessage({
    chat_id: replyChatId,
    text: [
      `✅ <b>رکورد #${assignment.id} با موفقیت ثبت شد!</b>`,
      `📚 درس: ${escapeHtml(assignment.course_title || assignment.course_name_cache || "عمومی")}`,
      `📝 عنوان: ${escapeHtml(assignment.title)}`,
      `📅 مهلت: ${escapeHtml(dueDisplay)}`,
      remCount > 0 ? `🔔 تعداد یادآور زمان‌بندی‌شده: <b>${toPersianDigits(remCount)}</b>` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    parse_mode: "HTML",
    reply_to_message_id: replyToMessageId,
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
  const group = auth.activeGroup!;
  const groupId = group.telegram_chat_id;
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

  // Validate size, extension, and MIME type strictly BEFORE dispatching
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

  const activeState = await ConversationStateRepo.get(env.DB, message.chat.id, auth.user.telegram_user_id);
  const inUploadWizard = activeState?.state_type === "awaiting_upload_file";
  const botUsername = await getCachedBotUsername(env.DB, tg);
  const cleanedCaption = stripBotMention(captionText, botUsername).replace(/^\/upload\b/i, "").trim();
  const hasUploadCue =
    inUploadWizard ||
    auth.isPrivateChat ||
    /^\/upload\b/i.test(captionText) ||
    Boolean(botUsername && captionText.toLowerCase().includes(`@${botUsername.toLowerCase()}`)) ||
    Boolean(detectCategoryFromText(cleanedCaption));

  // Ignore casual group photos unless captioned/cued for study repository; for documents offer quick button if uncaptioned
  if (!hasUploadCue && isPhoto) {
    return;
  }

  const courses = await CourseAndProfessorRepo.listCourses(env.DB, groupId);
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

  const idempotencyKey = `${groupId}:${message.message_id}:${fileUniqueId}`;
  const jobId = crypto.randomUUID();

  const { job, created } = await MaterialAndUploadRepo.createOrGetUploadJob(env.DB, {
    id: jobId,
    idempotencyKey,
    chatId: groupId,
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

  if (inUploadWizard) {
    await ConversationStateRepo.clear(env.DB, message.chat.id, auth.user.telegram_user_id);
  }

  // If both course (or single general) and explicit category were detected via caption, dispatch immediately!
  if (matchedCourse && detectedCat) {
    await dispatchJobToGitHub({
      env,
      tg,
      job,
      courseTitle: matchedCourse.title,
      timezone: group.timezone,
      replyChatId: message.chat.id,
      replyToMessageId: message.message_id,
      originUrl,
    });
    return;
  }

  // Uncaptioned document in group: offer explicit confirmation button first so group isn't spammed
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

  // Interactive course picker (or category picker if course already matched)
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
  });

  if (!auth.authorized || !auth.activeGroup) {
    await tg.answerCallbackQuery(query.id, "⛔ شما مجوز دسترسی ندارید.", true);
    return;
  }

  const group = auth.activeGroup;
  const groupId = group.telegram_chat_id;
  const tz = group.timezone || env.DEFAULT_TIMEZONE || "Asia/Tehran";

  // Navigation menu callbacks
  if (data.startsWith("nav:")) {
    const dest = data.slice("nav:".length);
    await tg.answerCallbackQuery(query.id);
    if (dest === "today") {
      await tg.sendMessage({ chat_id: msg.chat.id, text: await buildDayOverview(env.DB, groupId, tz, 0), parse_mode: "HTML" });
    } else if (dest === "tomorrow") {
      await tg.sendMessage({ chat_id: msg.chat.id, text: await buildDayOverview(env.DB, groupId, tz, 1), parse_mode: "HTML" });
    } else if (dest === "week") {
      await tg.sendMessage({ chat_id: msg.chat.id, text: await buildWeeklyScheduleOverview(env.DB, groupId, tz, true), parse_mode: "HTML" });
    } else if (dest === "deadlines") {
      const list = await AssignmentRepo.list(env.DB, groupId, { status: "active", limit: 20 });
      await tg.sendMessage({ chat_id: msg.chat.id, text: formatDeadlinesList(list, tz), parse_mode: "HTML" });
    } else if (dest === "courses") {
      const courses = await CourseAndProfessorRepo.listCourses(env.DB, groupId);
      await tg.sendMessage({
        chat_id: msg.chat.id,
        text: courses.length ? "📚 یک درس را انتخاب کنید:" : "📚 درسی ثبت نشده است.",
        reply_markup: courses.length ? coursesOverviewKeyboard(courses) : undefined,
      });
    } else if (dest === "materials") {
      const mats = await MaterialAndUploadRepo.searchMaterials(env.DB, groupId, { limit: 10 });
      await tg.sendMessage({
        chat_id: msg.chat.id,
        text: formatMaterialsList(mats, tz, "آخرین جزوه‌ها و فایل‌های ثبت‌شده"),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
    } else if (dest === "mytasks") {
      const tasks = await AssignmentRepo.list(env.DB, groupId, {
        status: "active",
        createdBy: auth.isAdmin ? undefined : auth.user.telegram_user_id,
        limit: 10,
      });
      await tg.sendMessage({
        chat_id: msg.chat.id,
        text: tasks.length ? formatDeadlinesList(tasks, tz) : "📝 تکلیف فعالی ثبت نشده است.",
        parse_mode: "HTML",
        reply_markup: tasks.length ? myTasksKeyboard(tasks) : undefined,
      });
    } else if (dest === "help") {
      await tg.sendMessage({ chat_id: msg.chat.id, text: buildHelpMessage(), parse_mode: "HTML" });
    }
    return;
  }

  // Course details callbacks
  if (data.startsWith("course:")) {
    await tg.answerCallbackQuery(query.id);
    const [, action, idStr] = data.split(":");
    const courseId = Number.parseInt(idStr ?? "", 10);
    const course = await CourseAndProfessorRepo.getCourseById(env.DB, groupId, courseId);
    if (!course) return;

    if (action === "info") {
      const schedules = (await ScheduleRepo.list(env.DB, groupId)).filter((s) => s.course_id === courseId);
      const schedLines = schedules.map(
        (s) => `• ${PERSIAN_WEEKDAYS[s.weekday]} ${toPersianDigits(s.start_time)}–${toPersianDigits(s.end_time)}${s.location ? ` (${escapeHtml(s.location)})` : ""}`,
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
      const mats = await MaterialAndUploadRepo.searchMaterials(env.DB, groupId, { courseId, limit: 15 });
      await tg.sendMessage({
        chat_id: msg.chat.id,
        text: formatMaterialsList(mats, tz, `فایل‌های درس ${course.title}`),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
    } else if (action === "tasks") {
      const tasks = await AssignmentRepo.list(env.DB, groupId, { courseId, status: "active", limit: 15 });
      await tg.sendMessage({
        chat_id: msg.chat.id,
        text: formatDeadlinesList(tasks, tz),
        parse_mode: "HTML",
      });
    }
    return;
  }

  // Draft assignment confirmation callbacks
  if (data.startsWith("draft:")) {
    const [, action, token, offsetArg] = data.split(":");
    const state = await ConversationStateRepo.get(env.DB, msg.chat.id, auth.user.telegram_user_id);
    if (!state || state.state_type !== "confirm_draft_assignment") {
      await tg.answerCallbackQuery(query.id, "⏳ این پیش‌نویس منقضی شده یا متعلق به شما نیست.", true);
      return;
    }
    const draft = JSON.parse(state.payload_json) as DraftAssignmentState;
    if (draft.token !== token) {
      await tg.answerCallbackQuery(query.id, "⏳ پیش‌نویس نامعتبر است.", true);
      return;
    }

    if (action === "cancel") {
      await ConversationStateRepo.clear(env.DB, msg.chat.id, auth.user.telegram_user_id);
      await tg.answerCallbackQuery(query.id, "لغو شد");
      await tg.editMessageText({ chat_id: msg.chat.id, message_id: msg.message_id, text: "❌ ثبت تکلیف لغو شد." });
      return;
    }

    if (action === "off" && offsetArg) {
      draft.offsetsMinutes = offsetArg.split(",").map((x) => Number.parseInt(x, 10)).filter((n) => n > 0);
      await ConversationStateRepo.set(env.DB, msg.chat.id, auth.user.telegram_user_id, "confirm_draft_assignment", draft, msg.message_id);
      await tg.answerCallbackQuery(query.id, "یادآورها به‌روزرسانی شد");
      await tg.editMessageText({
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        text: formatDraftPreviewHtml(draft),
        parse_mode: "HTML",
        reply_markup: confirmDraftKeyboard(token),
      });
      return;
    }

    if (action === "confirm") {
      await ConversationStateRepo.clear(env.DB, msg.chat.id, auth.user.telegram_user_id);
      await tg.answerCallbackQuery(query.id, "ثبت شد!");
      await tg.editMessageText({ chat_id: msg.chat.id, message_id: msg.message_id, text: "✅ تایید شد؛ در حال ذخیره..." });
      await finalizeDraftAssignment(env.DB, tg, auth, msg.chat.id, undefined, draft);
      return;
    }
  }

  // Task completion/cancel callbacks
  if (data.startsWith("task:")) {
    const [, action, idStr] = data.split(":");
    const id = Number.parseInt(idStr ?? "", 10);
    const item = await AssignmentRepo.getById(env.DB, groupId, id);
    if (!item) {
      await tg.answerCallbackQuery(query.id, "رکورد پیدا نشد", true);
      return;
    }
    if (!auth.isAdmin && item.created_by !== auth.user.telegram_user_id) {
      await tg.answerCallbackQuery(query.id, "⛔ فقط ثبت‌کننده یا مدیر مجاز است.", true);
      return;
    }
    const newStatus = action === "done" ? "completed" : "canceled";
    await AssignmentRepo.updateStatus(env.DB, groupId, id, newStatus);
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
    if (!job || job.chat_id !== groupId) {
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
      const courses = await CourseAndProfessorRepo.listCourses(env.DB, groupId);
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
      const course = courseId > 0 ? await CourseAndProfessorRepo.getCourseById(env.DB, groupId, courseId) : null;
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
        ? await CourseAndProfessorRepo.getCourseById(env.DB, groupId, freshJob.course_id)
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
    "استاد",
    "دکتر",
    "درس",
    "کلاس",
    "جزوه",
    "فایل",
    "تکلیف",
    "تمرین",
    "اطلاعیه",
    "پروژه",
    "جلسه",
    "قبل",
    "قبلی",
    "رو",
    "را",
    "برام",
    "پیدا",
    "کن",
    "بده",
    "نشون",
    "چی",
    "چیه",
    "بود",
    "چه",
    "کیه",
    "کدومه",
    "چیا",
    "هستن",
    "که",
    "گذاشت",
    "فرستاد",
    "فرستاده",
    "داده",
    "گفته",
    "برای",
    "آخرین",
    "اخرین",
    "ددلاین",
    "آماده",
    "کنیم",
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

function buildUnauthorizedMessage(reason: AuthContext["reason"], chatType: string): string {
  if (reason === "banned") {
    return "⛔ دسترسی شما در این گروه مسدود شده است.";
  }
  if (chatType === "private") {
    return "ℹ️ این ربات مخصوص اعضای گروه درسی دانشگاهی است.\nابتدا ربات را به گروه درسی اضافه کنید تا مدیر گروه دستور <code>/setup</code> را در گروه اجرا کند.";
  }
  return "ℹ️ این گروه هنوز برای دستیار آموزشی فعال نشده است.\nلطفاً یکی از مدیران گروه دستور <code>/setup</code> را ارسال کند.";
}

function buildHelpMessage(): string {
  return [
    "📖 <b>راهنمای دستیار آموزشی کلاس</b>",
    "",
    "<b>📅 برنامه کلاسی و ددلاین‌ها:</b>",
    "• /today — کلاس‌ها و کارهای امروز",
    "• /tomorrow — برنامه فردا",
    "• /week — برنامه هفتگی + ددلاین‌های هفته",
    "• /schedule — برنامه کامل کلاس‌ها",
    "• /courses — لیست درس‌ها و اساتید",
    "• /deadlines — فهرست ددلاین‌های فعال",
    "",
    "<b>📝 تکالیف و یادآوری‌ها:</b>",
    "• /task — ثبت تکلیف یا اطلاعیه جدید",
    "• /remind — ثبت یادآور جدید",
    "• /mytasks — مدیریت، تکمیل یا لغو تکالیف و یادآورها",
    "• /cancel — لغو عملیات فعلی یا <code>/cancel شناسه</code>",
    "",
    "<b>📁 جزوه‌ها و منابع درسی (گیت‌هاب):</b>",
    "• /materials — مشاهده یا جست‌وجوی فایل‌ها (<code>/materials گرامر</code>)",
    "• /upload — راهنما و شروع ارسال جزوه/عکس به مخزن گیت‌هاب",
    "• /ask — پرسش به زبان طبیعی (یا منشن ربات در گروه)",
    "",
    "<b>💬 نمونه‌های گفت‌وگوی طبیعی فارسی:</b>",
    "• «استاد احمدی گفته تمرین صفحه ۲۵ رو تا هفته آینده تحویل بدید.»",
    "• «استاد گفت پروژه رو تا پنج‌شنبه ۱۰ دی ارسال کنیم.»",
    "• «تکلیف درس متن پایه چی بود؟»",
    "• «جزوه گرامر رو برام پیدا کن.»",
    "• «امروز چه کلاس‌هایی داریم؟»",
  ].join("\n");
}
