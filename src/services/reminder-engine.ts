import {
  AssignmentRepo,
  ConversationStateRepo,
  GroupAndUserRepo,
  ProcessedUpdatesRepo,
  ReminderRepo,
  ScheduleRepo,
  WorkspaceRepo,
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
  const sectionDisplay =
    assignment.visibility_scope === "personal"
      ? "یادآور شخصی"
      : assignment.section_title ?? "همه گروه‌ها (مشترک)";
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
    `👥 <b>مخاطب:</b> ${escapeHtml(sectionDisplay)}`,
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
    const tz = s.timezone || s.workspace_timezone || "Asia/Tehran";
    const [hhStr, mmStr] = s.start_time.split(":");
    const hour = Number.parseInt(hhStr ?? "0", 10);
    const minute = Number.parseInt(mmStr ?? "0", 10);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) continue;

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

      if (diffFromNowMs >= -120_000 && diffFromNowMs <= 300_000 && classStartUtc.getTime() > now.getTime()) {
        const dateKey = getZonedDateKey(classStartUtc, tz);
        const occurrenceKey = `class:${s.id}:${dateKey}`;
        const lines = [
          "🎓 <b>یادآوری شروع کلاس</b>",
          "",
          `📚 <b>درس:</b> ${escapeHtml(s.course_title ?? "کلاس")}`,
          s.section_title ? `👥 <b>گروه:</b> ${escapeHtml(s.section_title)}` : "",
          s.professor_name ? `👨‍🏫 <b>استاد:</b> ${escapeHtml(s.professor_name)}` : "",
          `🕒 <b>ساعت:</b> ${toPersianDigits(s.start_time)} تا ${toPersianDigits(s.end_time)}`,
          s.location ? `📍 <b>مکان:</b> ${escapeHtml(s.location)}` : "",
          "",
          `⏳ حدود ${toPersianDigits(s.class_reminder_minutes)} دقیقه تا شروع کلاس باقی مانده است.`,
        ].filter(Boolean);

        const created = await ReminderRepo.tryCreateClassAdvanceReminder(db, {
          workspaceId: s.workspace_id,
          chatId: s.section_telegram_chat_id ?? s.primary_telegram_chat_id ?? s.chat_id ?? null,
          sectionId: s.section_id ?? null,
          targetScope: s.section_id ? "section" : "shared",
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

interface DeliveryTarget {
  chatId: number;
  userId: number | null;
  kind: "dm" | "group";
}

async function resolveDeliveryTargets(db: D1Database, rem: ReminderRecord): Promise<DeliveryTarget[]> {
  const seen = new Set<number>();
  const targets: DeliveryTarget[] = [];
  const pushTarget = (chatId: number | null | undefined, userId: number | null, kind: "dm" | "group") => {
    if (!chatId || seen.has(chatId)) return;
    seen.add(chatId);
    targets.push({ chatId, userId, kind });
  };

  if (rem.target_scope === "personal") {
    const creator = await GroupAndUserRepo.getUser(db, rem.created_by);
    if (creator?.private_chat_id && creator.dm_notifications_enabled === 1 && creator.dm_blocked === 0) {
      pushTarget(creator.private_chat_id, creator.telegram_user_id, "dm");
    }
    return targets;
  }

  const ws = await WorkspaceRepo.getById(db, rem.workspace_id);

  // Section-specific reminder: NEVER broadcast to the main shared group!
  if (rem.section_id !== null) {
    const section = await WorkspaceRepo.getSectionById(db, rem.workspace_id, rem.section_id);
    if (section?.telegram_chat_id) {
      pushTarget(section.telegram_chat_id, null, "group");
    }
    const dmUsers = await GroupAndUserRepo.listSectionDmRecipients(db, rem.workspace_id, rem.section_id);
    for (const u of dmUsers) {
      pushTarget(u.private_chat_id, u.user_id, "dm");
    }
    return targets;
  }

  // Shared reminder (applies to all sections)
  const mainGroupChatId = ws?.primary_telegram_chat_id ?? (rem.chat_id && rem.chat_id < 0 ? rem.chat_id : null);
  if (mainGroupChatId) {
    pushTarget(mainGroupChatId, null, "group");
  } else {
    // No main group connected yet (pre-group admin setup): deliver to DM users
    const allDm = await GroupAndUserRepo.listSectionDmRecipients(db, rem.workspace_id, null);
    for (const u of allDm) {
      pushTarget(u.private_chat_id, u.user_id, "dm");
    }
    if (targets.length === 0 && rem.chat_id) {
      pushTarget(rem.chat_id, rem.created_by || null, "dm");
    }
  }

  return targets;
}

function isPermanentDmFailure(errorText: string): boolean {
  const lower = errorText.toLowerCase();
  return (
    lower.includes("403:") ||
    lower.includes("blocked by the user") ||
    lower.includes("user is deactivated") ||
    lower.includes("chat not found") ||
    lower.includes("bot can't initiate conversation")
  );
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
      let effectiveRem = rem;
      let htmlText = rem.message_text ?? `🔔 <b>یادآوری</b>\n\n📝 ${escapeHtml(rem.title)}`;

      if (rem.assignment_id !== null) {
        const assignment = await AssignmentRepo.getById(env.DB, rem.workspace_id, rem.assignment_id, true);
        if (
          !assignment ||
          assignment.status !== "active" ||
          (assignment.due_at_utc && assignment.due_at_utc <= nowStr)
        ) {
          await ReminderRepo.markCanceled(env.DB, rem.id, nowStr);
          canceled += 1;
          continue;
        }
        effectiveRem = {
          ...rem,
          section_id: assignment.section_id,
          target_scope:
            assignment.visibility_scope === "personal"
              ? "personal"
              : assignment.section_id
                ? "section"
                : "shared",
        };
        htmlText = formatAssignmentReminderHtml(assignment, now);
      }

      const targets = await resolveDeliveryTargets(env.DB, effectiveRem);
      if (targets.length === 0) {
        await ReminderRepo.markSentOnly(env.DB, rem.id, nowStr, "no_dm_or_group_recipients");
        continue;
      }

      let deliveredCount = 0;
      let transientError: string | null = null;

      for (const target of targets) {
        const alreadySent = await ReminderRepo.hasDeliveredToChat(env.DB, rem.id, target.chatId);
        if (alreadySent) {
          deliveredCount += 1;
          continue;
        }

        const sendRes = await tg.sendMessageStrict({
          chat_id: target.chatId,
          text: htmlText,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        });

        if (sendRes.ok) {
          await ReminderRepo.recordRecipientDelivery(env.DB, {
            reminderId: rem.id,
            targetChatId: target.chatId,
            recipientUserId: target.userId,
            attemptNumber,
            status: "sent",
            telegramMessageId: sendRes.message.message_id,
            deliveredAtUtc: nowStr,
          });
          deliveredCount += 1;
        } else {
          await ReminderRepo.recordRecipientDelivery(env.DB, {
            reminderId: rem.id,
            targetChatId: target.chatId,
            recipientUserId: target.userId,
            attemptNumber,
            status: "failed",
            errorMessage: sendRes.error,
            deliveredAtUtc: nowStr,
          });

          if (target.kind === "dm" && target.userId && isPermanentDmFailure(sendRes.error)) {
            await GroupAndUserRepo.updateUserDmSettings(env.DB, target.userId, { dmBlocked: true });
          } else {
            transientError = sendRes.error;
          }
        }
      }

      if (transientError) {
        const backoffMin = Math.min(60, 2 ** Math.min(attemptNumber, 5));
        const nextRetryUtc =
          attemptNumber < rem.max_attempts
            ? new Date(now.getTime() + backoffMin * 60_000).toISOString()
            : null;
        await ReminderRepo.markFailed(
          env.DB,
          rem,
          nowStr,
          nextRetryUtc,
          transientError,
          attemptNumber,
          targets[0]?.chatId ?? 0,
          targets[0]?.userId ?? null,
        );
        failed += 1;
      } else {
        await ReminderRepo.markSentOnly(
          env.DB,
          rem.id,
          nowStr,
          deliveredCount === 0 ? "all_dm_recipients_blocked" : null,
        );
        if (deliveredCount > 0) sent += 1;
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
