import {
  AssignmentRepo,
  ConversationStateRepo,
  ProcessedUpdatesRepo,
  ReminderRepo,
  ScheduleRepo,
} from "../db/repositories";
import {
  addDaysGregorian,
  formatJalaliDate,
  formatRemainingPersian,
  getZonedDateKey,
  getZonedParts,
  zonedDateTimeToUtc,
} from "../lib/jalali";
import { logger } from "../lib/logger";
import { escapeHtml, toPersianDigits } from "../lib/sanitize";
import { TelegramApiClient } from "../telegram/api";
import type { AssignmentRecord, ReminderRecord } from "../types";

export function formatAssignmentReminderHtml(
  assignment: AssignmentRecord,
  now = new Date(),
): string {
  const tz = assignment.timezone || "Asia/Tehran";
  const courseDisplay = assignment.course_title || assignment.course_name_cache || "عمومی";
  const profDisplay = assignment.professor_name || assignment.professor_name_cache || "ثبت‌نشده";
  const dueDisplay = assignment.due_at_utc
    ? formatJalaliDate(assignment.due_at_utc, tz, true)
    : "نامشخص";
  const remaining = assignment.due_at_utc ? formatRemainingPersian(assignment.due_at_utc, now) : "";

  const labelByType: Record<AssignmentRecord["record_type"], string> = {
    assignment: "یادآوری تکلیف",
    exam: "یادآوری آزمون/کوییز",
    project: "یادآوری پروژه",
    announcement: "یادآوری اطلاعیه",
  };

  const lines = [
    `🔔 <b>${labelByType[assignment.record_type] ?? "یادآوری تکلیف"}</b>`,
    "",
    `📚 <b>درس:</b> ${escapeHtml(courseDisplay)}`,
    `👨‍🏫 <b>استاد:</b> ${escapeHtml(profDisplay)}`,
    `📝 <b>موضوع:</b> ${escapeHtml(assignment.title)}`,
  ];
  if (assignment.description && assignment.description !== assignment.title) {
    lines.push(`📌 <b>توضیحات:</b> ${escapeHtml(assignment.description)}`);
  }
  lines.push(`📅 <b>مهلت تحویل:</b> ${escapeHtml(dueDisplay)}`);
  if (remaining) {
    lines.push("", `⏳ ${escapeHtml(remaining)}`);
  }
  return lines.join("\n");
}

function getIsoWeekParity(date: Date): "even_weeks" | "odd_weeks" {
  const temp = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = temp.getUTCDay() || 7;
  temp.setUTCDate(temp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(temp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((temp.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return weekNo % 2 === 0 ? "even_weeks" : "odd_weeks";
}

export async function generateUpcomingClassReminders(db: D1Database, now = new Date()): Promise<number> {
  const schedules = await ScheduleRepo.listAllActiveForAdvanceReminders(db);
  let createdCount = 0;

  for (const s of schedules) {
    const tz = s.timezone || s.group_timezone || "Asia/Tehran";
    const [hhStr, mmStr] = s.start_time.split(":");
    const hour = Number.parseInt(hhStr ?? "0", 10);
    const minute = Number.parseInt(mmStr ?? "0", 10);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) continue;

    // Check today and tomorrow in group's local timezone so midnight boundaries work smoothly
    for (const dayOffset of [0, 1]) {
      const zonedNow = getZonedParts(now, tz);
      const targetG = addDaysGregorian(zonedNow.year, zonedNow.month, zonedNow.day, dayOffset);
      const classStartUtc = zonedDateTimeToUtc(
        {
          year: targetG.gy,
          month: targetG.gm,
          day: targetG.gd,
          hour,
          minute,
          second: 0,
        },
        tz,
      );
      const targetParts = getZonedParts(classStartUtc, tz);
      if (targetParts.weekday !== s.weekday) continue;

      if (s.recurrence !== "weekly") {
        const parity = getIsoWeekParity(classStartUtc);
        if (parity !== s.recurrence) continue;
      }

      const advanceMs = s.class_reminder_minutes * 60_000;
      const triggerUtc = new Date(classStartUtc.getTime() - advanceMs);
      const diffFromNowMs = triggerUtc.getTime() - now.getTime();

      // Queue class advance reminder if its trigger window is within [-2m, +5m] and class hasn't started yet
      if (diffFromNowMs >= -120_000 && diffFromNowMs <= 300_000 && classStartUtc.getTime() > now.getTime()) {
        const dateKey = getZonedDateKey(classStartUtc, tz);
        const occurrenceKey = `class:${s.id}:${dateKey}`;
        const lines = [
          "🎓 <b>یادآوری شروع کلاس</b>",
          "",
          `📚 <b>درس:</b> ${escapeHtml(s.course_title ?? "کلاس")}`,
          `👨‍🏫 <b>استاد:</b> ${escapeHtml(s.professor_name ?? "ثبت‌نشده")}`,
          `🕒 <b>ساعت:</b> ${toPersianDigits(s.start_time)} تا ${toPersianDigits(s.end_time)}`,
        ];
        if (s.location) {
          lines.push(`📍 <b>مکان:</b> ${escapeHtml(s.location)}`);
        }
        lines.push("", `⏳ حدود ${toPersianDigits(s.class_reminder_minutes)} دقیقه تا شروع کلاس باقی مانده است.`);

        const created = await ReminderRepo.tryCreateClassAdvanceReminder(db, {
          chatId: s.chat_id,
          classScheduleId: s.id,
          title: `کلاس ${s.course_title ?? ""}`.trim(),
          messageText: lines.join("\n"),
          offsetMinutes: s.class_reminder_minutes,
          triggerAtUtc: triggerUtc.toISOString(),
          occurrenceKey,
          createdBy: s.created_by ?? 0,
        });
        if (created) createdCount += 1;
      }
    }
  }

  return createdCount;
}

export interface ReminderSweepSummary {
  expiredAssignments: number;
  generatedClassReminders: number;
  processed: number;
  sent: number;
  canceled: number;
  failed: number;
}

export async function processDueReminders(env: Env, now = new Date()): Promise<ReminderSweepSummary> {
  const nowStr = now.toISOString();
  const staleLockBefore = new Date(now.getTime() - 120_000).toISOString();
  const tg = new TelegramApiClient(env.TELEGRAM_BOT_TOKEN);

  const expiredAssignments = await AssignmentRepo.expirePastDue(env.DB, nowStr);
  const generatedClassReminders = await generateUpcomingClassReminders(env.DB, now);
  const dueReminders = await ReminderRepo.findDue(env.DB, nowStr, staleLockBefore, 25);

  let sent = 0;
  let canceled = 0;
  let failed = 0;

  for (const rem of dueReminders) {
    const claimed = await ReminderRepo.claim(env.DB, rem.id, nowStr, staleLockBefore);
    if (!claimed) continue;
    const attemptNumber = rem.attempts + 1;

    try {
      let htmlText = rem.message_text ?? `🔔 <b>یادآوری</b>\n\n📝 ${escapeHtml(rem.title)}`;

      if (rem.assignment_id !== null) {
        const assignment = await AssignmentRepo.getById(env.DB, rem.chat_id, rem.assignment_id);
        if (
          !assignment ||
          assignment.status !== "active" ||
          (assignment.due_at_utc && assignment.due_at_utc <= nowStr)
        ) {
          await ReminderRepo.markCanceled(env.DB, rem.id, nowStr);
          canceled += 1;
          continue;
        }
        htmlText = formatAssignmentReminderHtml(assignment, now);
      }

      const sendRes = await tg.sendMessageStrict({
        chat_id: rem.chat_id,
        text: htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });

      if (sendRes.ok) {
        await ReminderRepo.markSent(env.DB, rem, nowStr, sendRes.message.message_id, attemptNumber);
        sent += 1;
      } else {
        const backoffMin = Math.min(60, 2 ** Math.min(attemptNumber, 5));
        const nextRetryUtc =
          attemptNumber < rem.max_attempts
            ? new Date(now.getTime() + backoffMin * 60_000).toISOString()
            : null;
        await ReminderRepo.markFailed(env.DB, rem, nowStr, nextRetryUtc, sendRes.error, attemptNumber);
        failed += 1;
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const backoffMin = Math.min(60, 2 ** Math.min(attemptNumber, 5));
      const nextRetryUtc =
        attemptNumber < rem.max_attempts
          ? new Date(now.getTime() + backoffMin * 60_000).toISOString()
          : null;
      await ReminderRepo.markFailed(env.DB, rem, nowStr, nextRetryUtc, errorMsg, attemptNumber);
      failed += 1;
      logger.error("Reminder delivery threw exception", { reminderId: rem.id, error: errorMsg });
    }
  }

  // Opportunistic expired state cleanup
  await ConversationStateRepo.cleanupExpired(env.DB, nowStr);
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  await ProcessedUpdatesRepo.cleanupOlderThan(env.DB, sevenDaysAgo);

  return {
    expiredAssignments,
    generatedClassReminders,
    processed: dueReminders.length,
    sent,
    canceled,
    failed,
  };
}

export function formatReminderList(reminders: ReminderRecord[], timeZone: string): string {
  if (reminders.length === 0) {
    return "⏰ هیچ یادآور فعالی ثبت نشده است.";
  }
  const lines = ["⏰ <b>یادآورهای در انتظار ارسال:</b>", ""];
  for (const r of reminders) {
    const when = formatJalaliDate(r.trigger_at_utc, timeZone, true);
    lines.push(`• <code>#${r.id}</code> — ${escapeHtml(r.title)}\n  🕒 زمان ارسال: ${escapeHtml(when)}`);
  }
  return lines.join("\n");
}
