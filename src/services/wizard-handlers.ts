import { DEFAULT_REMINDER_OFFSETS_MINUTES } from "../config/constants";
import {
  AssignmentRepo,
  BotConfigRepo,
  ConversationStateRepo,
  CourseAndProfessorRepo,
  ReminderRepo,
  ScheduleRepo,
  WorkspaceRepo,
} from "../db/repositories";
import { formatJalaliDate, parseWeekdayName, PERSIAN_WEEKDAYS } from "../lib/jalali";
import { logger } from "../lib/logger";
import {
  escapeHtml,
  isBackTriggerWord,
  isCancelTriggerWord,
  normalizePersianText,
  parseFlexibleTime,
  toPersianDigits,
} from "../lib/sanitize";
import { detectSectionReference, parsePersianDateTime } from "../nlp/persian-parser";
import type { InlineKeyboardButton, InlineKeyboardMarkup, TelegramApiClient } from "../telegram/api";
import { adminMainKeyboard, startMenuKeyboard } from "../telegram/keyboards";
import type {
  AcademicSectionRecord,
  ClassScheduleRecord,
  RecordType,
  TelegramMessage,
  VisibilityScope,
  WizardSession,
} from "../types";
import type { AuthContext } from "./auth";
import { findNextClassSessionUtc } from "./schedule-service";
import {
  clearWizardSession,
  createWizardSession,
  isWizardStateType,
  loadWizardSession,
  popWizardStep,
  pushWizardStep,
  saveWizardSession,
  wizardNavRow,
} from "./wizard-engine";

export interface AddCourseWizardData {
  title?: string;
  sectionScope?: "section" | "shared";
  sectionId?: number | null;
  sectionLabel?: string;
  skipSchedule?: boolean;
  weekday?: number;
  startTime?: string;
  endTime?: string;
  professorName?: string | null;
  editingField?: "title" | "section" | "weekday" | "start_time" | "end_time" | "professor" | null;
}

export interface EditScheduleWizardData {
  scheduleId: number;
  courseTitle: string;
  weekday: number;
  startTime: string;
  endTime: string;
  sectionId: number | null;
  sectionLabel: string;
  newStartTime?: string;
}

export interface AddTaskWizardData {
  recordType: RecordType;
  title?: string;
  description?: string | null;
  courseId?: number | null;
  courseNameCache?: string | null;
  professorId?: number | null;
  professorNameCache?: string | null;
  sectionScope?: VisibilityScope;
  sectionId?: number | null;
  sectionLabel?: string;
  dueAtUtc?: string | null;
  hasExplicitTime?: boolean;
  timezone: string;
  ambiguityNote?: string;
  offsetsMinutes: number[];
  sourceMessageId: number;
  sourceChatId: number;
  sourceText: string;
  guided?: boolean;
}

export interface ManageSectionWizardData {
  action: "add_section";
  title?: string;
}

type AddCourseSession = WizardSession<AddCourseWizardData> & { workflow: "add_course" };
type EditScheduleSession = WizardSession<EditScheduleWizardData> & { workflow: "edit_schedule" };
type AddTaskSession = WizardSession<AddTaskWizardData> & { workflow: "add_task" };
type ManageSectionsSession = WizardSession<ManageSectionWizardData> & { workflow: "manage_sections" };
type AnyWizardSession = AddCourseSession | EditScheduleSession | AddTaskSession | ManageSectionsSession;

function isAnyWizardSession(value: unknown): value is AnyWizardSession {
  if (typeof value !== "object" || value === null) return false;
  if (!("workflow" in value) || !("token" in value) || !("step" in value) || !("data" in value)) {
    return false;
  }
  const wf = value.workflow;
  return wf === "add_course" || wf === "edit_schedule" || wf === "add_task" || wf === "manage_sections";
}

async function loadAnyWizardSession(
  db: D1Database,
  chatId: number,
  userId: number,
): Promise<AnyWizardSession | null> {
  const rec = await ConversationStateRepo.get(db, chatId, userId);
  if (!rec || !isWizardStateType(rec.state_type)) return null;
  try {
    const parsed: unknown = JSON.parse(rec.payload_json);
    return isAnyWizardSession(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function formatClockFromMinutes(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, totalMinutes));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function parseClockMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map((x) => Number.parseInt(x, 10));
  return h * 60 + m;
}

function formatSectionLabel(
  sections: AcademicSectionRecord[],
  scope: "section" | "shared" | "personal" | "auto" | undefined,
  sectionId: number | null | undefined,
): string {
  if (scope === "personal") return "فقط یادآور شخصی من";
  if (sectionId) {
    return sections.find((s) => s.id === sectionId)?.title ?? "گروه انتخاب‌شده";
  }
  return sections.length === 2 ? "هر دو گروه" : "همه گروه‌ها (مشترک)";
}

async function sendOrEditPrompt(params: {
  tg: TelegramApiClient;
  chatId: number;
  replyToMessageId?: number;
  editMessageId?: number | null;
  text: string;
  replyMarkup?: InlineKeyboardMarkup;
}): Promise<number | null> {
  if (params.editMessageId) {
    const edited = await params.tg.editMessageText({
      chat_id: params.chatId,
      message_id: params.editMessageId,
      text: params.text,
      parse_mode: "HTML",
      reply_markup: params.replyMarkup,
    });
    if (edited) return params.editMessageId;
  }
  const sent = await params.tg.sendMessage({
    chat_id: params.chatId,
    text: params.text,
    parse_mode: "HTML",
    reply_to_message_id: params.replyToMessageId,
    reply_markup: params.replyMarkup,
  });
  return sent?.message_id ?? null;
}

export async function startAddCourseWizard(params: {
  db: D1Database;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  replyToMessageId?: number;
  editMessageId?: number | null;
  prefill?: Partial<AddCourseWizardData>;
}): Promise<void> {
  const { db, tg, auth, chatId, replyToMessageId, editMessageId, prefill } = params;
  const data: AddCourseWizardData = {
    editingField: null,
    ...prefill,
  };

  let initialStep = "title";
  if (data.title && !data.sectionScope) initialStep = "section";
  else if (data.title && data.sectionScope && data.weekday === undefined && !data.skipSchedule) initialStep = "weekday";
  else if (data.title && data.sectionScope && (data.skipSchedule || (data.weekday !== undefined && data.startTime && data.endTime))) {
    initialStep = "confirm";
  }

  const session = createWizardSession<AddCourseWizardData>(
    "add_course",
    initialStep,
    auth.workspace.id,
    data,
    editMessageId ?? null,
  );
  await saveWizardSession(db, chatId, auth.user.telegram_user_id, session);
  await renderAddCourseStep({ db, tg, auth, chatId, session, replyToMessageId, editMessageId });
}

async function renderAddCourseStep(params: {
  db: D1Database;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  session: WizardSession<AddCourseWizardData>;
  replyToMessageId?: number;
  editMessageId?: number | null;
  errorPrefix?: string;
}): Promise<void> {
  const { db, tg, auth, chatId, session, replyToMessageId, editMessageId, errorPrefix } = params;
  const d = session.data;
  const canBack = session.history.length > 0;
  const sections = auth.sections;
  const warn = errorPrefix ? `${escapeHtml(errorPrefix)}\n\n` : "";

  let text = "";
  let keyboard: InlineKeyboardMarkup = { inline_keyboard: [wizardNavRow(session.token, canBack)] };

  switch (session.step) {
    case "title": {
      text = `${warn}📘 <b>مرحله ۱ از ۵</b>\n\nنام درس چیه؟\n<i>مثال: متن پایه</i>`;
      break;
    }

    case "section": {
      text = `${warn}👥 <b>مرحله ۲ از ۵</b>\n\nدرس «<b>${escapeHtml(d.title ?? "")}</b>» مربوط به کدوم گروه کلاسیه؟`;
      const rows: InlineKeyboardButton[][] = [];
      for (let i = 0; i < sections.length; i += 2) {
        rows.push(
          sections.slice(i, i + 2).map((s) => ({
            text: s.title,
            callback_data: `wiz:cs_sec:${session.token}:${s.id}`,
          })),
        );
      }
      rows.push([
        {
          text: sections.length === 2 ? "هر دو گروه" : "همه گروه‌ها",
          callback_data: `wiz:cs_sec:${session.token}:all`,
        },
      ]);
      rows.push(wizardNavRow(session.token, canBack));
      keyboard = { inline_keyboard: rows };
      break;
    }

    case "weekday": {
      const secText = d.sectionLabel ?? formatSectionLabel(sections, d.sectionScope, d.sectionId);
      text = `${warn}📅 <b>مرحله ۳ از ۵</b>\n\nکلاس «<b>${escapeHtml(d.title ?? "")}</b>» (${escapeHtml(secText)}) چه روزیه؟`;
      keyboard = {
        inline_keyboard: [
          [
            { text: "شنبه", callback_data: `wiz:cs_day:${session.token}:6` },
            { text: "یکشنبه", callback_data: `wiz:cs_day:${session.token}:0` },
          ],
          [
            { text: "دوشنبه", callback_data: `wiz:cs_day:${session.token}:1` },
            { text: "سه‌شنبه", callback_data: `wiz:cs_day:${session.token}:2` },
          ],
          [
            { text: "چهارشنبه", callback_data: `wiz:cs_day:${session.token}:3` },
            { text: "پنج‌شنبه", callback_data: `wiz:cs_day:${session.token}:4` },
          ],
          [
            { text: "جمعه", callback_data: `wiz:cs_day:${session.token}:5` },
            { text: "⏭ بدون زمان کلاس", callback_data: `wiz:cs_day:${session.token}:skip` },
          ],
          wizardNavRow(session.token, canBack),
        ],
      };
      break;
    }

    case "start_time": {
      text = `${warn}🕒 <b>مرحله ۴ از ۵</b>\n\nساعت شروع کلاس چنده؟\n<i>می‌توانید ساعت را بنویسید (مثلاً ۱۰:۳۰، 10:30 یا 10.30) یا از گزینه‌های آماده انتخاب کنید:</i>`;
      keyboard = {
        inline_keyboard: [
          [
            { text: "۰۸:۰۰", callback_data: `wiz:cs_st:${session.token}:08:00` },
            { text: "۱۰:۰۰", callback_data: `wiz:cs_st:${session.token}:10:00` },
            { text: "۱۰:۳۰", callback_data: `wiz:cs_st:${session.token}:10:30` },
          ],
          [
            { text: "۱۳:۳۰", callback_data: `wiz:cs_st:${session.token}:13:30` },
            { text: "۱۵:۳۰", callback_data: `wiz:cs_st:${session.token}:15:30` },
            { text: "۱۷:۳۰", callback_data: `wiz:cs_st:${session.token}:17:30` },
          ],
          wizardNavRow(session.token, canBack),
        ],
      };
      break;
    }

    case "end_time": {
      const startMin = d.startTime ? parseClockMinutes(d.startTime) : 8 * 60;
      const quickOptions = [60, 90, 120]
        .map((add) => startMin + add)
        .filter((m) => m <= 23 * 60 + 59)
        .map((m) => {
          const hhmm = formatClockFromMinutes(m);
          return {
            text: toPersianDigits(hhmm),
            callback_data: `wiz:cs_et:${session.token}:${hhmm}`,
          };
        });
      text = `${warn}🕓 <b>مرحله ۵ از ۵</b>\n\nساعت پایان کلاس چنده؟\n<i>(شروع: ${toPersianDigits(d.startTime ?? "")} — می‌توانید تایپ کنید یا انتخاب کنید)</i>`;
      const rows: InlineKeyboardButton[][] = [];
      if (quickOptions.length > 0) rows.push(quickOptions);
      rows.push(wizardNavRow(session.token, canBack));
      keyboard = { inline_keyboard: rows };
      break;
    }

    case "professor": {
      text = `${warn}👨‍🏫 <b>نام استاد درس (اختیاری)</b>\n\nنام استاد چیه؟`;
      keyboard = {
        inline_keyboard: [
          [{ text: "⏭ بدون استاد", callback_data: `wiz:cs_prof_skip:${session.token}` }],
          wizardNavRow(session.token, canBack),
        ],
      };
      break;
    }

    case "edit_menu": {
      text = "✏️ <b>کدام مورد ویرایش شود؟</b>";
      const rows: InlineKeyboardButton[][] = [
        [
          { text: "📘 نام درس", callback_data: `wiz:cs_edit:${session.token}:title` },
          { text: "👥 گروه کلاسی", callback_data: `wiz:cs_edit:${session.token}:section` },
        ],
        [
          { text: "📅 روز هفته", callback_data: `wiz:cs_edit:${session.token}:weekday` },
          { text: "🕒 ساعت شروع", callback_data: `wiz:cs_edit:${session.token}:start_time` },
        ],
      ];
      if (!d.skipSchedule && d.startTime) {
        rows.push([
          { text: "🕓 ساعت پایان", callback_data: `wiz:cs_edit:${session.token}:end_time` },
          { text: "👨‍🏫 نام استاد", callback_data: `wiz:cs_edit:${session.token}:professor` },
        ]);
      }
      rows.push(wizardNavRow(session.token, canBack));
      keyboard = { inline_keyboard: rows };
      break;
    }

    case "confirm":
    default: {
      const secText = d.sectionLabel ?? formatSectionLabel(sections, d.sectionScope, d.sectionId);
      const timeSummary = d.skipSchedule
        ? "بدون زمان‌بندی کلاسی"
        : `${PERSIAN_WEEKDAYS[d.weekday ?? 6]} — ${toPersianDigits(d.startTime ?? "")} تا ${toPersianDigits(d.endTime ?? "")}`;
      const lines = [
        `${warn}📋 <b>خلاصه ثبت درس</b>`,
        "",
        `درس <b>«${escapeHtml(d.title ?? "")}»</b> برای <b>${escapeHtml(secText)}</b> با این مشخصات ثبت بشه؟`,
        "",
        `📘 <b>درس:</b> ${escapeHtml(d.title ?? "")}`,
        `👥 <b>گروه:</b> ${escapeHtml(secText)}`,
        d.skipSchedule ? `📅 <b>زمان کلاس:</b> ${timeSummary}` : `📅 <b>روز:</b> ${PERSIAN_WEEKDAYS[d.weekday ?? 6]}`,
        !d.skipSchedule ? `🕒 <b>ساعت:</b> ${toPersianDigits(d.startTime ?? "")} تا ${toPersianDigits(d.endTime ?? "")}` : "",
        d.professorName ? `👨‍🏫 <b>استاد:</b> ${escapeHtml(d.professorName)}` : "",
      ].filter(Boolean);
      text = lines.join("\n");
      keyboard = {
        inline_keyboard: [
          [{ text: "✅ تأیید و ثبت", callback_data: `wiz:cs_save:${session.token}` }],
          [
            { text: "✏️ ویرایش", callback_data: `wiz:cs_editmenu:${session.token}` },
            { text: "👨‍🏫 نام استاد", callback_data: `wiz:cs_edit:${session.token}:professor` },
          ],
          wizardNavRow(session.token, canBack),
        ],
      };
      break;
    }
  }

  const msgId = await sendOrEditPrompt({
    tg,
    chatId,
    replyToMessageId,
    editMessageId,
    text,
    replyMarkup: keyboard,
  });
  await saveWizardSession(db, chatId, auth.user.telegram_user_id, session, msgId);
}

export async function startAddTaskWizard(params: {
  db: D1Database;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  replyToMessageId?: number;
  editMessageId?: number | null;
  prefill?: Partial<AddTaskWizardData>;
}): Promise<void> {
  const { db, tg, auth, chatId, replyToMessageId, editMessageId, prefill } = params;
  const tz = auth.workspace.timezone || "Asia/Tehran";
  let defaultOffsets: number[] = [...DEFAULT_REMINDER_OFFSETS_MINUTES];
  try {
    const parsed = JSON.parse(auth.workspace.default_reminder_offsets_json) as number[];
    if (Array.isArray(parsed) && parsed.length > 0) defaultOffsets = parsed;
  } catch {
    // keep default
  }

  const isPrivateOnlyUser = !auth.isAdmin && !auth.isGroupVerified && auth.workspace.allow_private_registration === 0;
  const userSection = auth.member.section_id
    ? auth.sections.find((s) => s.id === auth.member.section_id) ?? null
    : null;

  let sectionScope: VisibilityScope = prefill?.sectionScope ?? (isPrivateOnlyUser ? "personal" : userSection ? "section" : "shared");
  let sectionId: number | null =
    prefill?.sectionId !== undefined
      ? prefill.sectionId
      : isPrivateOnlyUser
        ? auth.member.section_id ?? null
        : userSection?.id ?? null;

  if (prefill?.sectionScope === "shared") {
    sectionId = null;
  }

  const data: AddTaskWizardData = {
    recordType: prefill?.recordType ?? "assignment",
    title: prefill?.title,
    description: prefill?.description ?? null,
    courseId: prefill?.courseId ?? null,
    courseNameCache: prefill?.courseNameCache ?? null,
    professorId: prefill?.professorId ?? null,
    professorNameCache: prefill?.professorNameCache ?? null,
    sectionScope,
    sectionId,
    sectionLabel: formatSectionLabel(auth.sections, sectionScope, sectionId),
    dueAtUtc: prefill?.dueAtUtc ?? null,
    hasExplicitTime: prefill?.hasExplicitTime ?? false,
    timezone: prefill?.timezone ?? tz,
    ambiguityNote: prefill?.ambiguityNote,
    offsetsMinutes: prefill?.offsetsMinutes ?? defaultOffsets,
    sourceMessageId: prefill?.sourceMessageId ?? replyToMessageId ?? 0,
    sourceChatId: prefill?.sourceChatId ?? chatId,
    sourceText: prefill?.sourceText ?? "",
    guided: prefill?.guided ?? false,
  };

  let step = "confirm";
  if (!data.title) {
    step = "title";
  } else if (data.guided && data.courseId === null && !data.courseNameCache) {
    const courses = await CourseAndProfessorRepo.listCourses(db, auth.workspace.id, {
      activeOnly: true,
      sectionId: auth.isAdmin ? null : auth.member.section_id,
      isWorkspaceId: true,
    });
    if (courses.length > 0) {
      step = "course";
    } else if (!data.dueAtUtc && data.recordType !== "announcement") {
      step = "due";
    }
  } else if (!data.dueAtUtc && data.recordType !== "announcement") {
    step = "due";
  }

  const session = createWizardSession<AddTaskWizardData>(
    "add_task",
    step,
    auth.workspace.id,
    data,
    editMessageId ?? null,
  );
  await saveWizardSession(db, chatId, auth.user.telegram_user_id, session);
  await renderAddTaskStep({ db, tg, auth, chatId, session, replyToMessageId, editMessageId });
}

async function renderAddTaskStep(params: {
  db: D1Database;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  session: WizardSession<AddTaskWizardData>;
  replyToMessageId?: number;
  editMessageId?: number | null;
  errorPrefix?: string;
}): Promise<void> {
  const { db, tg, auth, chatId, session, replyToMessageId, editMessageId, errorPrefix } = params;
  const d = session.data;
  const canBack = session.history.length > 0;
  const warn = errorPrefix ? `${escapeHtml(errorPrefix)}\n\n` : "";

  let text = "";
  let keyboard: InlineKeyboardMarkup = { inline_keyboard: [wizardNavRow(session.token, canBack)] };

  switch (session.step) {
    case "title": {
      text = `${warn}📝 <b>ثبت تکلیف یا یادآوری — مرحله ۱ از ۴</b>\n\nعنوان یا توضیح تکلیف چیه؟\n<i>می‌توانید طبیعی بنویسید، مثلاً: تمرین صفحات ۲۰ تا ۲۵</i>`;
      break;
    }

    case "course": {
      const courses = await CourseAndProfessorRepo.listCourses(db, auth.workspace.id, {
        activeOnly: true,
        sectionId: auth.isAdmin ? null : auth.member.section_id,
        isWorkspaceId: true,
      });
      text = `${warn}📚 <b>مرحله ۲ از ۴</b>\n\nاین تکلیف مربوط به کدوم درسه؟`;
      const rows: InlineKeyboardButton[][] = [];
      for (let i = 0; i < courses.length; i += 2) {
        rows.push(
          courses.slice(i, i + 2).map((c) => ({
            text: c.title,
            callback_data: `wiz:ts_course:${session.token}:${c.id}`,
          })),
        );
      }
      rows.push([{ text: "⏭ عمومی / بدون درس", callback_data: `wiz:ts_course:${session.token}:0` }]);
      rows.push(wizardNavRow(session.token, canBack));
      keyboard = { inline_keyboard: rows };
      break;
    }

    case "section": {
      text = `${warn}👥 <b>مرحله ۳ از ۴</b>\n\nاین تکلیف برای کدوم گروه ثبت بشه؟`;
      const rows: InlineKeyboardButton[][] = [];
      const allowShared = auth.isAdmin || auth.isGroupVerified || auth.workspace.allow_private_registration === 1;
      if (allowShared) {
        for (let i = 0; i < auth.sections.length; i += 2) {
          rows.push(
            auth.sections.slice(i, i + 2).map((s) => ({
              text: `👥 ${s.title}`,
              callback_data: `wiz:ts_sec:${session.token}:${s.id}`,
            })),
          );
        }
        rows.push([{ text: "🌐 همه گروه‌ها (مشترک)", callback_data: `wiz:ts_sec:${session.token}:all` }]);
      }
      rows.push([{ text: "🔒 فقط یادآور شخصی من", callback_data: `wiz:ts_sec:${session.token}:personal` }]);
      rows.push(wizardNavRow(session.token, canBack));
      keyboard = { inline_keyboard: rows };
      break;
    }

    case "due": {
      text = [
        `${warn}📅 <b>مرحله ۴ از ۴ — زمان مهلت تحویل</b>`,
        `📝 موضوع: <b>${escapeHtml(d.title ?? "")}</b>`,
        d.courseNameCache ? `📚 درس: ${escapeHtml(d.courseNameCache)}` : "",
        "",
        d.ambiguityNote ? `⚠️ ${escapeHtml(d.ambiguityNote)}` : "لطفاً مهلت تحویل را بنویسید (مثلاً: «پنج‌شنبه ۱۰ دی ساعت ۱۸» یا «۱۴۰۵/۱۰/۱۰») یا از دکمه‌ها انتخاب کنید:",
      ]
        .filter(Boolean)
        .join("\n");
      keyboard = {
        inline_keyboard: [
          [
            { text: "فردا (۲۳:۵۹)", callback_data: `wiz:ts_due:${session.token}:tomorrow` },
            { text: "پس‌فردا (۲۳:۵۹)", callback_data: `wiz:ts_due:${session.token}:after_tomorrow` },
          ],
          [
            { text: "شنبه آینده (۲۳:۵۹)", callback_data: `wiz:ts_due:${session.token}:next_sat` },
            { text: "⏭ بدون ددلاین", callback_data: `wiz:ts_due:${session.token}:none` },
          ],
          wizardNavRow(session.token, canBack),
        ],
      };
      break;
    }

    case "confirm":
    default: {
      const dueStr = d.dueAtUtc ? formatJalaliDate(d.dueAtUtc, d.timezone, true) : "بدون مهلت مشخص";
      const hoursStr = d.offsetsMinutes.map((m) => toPersianDigits(Math.round(m / 60))).join(" و ");
      const secText = d.sectionLabel ?? formatSectionLabel(auth.sections, d.sectionScope, d.sectionId);
      const lines = [
        `${warn}📋 <b>پیش‌نمایش ثبت تکلیف / یادآوری</b>`,
        "",
        `📚 <b>درس:</b> ${escapeHtml(d.courseNameCache ?? "عمومی / نامشخص")}`,
        `👥 <b>گروه هدف:</b> ${escapeHtml(secText)}`,
        d.professorNameCache ? `👨‍🏫 <b>استاد:</b> ${escapeHtml(d.professorNameCache)}` : "",
        `📝 <b>عنوان:</b> ${escapeHtml(d.title ?? "")}`,
        `📅 <b>مهلت تحویل:</b> ${escapeHtml(dueStr)}${!d.hasExplicitTime && d.dueAtUtc ? " (پایان روز)" : ""}`,
        d.dueAtUtc ? `⏰ <b>یادآوری خودکار:</b> ${hoursStr} ساعت قبل` : "",
      ];
      if (d.ambiguityNote) {
        lines.push("", `⚠️ <i>${escapeHtml(d.ambiguityNote)}</i>`);
      }
      text = lines.filter(Boolean).join("\n");
      // Keep draft:confirm:<token> as primary confirm callback for compatibility and clarity
      keyboard = {
        inline_keyboard: [
          [
            { text: "✅ تایید و ثبت", callback_data: `draft:confirm:${session.token}` },
            { text: "❌ انصراف", callback_data: `draft:cancel:${session.token}` },
          ],
          [
            { text: "⏰ ۷۲ و ۲۴ ساعت قبل", callback_data: `draft:off:${session.token}:4320,1440` },
            { text: "⏰ + ۲ ساعت قبل", callback_data: `draft:off:${session.token}:4320,1440,120` },
          ],
          [
            { text: "👥 تغییر گروه هدف", callback_data: `wiz:ts_goto:${session.token}:section` },
            { text: "📅 تغییر تاریخ", callback_data: `wiz:ts_goto:${session.token}:due` },
          ],
          ...(canBack ? [[{ text: "🔙 بازگشت", callback_data: `wiz:back:${session.token}` }]] : []),
        ],
      };
      break;
    }
  }

  const msgId = await sendOrEditPrompt({
    tg,
    chatId,
    replyToMessageId,
    editMessageId,
    text,
    replyMarkup: keyboard,
  });
  await saveWizardSession(db, chatId, auth.user.telegram_user_id, session, msgId);
}

export async function persistAndConfirmTask(params: {
  db: D1Database;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  editMessageId?: number;
  replyToMessageId?: number;
  session: WizardSession<AddTaskWizardData>;
}): Promise<boolean> {
  const { db, tg, auth, chatId, editMessageId, replyToMessageId, session } = params;
  const d = session.data;

  try {
    const isPrivateOnlyUser = !auth.isAdmin && !auth.isGroupVerified && auth.workspace.allow_private_registration === 0;
    const effectiveScope: VisibilityScope = isPrivateOnlyUser
      ? "personal"
      : d.sectionScope === "personal"
        ? "personal"
        : d.sectionId
          ? "section"
          : "shared";
    const effectiveSectionId = effectiveScope === "shared" ? null : (d.sectionId ?? null);

    const assignment = await AssignmentRepo.create(db, {
      workspaceId: auth.workspace.id,
      chatId: auth.activeGroup?.telegram_chat_id ?? auth.workspace.primary_telegram_chat_id ?? chatId,
      sectionId: effectiveSectionId,
      visibilityScope: effectiveScope,
      courseId: d.courseId ?? null,
      professorId: d.professorId ?? null,
      recordType: d.recordType,
      title: d.title || d.sourceText.slice(0, 100) || "تکلیف",
      description: d.description ?? null,
      courseNameCache: d.courseNameCache ?? null,
      professorNameCache: d.professorNameCache ?? null,
      dueAtUtc: d.dueAtUtc ?? null,
      hasExplicitTime: Boolean(d.hasExplicitTime),
      timezone: d.timezone,
      sourceMessageId: d.sourceMessageId || null,
      sourceChatId: d.sourceChatId || null,
      sourceText: d.sourceText || null,
      reminderOffsets: d.offsetsMinutes,
      createdBy: auth.user.telegram_user_id,
    });

    const verifiedAssignment = await AssignmentRepo.getById(db, auth.workspace.id, assignment.id, true);
    if (!verifiedAssignment || verifiedAssignment.title !== assignment.title) {
      throw new Error("Assignment read-back verification failed");
    }

    const remCount = await ReminderRepo.createAssignmentOffsetReminders(db, verifiedAssignment, d.offsetsMinutes);
    await clearWizardSession(db, chatId, auth.user.telegram_user_id);

    const dueDisplay = verifiedAssignment.due_at_utc
      ? formatJalaliDate(verifiedAssignment.due_at_utc, d.timezone, true)
      : "بدون ددلاین";
    const targetDesc =
      effectiveScope === "personal"
        ? "شخصی (فقط برای شما در پی‌وی)"
        : effectiveSectionId
          ? `${verifiedAssignment.section_title ?? "گروه انتخاب‌شده"} (اطلاع‌رسانی در پی‌وی دانشجویان گروه)`
          : "همه گروه‌ها (مشترک)";

    const dmHint =
      effectiveSectionId && !auth.isPrivateChat && (!auth.user.private_chat_id || auth.user.dm_blocked === 1)
        ? "\n\nℹ️ یادآورهای اختصاصی گروه شما در پی‌وی ارسال می‌شوند؛ برای دریافت اعلان حتماً ربات را در خصوصی Start کنید."
        : "";

    const msgText = [
      `✅ <b>تکلیف #${verifiedAssignment.id} با موفقیت ثبت شد!</b>`,
      "",
      `📚 <b>درس:</b> ${escapeHtml(verifiedAssignment.course_title || verifiedAssignment.course_name_cache || "عمومی")}`,
      `👥 <b>گروه:</b> ${escapeHtml(targetDesc)}`,
      `📝 <b>عنوان:</b> ${escapeHtml(verifiedAssignment.title)}`,
      `📅 <b>مهلت:</b> ${escapeHtml(dueDisplay)}`,
      remCount > 0 ? `🔔 <b>یادآور زمان‌بندی‌شده:</b> ${toPersianDigits(remCount)} نوبت` : "",
      dmHint,
    ]
      .filter(Boolean)
      .join("\n");

    await sendOrEditPrompt({
      tg,
      chatId,
      editMessageId,
      replyToMessageId,
      text: msgText,
      replyMarkup: {
        inline_keyboard: [[{ text: "🏠 منوی اصلی", callback_data: "nav:home" }]],
      },
    });
    return true;
  } catch (err) {
    logger.error("Failed to persist assignment in wizard", {
      error: err instanceof Error ? err.message : String(err),
      userId: auth.user.telegram_user_id,
      workspaceId: auth.workspace.id,
    });
    await tg.sendMessage({
      chat_id: chatId,
      text: "❌ ثبت تکلیف انجام نشد.\nمشکلی هنگام ذخیره اطلاعات پیش آمده است. اطلاعات قبلی حذف نشده‌اند. لطفاً دوباره تلاش کنید.",
      reply_to_message_id: replyToMessageId,
    });
    return false;
  }
}

export async function startEditScheduleStep(params: {
  db: D1Database;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  messageId: number;
  schedule: ClassScheduleRecord;
  field: "weekday" | "time_start" | "section";
}): Promise<void> {
  const { db, tg, auth, chatId, messageId, schedule, field } = params;
  const session = createWizardSession<EditScheduleWizardData>(
    "edit_schedule",
    field,
    auth.workspace.id,
    {
      scheduleId: schedule.id,
      courseTitle: schedule.course_title ?? "درس",
      weekday: schedule.weekday,
      startTime: schedule.start_time,
      endTime: schedule.end_time,
      sectionId: schedule.section_id,
      sectionLabel: schedule.section_title ?? "هر دو گروه",
    },
    messageId,
  );
  await saveWizardSession(db, chatId, auth.user.telegram_user_id, session, messageId);
  await renderEditScheduleStep({ db, tg, auth, chatId, session, editMessageId: messageId });
}

async function renderEditScheduleStep(params: {
  db: D1Database;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  session: WizardSession<EditScheduleWizardData>;
  editMessageId?: number | null;
  errorPrefix?: string;
}): Promise<void> {
  const { db, tg, auth, chatId, session, editMessageId, errorPrefix } = params;
  const d = session.data;
  const warn = errorPrefix ? `${escapeHtml(errorPrefix)}\n\n` : "";
  const canBack = session.history.length > 0;

  let text = "";
  let keyboard: InlineKeyboardMarkup = { inline_keyboard: [wizardNavRow(session.token, canBack)] };

  if (session.step === "weekday") {
    text = `${warn}📅 روز جدید کلاس «<b>${escapeHtml(d.courseTitle)}</b>» را انتخاب کنید:`;
    keyboard = {
      inline_keyboard: [
        [
          { text: "شنبه", callback_data: `wiz:es_day:${session.token}:6` },
          { text: "یکشنبه", callback_data: `wiz:es_day:${session.token}:0` },
        ],
        [
          { text: "دوشنبه", callback_data: `wiz:es_day:${session.token}:1` },
          { text: "سه‌شنبه", callback_data: `wiz:es_day:${session.token}:2` },
        ],
        [
          { text: "چهارشنبه", callback_data: `wiz:es_day:${session.token}:3` },
          { text: "پنج‌شنبه", callback_data: `wiz:es_day:${session.token}:4` },
        ],
        [{ text: "جمعه", callback_data: `wiz:es_day:${session.token}:5` }],
        wizardNavRow(session.token, canBack),
      ],
    };
  } else if (session.step === "section") {
    text = `${warn}👥 گروه جدید کلاس «<b>${escapeHtml(d.courseTitle)}</b>» را انتخاب کنید:`;
    const rows: InlineKeyboardButton[][] = [];
    for (let i = 0; i < auth.sections.length; i += 2) {
      rows.push(
        auth.sections.slice(i, i + 2).map((s) => ({
          text: s.title,
          callback_data: `wiz:es_sec:${session.token}:${s.id}`,
        })),
      );
    }
    rows.push([{ text: "هر دو گروه", callback_data: `wiz:es_sec:${session.token}:all` }]);
    rows.push(wizardNavRow(session.token, canBack));
    keyboard = { inline_keyboard: rows };
  } else if (session.step === "time_start") {
    text = `${warn}🕒 ساعت شروع جدید کلاس «<b>${escapeHtml(d.courseTitle)}</b>» را بنویسید یا انتخاب کنید (مثلاً ۱۰:۳۰):`;
    keyboard = {
      inline_keyboard: [
        [
          { text: "۰۸:۰۰", callback_data: `wiz:es_st:${session.token}:08:00` },
          { text: "۱۰:۰۰", callback_data: `wiz:es_st:${session.token}:10:00` },
          { text: "۱۰:۳۰", callback_data: `wiz:es_st:${session.token}:10:30` },
          { text: "۱۳:۳۰", callback_data: `wiz:es_st:${session.token}:13:30` },
        ],
        wizardNavRow(session.token, canBack),
      ],
    };
  } else if (session.step === "time_end") {
    const startMin = parseClockMinutes(d.newStartTime ?? d.startTime);
    const quick = [60, 90, 120]
      .map((a) => startMin + a)
      .filter((m) => m <= 23 * 60 + 59)
      .map((m) => {
        const hhmm = formatClockFromMinutes(m);
        return { text: toPersianDigits(hhmm), callback_data: `wiz:es_et:${session.token}:${hhmm}` };
      });
    text = `${warn}🕓 ساعت پایان جدید را بنویسید یا انتخاب کنید (شروع جدید: ${toPersianDigits(d.newStartTime ?? d.startTime)}):`;
    keyboard = {
      inline_keyboard: [...(quick.length ? [quick] : []), wizardNavRow(session.token, canBack)],
    };
  }

  const msgId = await sendOrEditPrompt({ tg, chatId, editMessageId, text, replyMarkup: keyboard });
  await saveWizardSession(db, chatId, auth.user.telegram_user_id, session, msgId);
}

export async function handleWizardTextInput(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  message: TelegramMessage;
  text: string;
}): Promise<boolean> {
  const { env, tg, auth, message, text } = params;
  const session = await loadAnyWizardSession(env.DB, message.chat.id, auth.user.telegram_user_id);
  if (!session) return false;

  if (isCancelTriggerWord(text)) {
    await clearWizardSession(env.DB, message.chat.id, auth.user.telegram_user_id);
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: "✅ عملیات جاری بدون تغییر در اطلاعات ذخیره‌شده لغو شد.",
      reply_to_message_id: message.message_id,
      reply_markup: { inline_keyboard: [[{ text: "🏠 منوی اصلی", callback_data: "nav:home" }]] },
    });
    return true;
  }

  if (isBackTriggerWord(text)) {
    return handleWizardBack({ env, tg, auth, chatId: message.chat.id, replyToMessageId: message.message_id, session });
  }

  if (session.workflow === "manage_sections") {
    if (!auth.isAdmin) {
      await clearWizardSession(env.DB, message.chat.id, auth.user.telegram_user_id);
      return true;
    }
    const clean = normalizePersianText(text);
    if (clean.length < 2 || clean.length > 30) {
      await tg.sendMessage({
        chat_id: message.chat.id,
        text: "❌ نام گروه باید بین ۲ تا ۳۰ کاراکتر باشد (مثلاً: گروه ۳).",
        reply_to_message_id: message.message_id,
      });
      return true;
    }
    const sec = await WorkspaceRepo.createSection(env.DB, auth.workspace.id, clean);
    await clearWizardSession(env.DB, message.chat.id, auth.user.telegram_user_id);
    await tg.sendMessage({
      chat_id: message.chat.id,
      text: `✅ گروه کلاسی «<b>${escapeHtml(sec.title)}</b>» با موفقیت اضافه شد.`,
      parse_mode: "HTML",
      reply_to_message_id: message.message_id,
      reply_markup: adminMainKeyboard(auth.isPrivateChat),
    });
    return true;
  }

  if (session.workflow === "edit_schedule") {
    const es = session;
    if (es.step === "time_start") {
      const parsed = parseFlexibleTime(text);
      if (!parsed.ok) {
        await renderEditScheduleStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: es, errorPrefix: parsed.reasonFa });
        return true;
      }
      pushWizardStep(es, "time_end", { newStartTime: parsed.hhmm });
      await renderEditScheduleStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: es });
      return true;
    }
    if (es.step === "time_end") {
      const parsed = parseFlexibleTime(text);
      if (!parsed.ok) {
        await renderEditScheduleStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: es, errorPrefix: parsed.reasonFa });
        return true;
      }
      const startMin = parseClockMinutes(es.data.newStartTime ?? es.data.startTime);
      if (parsed.minutesOfDay <= startMin) {
        await renderEditScheduleStep({
          db: env.DB,
          tg,
          auth,
          chatId: message.chat.id,
          session: es,
          errorPrefix: "❌ ساعت پایان باید بعد از ساعت شروع باشد.",
        });
        return true;
      }
      await applyScheduleUpdateAndVerify({
        db: env.DB,
        tg,
        auth,
        chatId: message.chat.id,
        replyToMessageId: message.message_id,
        scheduleId: es.data.scheduleId,
        patch: { startTime: es.data.newStartTime ?? es.data.startTime, endTime: parsed.hhmm },
      });
      return true;
    }
    return true;
  }

  if (session.workflow === "add_course") {
    const cs = session;
    if (!auth.isAdmin) {
      await clearWizardSession(env.DB, message.chat.id, auth.user.telegram_user_id);
      return true;
    }

    if (cs.step === "title") {
      const cleanTitle = normalizePersianText(text);
      if (cleanTitle.length < 2) {
        await renderAddCourseStep({
          db: env.DB,
          tg,
          auth,
          chatId: message.chat.id,
          session: cs,
          replyToMessageId: message.message_id,
          errorPrefix: "❌ لطفاً نام معتبر درس را وارد کنید (حداقل ۲ حرف).",
        });
        return true;
      }
      const returnConfirm = cs.data.editingField === "title";
      cs.data.title = cleanTitle;
      cs.data.editingField = null;
      pushWizardStep(cs, returnConfirm ? "confirm" : "section");
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: cs, replyToMessageId: message.message_id });
      return true;
    }

    if (cs.step === "section") {
      const secRef = detectSectionReference(text, auth.sections);
      if (!secRef.scope) {
        await renderAddCourseStep({
          db: env.DB,
          tg,
          auth,
          chatId: message.chat.id,
          session: cs,
          replyToMessageId: message.message_id,
          errorPrefix: "❌ لطفاً یکی از گروه‌ها یا «هر دو گروه» را انتخاب کنید.",
        });
        return true;
      }
      const returnConfirm = cs.data.editingField === "section";
      cs.data.sectionScope = secRef.scope;
      cs.data.sectionId = secRef.section?.id ?? null;
      cs.data.sectionLabel = formatSectionLabel(auth.sections, secRef.scope, secRef.section?.id ?? null);
      cs.data.editingField = null;
      pushWizardStep(cs, returnConfirm ? "confirm" : "weekday");
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: cs, replyToMessageId: message.message_id });
      return true;
    }

    if (cs.step === "weekday") {
      const norm = normalizePersianText(text);
      if (/بدون|رد|ندار/.test(norm)) {
        cs.data.skipSchedule = true;
        cs.data.editingField = null;
        pushWizardStep(cs, "confirm");
        await renderAddCourseStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: cs, replyToMessageId: message.message_id });
        return true;
      }
      const wd = parseWeekdayName(norm);
      if (wd === null) {
        await renderAddCourseStep({
          db: env.DB,
          tg,
          auth,
          chatId: message.chat.id,
          session: cs,
          replyToMessageId: message.message_id,
          errorPrefix: "❌ روز هفته معتبر نبود (مثلاً بنویسید: شنبه، سه‌شنبه یا از دکمه‌ها بزنید).",
        });
        return true;
      }
      const returnConfirm = cs.data.editingField === "weekday" && Boolean(cs.data.startTime && cs.data.endTime);
      cs.data.weekday = wd;
      cs.data.skipSchedule = false;
      cs.data.editingField = null;
      pushWizardStep(cs, returnConfirm ? "confirm" : "start_time");
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: cs, replyToMessageId: message.message_id });
      return true;
    }

    if (cs.step === "start_time") {
      const parsed = parseFlexibleTime(text);
      if (!parsed.ok) {
        await renderAddCourseStep({
          db: env.DB,
          tg,
          auth,
          chatId: message.chat.id,
          session: cs,
          replyToMessageId: message.message_id,
          errorPrefix: parsed.reasonFa,
        });
        return true;
      }
      const canReturnConfirm =
        cs.data.editingField === "start_time" &&
        Boolean(cs.data.endTime) &&
        parseClockMinutes(cs.data.endTime!) > parsed.minutesOfDay;
      cs.data.startTime = parsed.hhmm;
      cs.data.editingField = null;
      pushWizardStep(cs, canReturnConfirm ? "confirm" : "end_time");
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: cs, replyToMessageId: message.message_id });
      return true;
    }

    if (cs.step === "end_time") {
      const parsed = parseFlexibleTime(text);
      if (!parsed.ok) {
        await renderAddCourseStep({
          db: env.DB,
          tg,
          auth,
          chatId: message.chat.id,
          session: cs,
          replyToMessageId: message.message_id,
          errorPrefix: parsed.reasonFa,
        });
        return true;
      }
      const startMin = parseClockMinutes(cs.data.startTime ?? "08:00");
      if (parsed.minutesOfDay <= startMin) {
        await renderAddCourseStep({
          db: env.DB,
          tg,
          auth,
          chatId: message.chat.id,
          session: cs,
          replyToMessageId: message.message_id,
          errorPrefix: `❌ ساعت پایان (${toPersianDigits(parsed.hhmm)}) باید بعد از ساعت شروع (${toPersianDigits(cs.data.startTime ?? "")}) باشد.`,
        });
        return true;
      }
      cs.data.endTime = parsed.hhmm;
      cs.data.editingField = null;
      pushWizardStep(cs, "confirm");
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: cs, replyToMessageId: message.message_id });
      return true;
    }

    if (cs.step === "professor") {
      const prof = normalizePersianText(text);
      cs.data.professorName = /بدون|ندار|رد/.test(prof) ? null : prof;
      cs.data.editingField = null;
      pushWizardStep(cs, "confirm");
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: cs, replyToMessageId: message.message_id });
      return true;
    }

    if (cs.step === "confirm") {
      const norm = normalizePersianText(text);
      if (norm === "تایید" || norm === "ثبت" || norm === "بله" || norm === "اوکی") {
        await executeAddCourseConfirm({ db: env.DB, tg, auth, chatId: message.chat.id, replyToMessageId: message.message_id, session: cs });
        return true;
      }
      await renderAddCourseStep({
        db: env.DB,
        tg,
        auth,
        chatId: message.chat.id,
        session: cs,
        replyToMessageId: message.message_id,
        errorPrefix: "ℹ️ برای ثبت نهایی روی «✅ تأیید و ثبت» بزنید یا گزینه ویرایش/انصراف را انتخاب کنید.",
      });
      return true;
    }
  }

  if (session.workflow === "add_task") {
    const ts = session;
    const norm = normalizePersianText(text);

    if (ts.step === "title") {
      if (norm.length < 2) {
        await renderAddTaskStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: ts, replyToMessageId: message.message_id, errorPrefix: "❌ لطفاً عنوان معتبری بنویسید." });
        return true;
      }
      ts.data.title = norm.slice(0, 120);
      ts.data.description = text;
      const courses = await CourseAndProfessorRepo.listCourses(env.DB, auth.workspace.id, { activeOnly: true, sectionId: auth.isAdmin ? null : auth.member.section_id, isWorkspaceId: true });
      pushWizardStep(ts, courses.length > 0 ? "course" : "section");
      await renderAddTaskStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: ts, replyToMessageId: message.message_id });
      return true;
    }

    if (ts.step === "section") {
      const secRef = detectSectionReference(norm, auth.sections);
      if (/شخصی|خودم/.test(norm)) {
        ts.data.sectionScope = "personal";
        ts.data.sectionId = auth.member.section_id ?? null;
      } else if (secRef.scope) {
        ts.data.sectionScope = secRef.scope;
        ts.data.sectionId = secRef.section?.id ?? null;
      } else {
        await renderAddTaskStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: ts, replyToMessageId: message.message_id, errorPrefix: "❌ لطفاً گروه هدف را از دکمه‌ها انتخاب کنید." });
        return true;
      }
      ts.data.sectionLabel = formatSectionLabel(auth.sections, ts.data.sectionScope, ts.data.sectionId);
      pushWizardStep(ts, ts.data.dueAtUtc ? "confirm" : "due");
      await renderAddTaskStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: ts, replyToMessageId: message.message_id });
      return true;
    }

    if (ts.step === "due" || ts.step === "confirm") {
      if (ts.step === "confirm" && (norm === "تایید" || norm === "بله" || norm === "اوکی" || norm === "ثبت")) {
        await persistAndConfirmTask({ db: env.DB, tg, auth, chatId: message.chat.id, replyToMessageId: message.message_id, session: ts });
        return true;
      }
      let parsedDate = parsePersianDateTime(text, ts.data.timezone);
      if (parsedDate.needsNextClassSession && ts.data.courseId) {
        const nextUtc = await findNextClassSessionUtc(env.DB, auth.workspace.id, ts.data.courseId, ts.data.timezone, ts.data.sectionId);
        if (nextUtc) {
          parsedDate = { found: true, dueAtUtc: nextUtc, hasExplicitTime: true, ambiguous: true, reasonFa: "بر اساس جلسه بعدی این درس در برنامه کلاسی محاسبه شد." };
        }
      }
      if (!parsedDate.found || !parsedDate.dueAtUtc) {
        await renderAddTaskStep({
          db: env.DB,
          tg,
          auth,
          chatId: message.chat.id,
          session: ts,
          replyToMessageId: message.message_id,
          errorPrefix: "⚠️ تاریخ معتبری تشخیص داده نشد. مثال: «پنج‌شنبه ۱۰ دی ساعت ۱۸» یا «۱۴۰۵/۱۰/۱۰».",
        });
        return true;
      }
      ts.data.dueAtUtc = parsedDate.dueAtUtc;
      ts.data.hasExplicitTime = parsedDate.hasExplicitTime;
      ts.data.ambiguityNote = parsedDate.reasonFa;
      pushWizardStep(ts, "confirm");
      await renderAddTaskStep({ db: env.DB, tg, auth, chatId: message.chat.id, session: ts, replyToMessageId: message.message_id });
      return true;
    }
  }

  return false;
}

async function handleWizardBack(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  replyToMessageId?: number;
  editMessageId?: number | null;
  session: AnyWizardSession;
}): Promise<boolean> {
  const { env, tg, auth, chatId, replyToMessageId, editMessageId, session } = params;
  if (session.workflow === "add_course") {
    const prev = popWizardStep(session);
    if (!prev) {
      await clearWizardSession(env.DB, chatId, auth.user.telegram_user_id);
      await sendOrEditPrompt({
        tg,
        chatId,
        replyToMessageId,
        editMessageId,
        text: "🏠 بازگشت به منو:",
        replyMarkup: adminMainKeyboard(auth.isPrivateChat),
      });
      return true;
    }
    await saveWizardSession(env.DB, chatId, auth.user.telegram_user_id, session, editMessageId);
    await renderAddCourseStep({ db: env.DB, tg, auth, chatId, session, replyToMessageId, editMessageId });
    return true;
  }

  if (session.workflow === "add_task") {
    const prev = popWizardStep(session);
    if (!prev) {
      await clearWizardSession(env.DB, chatId, auth.user.telegram_user_id);
      const botUsername = await BotConfigRepo.get(env.DB, "bot_username");
      await sendOrEditPrompt({
        tg,
        chatId,
        replyToMessageId,
        editMessageId,
        text: "🏠 بازگشت به منو:",
        replyMarkup: startMenuKeyboard(auth, botUsername),
      });
      return true;
    }
    await saveWizardSession(env.DB, chatId, auth.user.telegram_user_id, session, editMessageId);
    await renderAddTaskStep({ db: env.DB, tg, auth, chatId, session, replyToMessageId, editMessageId });
    return true;
  }

  if (session.workflow === "edit_schedule") {
    const prev = popWizardStep(session);
    if (!prev) {
      await clearWizardSession(env.DB, chatId, auth.user.telegram_user_id);
      await sendOrEditPrompt({
        tg,
        chatId,
        replyToMessageId,
        editMessageId,
        text: "🏠 بازگشت به منو:",
        replyMarkup: adminMainKeyboard(auth.isPrivateChat),
      });
      return true;
    }
    await saveWizardSession(env.DB, chatId, auth.user.telegram_user_id, session, editMessageId);
    await renderEditScheduleStep({ db: env.DB, tg, auth, chatId, session, editMessageId });
    return true;
  }

  await clearWizardSession(env.DB, chatId, auth.user.telegram_user_id);
  await sendOrEditPrompt({
    tg,
    chatId,
    replyToMessageId,
    editMessageId,
    text: "🏠 بازگشت به منو:",
    replyMarkup: adminMainKeyboard(auth.isPrivateChat),
  });
  return true;
}

async function executeAddCourseConfirm(params: {
  db: D1Database;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  replyToMessageId?: number;
  editMessageId?: number;
  session: WizardSession<AddCourseWizardData>;
}): Promise<void> {
  const { db, tg, auth, chatId, replyToMessageId, editMessageId, session } = params;
  const d = session.data;
  const ws = auth.workspace;

  try {
    if (!d.title) throw new Error("Missing course title");

    let professorId: number | null = null;
    if (d.professorName) {
      const prof = await CourseAndProfessorRepo.upsertProfessor(db, ws.id, d.professorName, [], null, true);
      professorId = prof.id;
    }

    const targetSectionId = d.sectionScope === "section" ? (d.sectionId ?? null) : null;
    const course = await CourseAndProfessorRepo.createOrUpdateCourse(db, {
      workspaceId: ws.id,
      chatId: ws.primary_telegram_chat_id ?? null,
      sectionId: targetSectionId,
      title: d.title,
      professorId,
      createdBy: auth.user.telegram_user_id,
    });

    const verifiedCourse = await CourseAndProfessorRepo.getCourseById(db, ws.id, course.id, true);
    if (!verifiedCourse || verifiedCourse.title !== course.title) {
      throw new Error("Course read-back verification failed");
    }

    let verifiedSched: ClassScheduleRecord | null = null;
    if (!d.skipSchedule && d.weekday !== undefined && d.startTime && d.endTime) {
      const sched = await ScheduleRepo.create(db, {
        workspaceId: ws.id,
        chatId: ws.primary_telegram_chat_id ?? null,
        courseId: verifiedCourse.id,
        sectionId: targetSectionId,
        professorId: verifiedCourse.professor_id,
        weekday: d.weekday,
        startTime: d.startTime,
        endTime: d.endTime,
        location: null,
        timezone: ws.timezone,
        createdBy: auth.user.telegram_user_id,
      });
      const readBack = await ScheduleRepo.getById(db, ws.id, sched.id, true);
      if (
        !readBack ||
        readBack.course_id !== verifiedCourse.id ||
        readBack.weekday !== d.weekday ||
        readBack.start_time !== d.startTime ||
        readBack.end_time !== d.endTime ||
        readBack.section_id !== targetSectionId
      ) {
        throw new Error("Schedule read-back verification failed");
      }
      verifiedSched = readBack;
    }

    await clearWizardSession(db, chatId, auth.user.telegram_user_id);

    const secDisplay = d.sectionLabel ?? formatSectionLabel(auth.sections, d.sectionScope, targetSectionId);
    const lines = [
      "✅ <b>درس با موفقیت ثبت شد.</b>",
      "",
      `درس: <b>${escapeHtml(verifiedCourse.title)}</b>`,
      `گروه: <b>${escapeHtml(secDisplay)}</b>`,
      verifiedSched ? `روز: <b>${PERSIAN_WEEKDAYS[verifiedSched.weekday]}</b>` : "",
      verifiedSched ? `ساعت: <b>${toPersianDigits(verifiedSched.start_time)} تا ${toPersianDigits(verifiedSched.end_time)}</b>` : "",
      verifiedCourse.professor_name ? `استاد: ${escapeHtml(verifiedCourse.professor_name)}` : "",
    ].filter(Boolean);

    await sendOrEditPrompt({
      tg,
      chatId,
      editMessageId,
      replyToMessageId,
      text: lines.join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [{ text: `➕ افزودن جلسه دیگر برای «${verifiedCourse.title}»`, callback_data: `adm:add_more_sched:${verifiedCourse.id}` }],
          [
            { text: "🛠 پنل مدیریت", callback_data: "adm:menu" },
            { text: "🏠 منوی اصلی", callback_data: "nav:home" },
          ],
        ],
      },
    });
  } catch (err) {
    logger.error("Failed to save course/schedule", {
      error: err instanceof Error ? err.message : String(err),
      workspaceId: ws.id,
      userId: auth.user.telegram_user_id,
    });
    await tg.sendMessage({
      chat_id: chatId,
      text: "❌ ثبت درس انجام نشد.\nمشکلی هنگام ذخیره اطلاعات پیش آمده است. اطلاعات قبلی حذف نشده‌اند. لطفاً دوباره تلاش کنید.",
      reply_to_message_id: replyToMessageId,
    });
  }
}

async function applyScheduleUpdateAndVerify(params: {
  db: D1Database;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  editMessageId?: number;
  replyToMessageId?: number;
  scheduleId: number;
  patch: { weekday?: number; startTime?: string; endTime?: string; sectionId?: number | null };
}): Promise<void> {
  const { db, tg, auth, chatId, editMessageId, replyToMessageId, scheduleId, patch } = params;
  try {
    const ok = await ScheduleRepo.update(db, auth.workspace.id, scheduleId, { ...patch, isWorkspaceId: true });
    if (!ok) throw new Error("Update affected 0 rows");
    const verified = await ScheduleRepo.getById(db, auth.workspace.id, scheduleId, true);
    if (!verified) throw new Error("Schedule read-back missing after update");
    await clearWizardSession(db, chatId, auth.user.telegram_user_id);

    await sendOrEditPrompt({
      tg,
      chatId,
      editMessageId,
      replyToMessageId,
      text: [
        "✅ <b>برنامه کلاسی با موفقیت ویرایش شد.</b>",
        "",
        `📘 درس: <b>${escapeHtml(verified.course_title ?? "")}</b>`,
        `👥 گروه: <b>${escapeHtml(verified.section_title ?? "هر دو گروه")}</b>`,
        `📅 روز: <b>${PERSIAN_WEEKDAYS[verified.weekday]}</b>`,
        `🕒 ساعت: <b>${toPersianDigits(verified.start_time)} تا ${toPersianDigits(verified.end_time)}</b>`,
      ].join("\n"),
      replyMarkup: adminMainKeyboard(auth.isPrivateChat),
    });
  } catch (err) {
    logger.error("Schedule edit persistence failed", {
      error: err instanceof Error ? err.message : String(err),
      scheduleId,
    });
    await tg.sendMessage({
      chat_id: chatId,
      text: "❌ ویرایش برنامه انجام نشد.\nمشکلی هنگام ذخیره اطلاعات پیش آمده است. اطلاعات قبلی حذف نشده‌اند.",
      reply_to_message_id: replyToMessageId,
    });
  }
}

export async function handleWizardCallback(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  messageId: number;
  data: string;
}): Promise<string | undefined> {
  const { env, tg, auth, chatId, messageId, data } = params;
  const parts = data.split(":");
  const action = parts[1];
  const token = parts[2];
  const arg = parts.slice(3).join(":");

  const session = await loadAnyWizardSession(env.DB, chatId, auth.user.telegram_user_id);
  if (!session || session.token !== token) {
    return "⏳ این مرحله منقضی شده یا متعلق به شما نیست.";
  }

  if (action === "cancel") {
    await clearWizardSession(env.DB, chatId, auth.user.telegram_user_id);
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: "✅ عملیات جاری لغو شد.",
      reply_markup: { inline_keyboard: [[{ text: "🏠 منوی اصلی", callback_data: "nav:home" }]] },
    });
    return "لغو شد";
  }

  if (action === "back") {
    await handleWizardBack({ env, tg, auth, chatId, editMessageId: messageId, session });
    return;
  }

  // Course registration wizard callbacks
  if (session.workflow === "add_course") {
    const cs = session;
    if (action === "cs_sec") {
      if (arg === "all") {
        cs.data.sectionScope = "shared";
        cs.data.sectionId = null;
        cs.data.sectionLabel = formatSectionLabel(auth.sections, "shared", null);
      } else {
        const secId = Number.parseInt(arg, 10);
        const sec = auth.sections.find((s) => s.id === secId) ?? null;
        cs.data.sectionScope = "section";
        cs.data.sectionId = sec?.id ?? null;
        cs.data.sectionLabel = sec?.title ?? "گروه انتخاب‌شده";
      }
      const goConfirm = cs.data.editingField === "section" && (cs.data.skipSchedule || (cs.data.weekday !== undefined && cs.data.startTime && cs.data.endTime));
      cs.data.editingField = null;
      pushWizardStep(cs, goConfirm ? "confirm" : "weekday");
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId, session: cs, editMessageId: messageId });
      return;
    }
    if (action === "cs_day") {
      if (arg === "skip") {
        cs.data.skipSchedule = true;
        cs.data.editingField = null;
        pushWizardStep(cs, "confirm");
      } else {
        const wd = Number.parseInt(arg, 10);
        cs.data.skipSchedule = false;
        cs.data.weekday = wd;
        const goConfirm = cs.data.editingField === "weekday" && Boolean(cs.data.startTime && cs.data.endTime);
        cs.data.editingField = null;
        pushWizardStep(cs, goConfirm ? "confirm" : "start_time");
      }
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId, session: cs, editMessageId: messageId });
      return;
    }
    if (action === "cs_st") {
      cs.data.startTime = arg;
      const startMin = parseClockMinutes(arg);
      const goConfirm = cs.data.editingField === "start_time" && Boolean(cs.data.endTime) && parseClockMinutes(cs.data.endTime!) > startMin;
      cs.data.editingField = null;
      pushWizardStep(cs, goConfirm ? "confirm" : "end_time");
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId, session: cs, editMessageId: messageId });
      return;
    }
    if (action === "cs_et") {
      cs.data.endTime = arg;
      cs.data.editingField = null;
      pushWizardStep(cs, "confirm");
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId, session: cs, editMessageId: messageId });
      return;
    }
    if (action === "cs_prof_skip") {
      cs.data.professorName = null;
      cs.data.editingField = null;
      pushWizardStep(cs, "confirm");
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId, session: cs, editMessageId: messageId });
      return;
    }
    if (action === "cs_editmenu") {
      pushWizardStep(cs, "edit_menu");
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId, session: cs, editMessageId: messageId });
      return;
    }
    if (action === "cs_edit") {
      cs.data.editingField = arg as AddCourseWizardData["editingField"];
      pushWizardStep(cs, arg);
      await renderAddCourseStep({ db: env.DB, tg, auth, chatId, session: cs, editMessageId: messageId });
      return;
    }
    if (action === "cs_save") {
      await executeAddCourseConfirm({ db: env.DB, tg, auth, chatId, editMessageId: messageId, session: cs });
      return "ثبت شد";
    }
  }

  // Edit schedule callbacks
  if (session.workflow === "edit_schedule") {
    const es = session;
    if (action === "es_day") {
      const wd = Number.parseInt(arg, 10);
      await applyScheduleUpdateAndVerify({ db: env.DB, tg, auth, chatId, editMessageId: messageId, scheduleId: es.data.scheduleId, patch: { weekday: wd } });
      return "ذخیره شد";
    }
    if (action === "es_sec") {
      const sectionId = arg === "all" ? null : Number.parseInt(arg, 10);
      await applyScheduleUpdateAndVerify({ db: env.DB, tg, auth, chatId, editMessageId: messageId, scheduleId: es.data.scheduleId, patch: { sectionId } });
      return "ذخیره شد";
    }
    if (action === "es_st") {
      pushWizardStep(es, "time_end", { newStartTime: arg });
      await renderEditScheduleStep({ db: env.DB, tg, auth, chatId, session: es, editMessageId: messageId });
      return;
    }
    if (action === "es_et") {
      await applyScheduleUpdateAndVerify({
        db: env.DB,
        tg,
        auth,
        chatId,
        editMessageId: messageId,
        scheduleId: es.data.scheduleId,
        patch: { startTime: es.data.newStartTime ?? es.data.startTime, endTime: arg },
      });
      return "ذخیره شد";
    }
  }

  // Add task callbacks
  if (session.workflow === "add_task") {
    const ts = session;
    if (action === "ts_course") {
      const courseId = Number.parseInt(arg, 10);
      if (courseId > 0) {
        const course = await CourseAndProfessorRepo.getCourseById(env.DB, auth.workspace.id, courseId, true);
        ts.data.courseId = course?.id ?? null;
        ts.data.courseNameCache = course?.title ?? null;
        ts.data.professorId = course?.professor_id ?? null;
        ts.data.professorNameCache = course?.professor_name ?? null;
      } else {
        ts.data.courseId = null;
        ts.data.courseNameCache = "عمومی";
      }
      pushWizardStep(ts, "section");
      await renderAddTaskStep({ db: env.DB, tg, auth, chatId, session: ts, editMessageId: messageId });
      return;
    }
    if (action === "ts_sec") {
      if (arg === "personal") {
        ts.data.sectionScope = "personal";
        ts.data.sectionId = auth.member.section_id ?? null;
      } else if (arg === "all") {
        ts.data.sectionScope = "shared";
        ts.data.sectionId = null;
      } else {
        const secId = Number.parseInt(arg, 10);
        ts.data.sectionScope = "section";
        ts.data.sectionId = Number.isFinite(secId) ? secId : null;
      }
      ts.data.sectionLabel = formatSectionLabel(auth.sections, ts.data.sectionScope, ts.data.sectionId);
      pushWizardStep(ts, ts.data.dueAtUtc ? "confirm" : "due");
      await renderAddTaskStep({ db: env.DB, tg, auth, chatId, session: ts, editMessageId: messageId });
      return;
    }
    if (action === "ts_due") {
      if (arg === "none") {
        ts.data.dueAtUtc = null;
        ts.data.hasExplicitTime = false;
        ts.data.ambiguityNote = undefined;
      } else {
        const phrase = arg === "tomorrow" ? "فردا" : arg === "after_tomorrow" ? "پس‌فردا" : "شنبه";
        const parsed = parsePersianDateTime(phrase, ts.data.timezone);
        ts.data.dueAtUtc = parsed.dueAtUtc;
        ts.data.hasExplicitTime = false;
        ts.data.ambiguityNote = undefined;
      }
      pushWizardStep(ts, "confirm");
      await renderAddTaskStep({ db: env.DB, tg, auth, chatId, session: ts, editMessageId: messageId });
      return;
    }
    if (action === "ts_goto") {
      pushWizardStep(ts, arg);
      await renderAddTaskStep({ db: env.DB, tg, auth, chatId, session: ts, editMessageId: messageId });
      return;
    }
  }

  return undefined;
}

export async function renderTaskConfirmationFromDraftCallback(params: {
  env: Env;
  tg: TelegramApiClient;
  auth: AuthContext;
  chatId: number;
  messageId: number;
  action: "confirm" | "cancel" | "off";
  token: string;
  offsetArg?: string;
}): Promise<string | undefined> {
  const { env, tg, auth, chatId, messageId, action, token, offsetArg } = params;
  const session = await loadWizardSession<AddTaskWizardData>(env.DB, chatId, auth.user.telegram_user_id);
  if (!session || session.workflow !== "add_task" || session.token !== token) {
    return "⏳ این پیش‌نویس منقضی شده یا متعلق به شما نیست.";
  }

  if (action === "cancel") {
    await clearWizardSession(env.DB, chatId, auth.user.telegram_user_id);
    await tg.editMessageText({ chat_id: chatId, message_id: messageId, text: "❌ ثبت تکلیف لغو شد." });
    return "لغو شد";
  }

  if (action === "off" && offsetArg) {
    session.data.offsetsMinutes = offsetArg
      .split(",")
      .map((x) => Number.parseInt(x, 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    await saveWizardSession(env.DB, chatId, auth.user.telegram_user_id, session, messageId);
    await renderAddTaskStep({ db: env.DB, tg, auth, chatId, session, editMessageId: messageId });
    return "یادآورها به‌روزرسانی شد";
  }

  if (action === "confirm") {
    await persistAndConfirmTask({ db: env.DB, tg, auth, chatId, editMessageId: messageId, session });
    return "ثبت شد";
  }
  return undefined;
}
