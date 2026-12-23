import { AssignmentRepo, ScheduleRepo } from "../db/repositories";
import {
  addDaysGregorian,
  formatJalaliDate,
  formatRemainingPersian,
  getZonedParts,
  IRANIAN_WEEKDAY_ORDER,
  PERSIAN_WEEKDAYS,
  zonedDateTimeToUtc,
} from "../lib/jalali";
import { escapeHtml, toPersianDigits } from "../lib/sanitize";
import type { AssignmentRecord, ClassScheduleRecord } from "../types";

export function formatSectionBadge(sectionTitle?: string | null): string {
  return sectionTitle ? sectionTitle : "مشترک (همه گروه‌ها)";
}

export function formatDayScheduleAndTasks(params: {
  label: string;
  targetDate: Date;
  timeZone: string;
  schedules: ClassScheduleRecord[];
  tasks: AssignmentRecord[];
  sectionTitle?: string | null;
}): string {
  const { label, targetDate, timeZone, schedules, tasks, sectionTitle } = params;
  const dateHeader = formatJalaliDate(targetDate.toISOString(), timeZone, false);
  const scopeTag = sectionTitle ? ` — ویژه ${escapeHtml(sectionTitle)}` : "";
  const lines: string[] = [
    `📅 <b>برنامه ${escapeHtml(label)} (${escapeHtml(dateHeader)})</b>${scopeTag}`,
    "",
  ];

  if (schedules.length === 0) {
    lines.push("🎓 کلاس ثبت‌شده‌ای برای این روز وجود ندارد.");
  } else {
    lines.push("🎓 <b>کلاس‌ها:</b>");
    for (const s of schedules) {
      const prof = s.professor_name ? ` | 👨‍🏫 ${escapeHtml(s.professor_name)}` : "";
      const loc = s.location ? ` | 📍 ${escapeHtml(s.location)}` : "";
      const secTag = s.section_title ? ` [${escapeHtml(s.section_title)}]` : "";
      lines.push(
        `• <b>${escapeHtml(s.course_title ?? "درس")}</b>${secTag} — 🕒 ${toPersianDigits(s.start_time)} تا ${toPersianDigits(s.end_time)}${prof}${loc}`,
      );
      if (s.notes) lines.push(`  📝 ${escapeHtml(s.notes)}`);
    }
  }

  lines.push("");
  if (tasks.length === 0) {
    lines.push("✅ تکلیف یا ددلاینی برای این روز ثبت نشده است.");
  } else {
    lines.push("📝 <b>تکالیف و کارهای دارای مهلت:</b>");
    for (const t of tasks) {
      const course = t.course_title || t.course_name_cache || "عمومی";
      const secTag = t.section_title ? ` [${escapeHtml(t.section_title)}]` : "";
      const dueStr = t.due_at_utc ? formatJalaliDate(t.due_at_utc, timeZone, true) : "بدون مهلت";
      lines.push(`• [${escapeHtml(course)}]${secTag} <b>${escapeHtml(t.title)}</b> — ⏰ ${escapeHtml(dueStr)}`);
    }
  }

  return lines.join("\n");
}

export async function buildDayOverview(
  db: D1Database,
  workspaceId: number,
  timeZone: string,
  dayOffset: 0 | 1,
  options?: { sectionId?: number | null; sectionTitle?: string | null; viewerUserId?: number },
  now = new Date(),
): Promise<string> {
  const zonedNow = getZonedParts(now, timeZone);
  const targetG = addDaysGregorian(zonedNow.year, zonedNow.month, zonedNow.day, dayOffset);
  const dayStartUtc = zonedDateTimeToUtc(
    { year: targetG.gy, month: targetG.gm, day: targetG.gd, hour: 0, minute: 0, second: 0 },
    timeZone,
  );
  const dayEndUtc = zonedDateTimeToUtc(
    { year: targetG.gy, month: targetG.gm, day: targetG.gd, hour: 23, minute: 59, second: 59 },
    timeZone,
  );
  const targetWeekday = getZonedParts(dayStartUtc, timeZone).weekday;

  const [schedules, tasks] = await Promise.all([
    ScheduleRepo.list(db, workspaceId, {
      weekday: targetWeekday,
      sectionId: options?.sectionId ?? null,
      isWorkspaceId: true,
    }),
    AssignmentRepo.list(db, workspaceId, {
      isWorkspaceId: true,
      status: "active",
      sectionId: options?.sectionId ?? null,
      viewerUserId: options?.viewerUserId,
      fromUtc: dayStartUtc.toISOString(),
      toUtc: dayEndUtc.toISOString(),
    }),
  ]);

  return formatDayScheduleAndTasks({
    label: dayOffset === 0 ? "امروز" : "فردا",
    targetDate: dayStartUtc,
    timeZone,
    schedules,
    tasks,
    sectionTitle: options?.sectionTitle ?? null,
  });
}

export async function buildWeeklyScheduleOverview(
  db: D1Database,
  workspaceId: number,
  timeZone: string,
  includeDeadlines = true,
  options?: { sectionId?: number | null; sectionTitle?: string | null; viewerUserId?: number },
  now = new Date(),
): Promise<string> {
  const schedules = await ScheduleRepo.list(db, workspaceId, {
    sectionId: options?.sectionId ?? null,
    isWorkspaceId: true,
  });
  const scopeHeader = options?.sectionTitle
    ? ` (${escapeHtml(options.sectionTitle)} و مشترک)`
    : " (همه گروه‌ها)";
  const lines: string[] = [`📆 <b>برنامه هفتگی کلاس‌ها${scopeHeader}</b>`, ""];

  if (schedules.length === 0) {
    lines.push("هنوز برنامه کلاسی ثبت نشده است. مدیر می‌تواند از بخش مدیریت، برنامه درس‌ها را اضافه کند.");
  } else {
    const byWeekday = new Map<number, ClassScheduleRecord[]>();
    for (const s of schedules) {
      const list = byWeekday.get(s.weekday) ?? [];
      list.push(s);
      byWeekday.set(s.weekday, list);
    }

    for (const wd of IRANIAN_WEEKDAY_ORDER) {
      const list = byWeekday.get(wd);
      if (!list || list.length === 0) continue;
      lines.push(`▫️ <b>${PERSIAN_WEEKDAYS[wd]}</b>:`);
      for (const s of list) {
        const prof = s.professor_name ? ` (${escapeHtml(s.professor_name)})` : "";
        const loc = s.location ? ` — 📍 ${escapeHtml(s.location)}` : "";
        const secTag = s.section_title ? ` [${escapeHtml(s.section_title)}]` : " [مشترک]";
        const rec =
          s.recurrence === "even_weeks"
            ? " [هفته زوج]"
            : s.recurrence === "odd_weeks"
              ? " [هفته فرد]"
              : "";
        lines.push(
          `   • <b>${escapeHtml(s.course_title ?? "درس")}</b>${secTag}${prof}: ${toPersianDigits(s.start_time)}–${toPersianDigits(s.end_time)}${loc}${rec}`,
        );
      }
    }
    lines.push("", `📊 مجموع جلسات هفتگی ثبت‌شده: <b>${toPersianDigits(schedules.length)} جلسه</b>`);
  }

  if (includeDeadlines) {
    const weekAhead = new Date(now.getTime() + 7 * 86_400_000).toISOString();
    const upcoming = await AssignmentRepo.list(db, workspaceId, {
      isWorkspaceId: true,
      status: "active",
      sectionId: options?.sectionId ?? null,
      viewerUserId: options?.viewerUserId,
      onlyWithDue: true,
      fromUtc: now.toISOString(),
      toUtc: weekAhead,
      limit: 10,
    });
    if (upcoming.length > 0) {
      lines.push("", "⏳ <b>ددلاین‌های ۷ روز آینده:</b>");
      for (const a of upcoming) {
        const course = a.course_title || a.course_name_cache || "عمومی";
        const secTag = a.section_title ? ` [${escapeHtml(a.section_title)}]` : "";
        const due = a.due_at_utc ? formatJalaliDate(a.due_at_utc, timeZone, true) : "";
        lines.push(`• [${escapeHtml(course)}]${secTag} ${escapeHtml(a.title)} — ${escapeHtml(due)}`);
      }
    }
  }

  return lines.join("\n");
}

export function formatDeadlinesList(
  assignments: AssignmentRecord[],
  timeZone: string,
  now = new Date(),
  heading = "فهرست ددلاین‌ها و تکالیف فعال",
): string {
  if (assignments.length === 0) {
    return "✅ در حال حاضر هیچ تکلیف یا ددلاینی ثبت نشده است.";
  }

  const lines: string[] = [`⏳ <b>${escapeHtml(heading)}</b>`, ""];
  for (const a of assignments) {
    const course = a.course_title || a.course_name_cache || "عمومی";
    const prof = a.professor_name || a.professor_name_cache;
    const secLabel = a.visibility_scope === "personal" ? "شخصی" : formatSectionBadge(a.section_title);
    const due = a.due_at_utc ? formatJalaliDate(a.due_at_utc, timeZone, true) : "بدون تاریخ مشخص";
    const rem = a.due_at_utc && a.status === "active" ? formatRemainingPersian(a.due_at_utc, now) : "";
    lines.push(`• <code>#${a.id}</code> <b>${escapeHtml(a.title)}</b> (${escapeHtml(course)} • ${escapeHtml(secLabel)})`);
    if (prof) lines.push(`  👨‍🏫 استاد: ${escapeHtml(prof)}`);
    lines.push(`  📅 مهلت: ${escapeHtml(due)}`);
    if (rem) lines.push(`  ⏳ ${escapeHtml(rem)}`);
  }
  return lines.join("\n");
}

export async function findNextClassSessionUtc(
  db: D1Database,
  workspaceId: number,
  courseId: number,
  timeZone: string,
  sectionId?: number | null,
  now = new Date(),
): Promise<string | null> {
  const all = await ScheduleRepo.list(db, workspaceId, {
    sectionId: sectionId ?? null,
    isWorkspaceId: true,
  });
  const forCourse = all.filter((s) => s.course_id === courseId);
  if (forCourse.length === 0) return null;

  const zonedNow = getZonedParts(now, timeZone);
  let bestUtc: Date | null = null;

  for (const s of forCourse) {
    const [hhStr, mmStr] = s.start_time.split(":");
    const hour = Number.parseInt(hhStr ?? "8", 10);
    const minute = Number.parseInt(mmStr ?? "0", 10);

    for (let offset = 0; offset <= 7; offset++) {
      const g = addDaysGregorian(zonedNow.year, zonedNow.month, zonedNow.day, offset);
      const candidate = zonedDateTimeToUtc(
        { year: g.gy, month: g.gm, day: g.gd, hour, minute, second: 0 },
        timeZone,
      );
      if (getZonedParts(candidate, timeZone).weekday === s.weekday && candidate.getTime() > now.getTime() + 60_000) {
        if (!bestUtc || candidate.getTime() < bestUtc.getTime()) {
          bestUtc = candidate;
        }
        break;
      }
    }
  }

  return bestUtc ? bestUtc.toISOString() : null;
}
