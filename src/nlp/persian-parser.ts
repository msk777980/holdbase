import { MATERIAL_CATEGORIES } from "../config/constants";
import {
  addDaysGregorian,
  getWeekdayOfJalali,
  getZonedParts,
  gregorianToJalali,
  isValidJalaliDate,
  jalaliDateTimeToUtc,
  parseJalaliMonthName,
  PERSIAN_WEEKDAYS,
  zonedDateTimeToUtc,
} from "../lib/jalali";
import { normalizeLookupKey, normalizePersianText } from "../lib/sanitize";
import type { AcademicSectionRecord, CourseRecord, ProfessorRecord } from "../types";

export interface ParsedDateTimeResult {
  found: boolean;
  dueAtUtc: string | null;
  hasExplicitTime: boolean;
  ambiguous: boolean;
  reasonFa?: string;
  needsNextClassSession?: boolean;
  matchedPhrase?: string;
}

export type ParsedIntentType =
  | "schedule_today"
  | "schedule_tomorrow"
  | "schedule_week"
  | "schedule_query"
  | "material_search"
  | "retrieval_query"
  | "create_assignment"
  | "create_reminder"
  | "create_course_wizard"
  | "unknown";

export interface ParsedPersianIntent {
  type: ParsedIntentType;
  confidence: "high" | "medium" | "low";
  recordType: "assignment" | "exam" | "project" | "announcement";
  title: string;
  description: string | null;
  course: CourseRecord | null;
  courseHint: string | null;
  professor: ProfessorRecord | null;
  professorHint: string | null;
  section: AcademicSectionRecord | null;
  sectionScope: "section" | "shared" | null;
  sectionPhrase: string | null;
  categorySlug: string | null;
  uploaderHint: string | null;
  queryKeywords: string | null;
  wantsRecent?: boolean;
  wantsCount?: boolean;
  dateResult: ParsedDateTimeResult;
}

function extractTime(text: string): { hour: number; minute: number; found: boolean; phrase?: string } {
  const norm = normalizePersianText(text);

  // "ساعت 18:30" or "ساعت 18" or "18:30"
  const hhmmMatch = norm.match(/(?:ساعت\s*)?\b([01]?\d|2[0-3]):([0-5]\d)\b(?:\s*(صبح|ظهر|عصر|شب|بعدازظهر))?/);
  if (hhmmMatch) {
    let hour = Number.parseInt(hhmmMatch[1], 10);
    const minute = Number.parseInt(hhmmMatch[2], 10);
    const meridiem = hhmmMatch[3];
    if ((meridiem === "عصر" || meridiem === "شب" || meridiem === "بعدازظهر") && hour < 12) {
      hour += 12;
    }
    return { hour, minute, found: true, phrase: hhmmMatch[0] };
  }

  const hourOnlyMatch = norm.match(/ساعت\s+([01]?\d|2[0-3])(?:\s*(صبح|ظهر|عصر|شب|بعدازظهر))?/);
  if (hourOnlyMatch) {
    let hour = Number.parseInt(hourOnlyMatch[1], 10);
    const meridiem = hourOnlyMatch[2];
    if ((meridiem === "عصر" || meridiem === "شب" || meridiem === "بعدازظهر") && hour < 12) {
      hour += 12;
    } else if (meridiem === "ظهر" && hour < 11) {
      hour += 12;
    }
    return { hour, minute: 0, found: true, phrase: hourOnlyMatch[0] };
  }

  if (/\bظهر\b/.test(norm)) return { hour: 12, minute: 0, found: true, phrase: "ظهر" };
  if (/\bشب\b/.test(norm) && !/امشب|دیشب/.test(norm)) return { hour: 21, minute: 0, found: false };
  if (/امشب/.test(norm)) return { hour: 23, minute: 59, found: true, phrase: "امشب" };

  return { hour: 23, minute: 59, found: false };
}

function findWeekdayInText(norm: string): { weekday: number; phrase: string } | null {
  const candidates: Array<[RegExp, number]> = [
    [/پنج\s*شنبه/, 4],
    [/چهار\s*شنبه/, 3],
    [/سه\s*شنبه/, 2],
    [/دو\s*شنبه/, 1],
    [/یک\s*شنبه/, 0],
    [/جمعه/, 5],
    [/شنبه/, 6],
  ];
  for (const [regex, day] of candidates) {
    const m = norm.match(regex);
    if (m) return { weekday: day, phrase: m[0] };
  }
  return null;
}

/**
 * Deterministically parse Persian & Jalali dates/times relative to `now` in `timeZone`.
 * Flags ambiguous or conflicting dates instead of silently guessing.
 */
export function parsePersianDateTime(
  rawText: string,
  timeZone = "Asia/Tehran",
  now = new Date(),
): ParsedDateTimeResult {
  const norm = normalizePersianText(rawText);
  const timeInfo = extractTime(norm);
  const zonedNow = getZonedParts(now, timeZone);
  const todayJalali = gregorianToJalali(zonedNow.year, zonedNow.month, zonedNow.day);

  // 1. Explicit full Jalali numeric date: 1405/10/10 or 1405-10-10
  const fullNumeric = norm.match(/\b(1[34]\d{2})[/-](0?[1-9]|1[0-2])[/-](0?[1-9]|[12]\d|3[01])\b/);
  if (fullNumeric) {
    const jy = Number.parseInt(fullNumeric[1], 10);
    const jm = Number.parseInt(fullNumeric[2], 10);
    const jd = Number.parseInt(fullNumeric[3], 10);
    if (!isValidJalaliDate(jy, jm, jd)) {
      return {
        found: true,
        dueAtUtc: null,
        hasExplicitTime: timeInfo.found,
        ambiguous: true,
        reasonFa: `تاریخ شمسی «${fullNumeric[0]}» معتبر نیست.`,
        matchedPhrase: fullNumeric[0],
      };
    }
    const utc = jalaliDateTimeToUtc({ jy, jm, jd, hour: timeInfo.hour, minute: timeInfo.minute }, timeZone);
    return {
      found: true,
      dueAtUtc: utc.toISOString(),
      hasExplicitTime: timeInfo.found,
      ambiguous: false,
      matchedPhrase: fullNumeric[0],
    };
  }

  // 2. Jalali day + Persian month name: e.g. "شنبه 10 دی" or "10 دی 1405" or "25 آبان"
  const monthNamesPattern =
    "(فروردین|اردیبهشت|خرداد|تیر|مرداد|امرداد|شهریور|مهر|آبان|ابان|آذر|اذر|دی|بهمن|اسفند)";
  const namedDateRegex = new RegExp(
    `(?:(پنج\\s*شنبه|چهار\\s*شنبه|سه\\s*شنبه|دو\\s*شنبه|یک\\s*شنبه|جمعه|شنبه)\\s+)?(\\d{1,2})\\s+${monthNamesPattern}(?:\\s+(1[34]\\d{2}))?`,
  );
  const namedMatch = norm.match(namedDateRegex);
  if (namedMatch) {
    const weekdayToken = namedMatch[1];
    const jd = Number.parseInt(namedMatch[2], 10);
    const jm = parseJalaliMonthName(namedMatch[3]);
    const explicitYear = namedMatch[4] ? Number.parseInt(namedMatch[4], 10) : null;

    if (jm) {
      let jy = explicitYear ?? todayJalali.jy;
      if (!explicitYear) {
        // If month/day has already passed in current Jalali year by >7 days, assume next year
        if (jm < todayJalali.jm || (jm === todayJalali.jm && jd < todayJalali.jd - 7)) {
          jy += 1;
        }
      }

      if (!isValidJalaliDate(jy, jm, jd)) {
        return {
          found: true,
          dueAtUtc: null,
          hasExplicitTime: timeInfo.found,
          ambiguous: true,
          reasonFa: `تاریخ «${namedMatch[0]}» در تقویم شمسی معتبر نیست.`,
          matchedPhrase: namedMatch[0],
        };
      }

      const actualWeekday = getWeekdayOfJalali(jy, jm, jd);
      const specifiedWd = weekdayToken ? findWeekdayInText(weekdayToken)?.weekday ?? null : null;
      const utc = jalaliDateTimeToUtc({ jy, jm, jd, hour: timeInfo.hour, minute: timeInfo.minute }, timeZone);

      if (specifiedWd !== null && specifiedWd !== actualWeekday) {
        const actualName = PERSIAN_WEEKDAYS[actualWeekday];
        return {
          found: true,
          dueAtUtc: utc.toISOString(),
          hasExplicitTime: timeInfo.found,
          ambiguous: true,
          reasonFa: `در تاریخ گفته‌شده، «${jd} ${namedMatch[3]}» روز ${actualName} است نه ${weekdayToken}. آیا منظور شما ${actualName} ${jd} ${namedMatch[3]} است؟`,
          matchedPhrase: namedMatch[0],
        };
      }

      return {
        found: true,
        dueAtUtc: utc.toISOString(),
        hasExplicitTime: timeInfo.found,
        ambiguous: !explicitYear && !timeInfo.found ? false : false,
        matchedPhrase: namedMatch[0],
      };
    }
  }

  // 3. Short numeric month/day like "10/10" (not part of time or URL)
  const shortNumeric = norm.match(/(?:^|\s)(\d{1,2})\/(\d{1,2})(?:\s|$)/);
  if (shortNumeric) {
    const first = Number.parseInt(shortNumeric[1], 10);
    const second = Number.parseInt(shortNumeric[2], 10);
    // In Persian numeric dates: month/day (e.g. 10/15) or day/month if >12
    const jm = first <= 12 ? first : second;
    const jd = first <= 12 ? second : first;
    let jy = todayJalali.jy;
    if (jm < todayJalali.jm || (jm === todayJalali.jm && jd < todayJalali.jd)) jy += 1;
    if (isValidJalaliDate(jy, jm, jd)) {
      const utc = jalaliDateTimeToUtc({ jy, jm, jd, hour: timeInfo.hour, minute: timeInfo.minute }, timeZone);
      return {
        found: true,
        dueAtUtc: utc.toISOString(),
        hasExplicitTime: timeInfo.found,
        ambiguous: true,
        reasonFa: `تاریخ عددی بدون سال («${shortNumeric[0].trim()}») به عنوان ${jd}/${jm}/${jy} تفسیر شد. لطفاً تایید کنید.`,
        matchedPhrase: shortNumeric[0].trim(),
      };
    }
  }

  // 4. Relative phrases: امروز / فردا / پس‌فردا / جلسه آینده / هفته آینده
  if (/پس\s*فردا/.test(norm)) {
    const g = addDaysGregorian(zonedNow.year, zonedNow.month, zonedNow.day, 2);
    const utc = zonedDateTimeToUtc(
      { year: g.gy, month: g.gm, day: g.gd, hour: timeInfo.hour, minute: timeInfo.minute },
      timeZone,
    );
    return {
      found: true,
      dueAtUtc: utc.toISOString(),
      hasExplicitTime: timeInfo.found,
      ambiguous: false,
      matchedPhrase: "پس‌فردا",
    };
  }

  if (/\bفردا\b/.test(norm)) {
    const g = addDaysGregorian(zonedNow.year, zonedNow.month, zonedNow.day, 1);
    const utc = zonedDateTimeToUtc(
      { year: g.gy, month: g.gm, day: g.gd, hour: timeInfo.hour, minute: timeInfo.minute },
      timeZone,
    );
    return {
      found: true,
      dueAtUtc: utc.toISOString(),
      hasExplicitTime: timeInfo.found,
      ambiguous: false,
      matchedPhrase: "فردا",
    };
  }

  if (/\bامروز\b|\bامشب\b/.test(norm)) {
    const utc = zonedDateTimeToUtc(
      { year: zonedNow.year, month: zonedNow.month, day: zonedNow.day, hour: timeInfo.hour, minute: timeInfo.minute },
      timeZone,
    );
    return {
      found: true,
      dueAtUtc: utc.toISOString(),
      hasExplicitTime: timeInfo.found,
      ambiguous: false,
      matchedPhrase: "امروز",
    };
  }

  if (/جلسه\s*(آینده|بعد|بعدی)|کلاس\s*(آینده|بعد|بعدی)/.test(norm)) {
    return {
      found: true,
      dueAtUtc: null,
      hasExplicitTime: timeInfo.found,
      ambiguous: true,
      needsNextClassSession: true,
      reasonFa: "زمان دقیق «جلسه آینده» از برنامه کلاسی استخراج می‌شود؛ لطفاً تایید کنید.",
      matchedPhrase: "جلسه آینده",
    };
  }

  const weekdayFound = findWeekdayInText(norm);
  const nextWeekMentioned = /هفته\s*(آینده|بعد|دیگه)/.test(norm);

  if (nextWeekMentioned && !weekdayFound) {
    // Ambiguous "تا هفته آینده" -> propose +7 days and require confirmation
    const g = addDaysGregorian(zonedNow.year, zonedNow.month, zonedNow.day, 7);
    const utc = zonedDateTimeToUtc(
      { year: g.gy, month: g.gm, day: g.gd, hour: timeInfo.hour, minute: timeInfo.minute },
      timeZone,
    );
    return {
      found: true,
      dueAtUtc: utc.toISOString(),
      hasExplicitTime: timeInfo.found,
      ambiguous: true,
      reasonFa: "عبارت «هفته آینده» روز دقیقی ندارد؛ به عنوان ۷ روز بعد پیشنهاد شد. لطفاً تایید یا تاریخ دقیق را مشخص کنید.",
      matchedPhrase: "هفته آینده",
    };
  }

  if (/آخر\s*هفته|اخر\s*هفته/.test(norm)) {
    const daysToThu = (4 - zonedNow.weekday + 7) % 7 || 7;
    const g = addDaysGregorian(zonedNow.year, zonedNow.month, zonedNow.day, daysToThu);
    const utc = zonedDateTimeToUtc(
      { year: g.gy, month: g.gm, day: g.gd, hour: timeInfo.hour, minute: timeInfo.minute },
      timeZone,
    );
    return {
      found: true,
      dueAtUtc: utc.toISOString(),
      hasExplicitTime: timeInfo.found,
      ambiguous: true,
      reasonFa: "عبارت «آخر هفته» دقیق نیست؛ پنج‌شنبه پیش‌رو پیشنهاد شد. لطفاً تایید کنید.",
      matchedPhrase: "آخر هفته",
    };
  }

  if (weekdayFound) {
    let delta = (weekdayFound.weekday - zonedNow.weekday + 7) % 7;
    if (delta === 0) delta = 7;
    if (nextWeekMentioned && delta < 7) {
      // If "شنبه هفته آینده" and today is Wed, next Iranian week starts Sat (+3), or +7 if later in week
      const daysSinceSat = (zonedNow.weekday - 6 + 7) % 7;
      const daysToNextSat = 7 - daysSinceSat;
      const offsetFromSat = (weekdayFound.weekday - 6 + 7) % 7;
      delta = daysToNextSat + offsetFromSat;
    }
    const g = addDaysGregorian(zonedNow.year, zonedNow.month, zonedNow.day, delta);
    const utc = zonedDateTimeToUtc(
      { year: g.gy, month: g.gm, day: g.gd, hour: timeInfo.hour, minute: timeInfo.minute },
      timeZone,
    );
    return {
      found: true,
      dueAtUtc: utc.toISOString(),
      hasExplicitTime: timeInfo.found,
      ambiguous: false,
      matchedPhrase: weekdayFound.phrase,
    };
  }

  // Relative "X روز دیگه" / "X ساعت دیگه"
  const relDays = norm.match(/(\d+)\s*روز\s*(?:دیگه|دیگر|بعد)/);
  if (relDays) {
    const days = Number.parseInt(relDays[1], 10);
    if (days > 0 && days <= 365) {
      const g = addDaysGregorian(zonedNow.year, zonedNow.month, zonedNow.day, days);
      const utc = zonedDateTimeToUtc(
        { year: g.gy, month: g.gm, day: g.gd, hour: timeInfo.hour, minute: timeInfo.minute },
        timeZone,
      );
      return {
        found: true,
        dueAtUtc: utc.toISOString(),
        hasExplicitTime: timeInfo.found,
        ambiguous: false,
        matchedPhrase: relDays[0],
      };
    }
  }

  const relHours = norm.match(/(\d+)\s*ساعت\s*(?:دیگه|دیگر|بعد)/);
  if (relHours) {
    const hrs = Number.parseInt(relHours[1], 10);
    if (hrs > 0 && hrs <= 720) {
      return {
        found: true,
        dueAtUtc: new Date(now.getTime() + hrs * 3600_000).toISOString(),
        hasExplicitTime: true,
        ambiguous: false,
        matchedPhrase: relHours[0],
      };
    }
  }

  return {
    found: false,
    dueAtUtc: null,
    hasExplicitTime: timeInfo.found,
    ambiguous: true,
  };
}

function matchCourseFromText(normText: string, courses: CourseRecord[]): CourseRecord | null {
  const normKey = normalizeLookupKey(normText);
  // Sort longer titles first so "متن پایه" matches before "متن"
  const sorted = [...courses].sort((a, b) => b.title.length - a.title.length);
  for (const c of sorted) {
    if (c.normalized_title && normKey.includes(c.normalized_title)) return c;
    try {
      const aliases = JSON.parse(c.aliases_json) as string[];
      for (const alias of aliases) {
        const na = normalizeLookupKey(alias);
        if (na && normKey.includes(na)) return c;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function matchProfessorFromText(normText: string, professors: ProfessorRecord[]): {
  professor: ProfessorRecord | null;
  hint: string | null;
} {
  const normKey = normalizeLookupKey(normText);
  const sorted = [...professors].sort((a, b) => b.name.length - a.name.length);
  for (const p of sorted) {
    if (p.normalized_name && normKey.includes(p.normalized_name)) {
      return { professor: p, hint: p.name };
    }
    try {
      const aliases = JSON.parse(p.aliases_json) as string[];
      for (const alias of aliases) {
        const na = normalizeLookupKey(alias);
        if (na && normKey.includes(na)) return { professor: p, hint: p.name };
      }
    } catch {
      // ignore
    }
  }

  const profRegex = /(?:استاد|دکتر|خانم|آقای)\s+([^\s،.!؟]{2,24}(?:\s+[^\s،.!؟]{2,20})?)/;
  const match = normText.match(profRegex);
  if (match) {
    const candidate = match[1]
      .replace(/\b(گفته|گفت|فرمود|فرمودند|داد|داده|بود|چی|چیه|کی|کدام|چه)\b.*$/g, "")
      .trim();
    if (candidate && !["فلانی", "عزیز"].includes(candidate)) {
      return { professor: null, hint: candidate };
    }
  }
  return { professor: null, hint: null };
}

export function detectCategoryFromText(text: string): { slug: string; labelFa: string } | null {
  const norm = normalizePersianText(text).toLowerCase();
  for (const cat of MATERIAL_CATEGORIES) {
    if (cat.keywords.some((kw) => norm.includes(normalizePersianText(kw).toLowerCase()))) {
      return { slug: cat.slug, labelFa: cat.labelFa };
    }
  }
  return null;
}

function extractCourseHintFromText(norm: string): string | null {
  const m = norm.match(/(?:درس|کلاس)\s+([^\s،.!؟]{2,24}(?:\s+[^\s،.!؟]{2,20})?)/);
  if (!m) return null;
  const cleaned = m[1]
    .replace(/\b(چی|چیه|کی|داریم|چه|بود|هست|رو|را|تا|برای)\b.*$/g, "")
    .trim();
  return cleaned || null;
}

function extractUploaderHint(norm: string): string | null {
  const m = norm.match(/(?:که|توسط)\s+([^\s،.!؟]{2,24})\s+(?:فرستاد|فرستاده|آپلود|گذاشت|گذاشته|ارسال)/);
  if (m) return m[1].trim();
  return null;
}

export function detectSectionReference(
  rawText: string,
  sections: AcademicSectionRecord[],
): { scope: "section" | "shared" | null; section: AcademicSectionRecord | null; phrase: string | null } {
  const norm = normalizePersianText(rawText).toLowerCase();

  const sharedMatch = norm.match(
    /(?:برای\s+)?(?:هر\s*دو\s*گروه|هر\s*دو|همه\s*گروه‌ها|همه\s*گروه\s*ها|همه\s*دانشجو(?:یان|ها)|همه\s*کلاس|مشترک)/,
  );
  if (sharedMatch) {
    return { scope: "shared", section: null, phrase: sharedMatch[0] };
  }

  for (const sec of sections) {
    const cleanTitle = normalizePersianText(sec.title).toLowerCase();
    if (norm.includes(cleanTitle)) {
      return { scope: "section", section: sec, phrase: cleanTitle };
    }
    const numMatch = cleanTitle.match(/گروه\s*(\d+)/);
    if (numMatch) {
      const n = numMatch[1];
      const wordMap: Record<string, string> = { "1": "یک|اول", "2": "دو|دوم", "3": "سه|سوم", "4": "چهار|چهارم" };
      const alt = wordMap[n] ? `|${wordMap[n]}` : "";
      const re = new RegExp(`(?:فقط\\s+|برای\\s+)?گروه\\s*(?:${n}${alt})\\b`);
      const m = norm.match(re);
      if (m) {
        return { scope: "section", section: sec, phrase: m[0] };
      }
    }
  }

  return { scope: null, section: null, phrase: null };
}

function cleanTaskTitle(norm: string, datePhrase?: string, sectionPhrase?: string | null): string {
  let title = norm
    .replace(/^(?:یادآوری|یاداوری)\s*(?:بذار|بگذار|کن|ثبت کن)?\s*(?:برای|که)?/g, "")
    .replace(/^(?:استاد|دکتر)\s+[^\s،.!؟]+(?:\s+[^\s،.!؟]+)?\s*(?:گفته|گفت|فرمود|فرمودند|اعلام کرد|اعلام کرده)\s*(?:که)?/g, "")
    .replace(/^(?:استاد|دکتر)\s*(?:گفته|گفت)\s*(?:که)?/g, "");

  if (datePhrase) {
    title = title.replace(new RegExp(`(?:تا|برای|در)?\\s*${escapeRegex(datePhrase)}`, "g"), " ");
  }
  if (sectionPhrase) {
    title = title.replace(new RegExp(escapeRegex(sectionPhrase), "g"), " ");
  }

  title = title
    .replace(/\b(?:تحویل بدید|تحویل بدیم|تحویل بدهید|ارسال کنیم|ارسال کنید|بفرستید|بفرستیم|انجام بدید|انجام بدیم|داشته باشیم)\b/g, " ")
    .replace(/\b(?:رو|را)\b(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return title.slice(0, 120) || norm.slice(0, 80);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Deterministic Persian educational intent & entity parser.
 */
export function parsePersianIntent(
  rawText: string,
  context: {
    courses: CourseRecord[];
    professors: ProfessorRecord[];
    sections?: AcademicSectionRecord[];
    timeZone?: string;
    now?: Date;
  },
): ParsedPersianIntent {
  const norm = normalizePersianText(rawText);
  const timeZone = context.timeZone ?? "Asia/Tehran";
  const now = context.now ?? new Date();

  const course = matchCourseFromText(norm, context.courses);
  const profMatch = matchProfessorFromText(norm, context.professors);
  const secMatch = detectSectionReference(norm, context.sections ?? []);
  const cat = detectCategoryFromText(norm);
  const courseHint = course?.title ?? extractCourseHintFromText(norm);
  const uploaderHint = extractUploaderHint(norm);
  const dateResult = parsePersianDateTime(norm, timeZone, now);

  // Determine recordType
  let recordType: ParsedPersianIntent["recordType"] = "assignment";
  if (/کوییز|امتحان|آزمون|میانترم|پایانترم|میان\s*ترم|پایان\s*ترم/.test(norm)) {
    recordType = "exam";
  } else if (/پروژه|تحقیق|ارائه|سمینار/.test(norm)) {
    recordType = "project";
  } else if (/اطلاعیه|کنسل|لغو|تغییر ساعت|غایب|جبرانی/.test(norm) && !/تکلیف|تکالیف|تمرین|پروژه/.test(norm)) {
    recordType = "announcement";
  }

  const isQuestion =
    /[؟?]$/.test(norm) ||
    /\b(چی|چیه|چیست|چیا|کدومه|کدوم|کی|کیه|چه روزی|چند|آیا|بده|نشون بده|پیدا کن|بگو|آماده کنیم|گفته بود|داده بود|گذاشت|داریم)\b/.test(
      norm,
    );

  // 0. Course registration intent
  if (
    /(?:(?:اضافه|ثبت|تعریف|ایجاد)\s*(?:کردن\s*)?(?:یک\s+)?(?:درس|کلاس|برنامه کلاسی)|(?:درس|کلاس)\s*(?:جدید\s*)?(?:اضافه|ثبت|تعریف|ایجاد)\s*(?:کنم|کن|بکنم|شه|بشه|شود))/.test(
      norm,
    ) &&
    !isQuestion
  ) {
    return {
      type: "create_course_wizard",
      confidence: "high",
      recordType,
      title: "",
      description: null,
      course,
      courseHint,
      professor: profMatch.professor,
      professorHint: profMatch.hint,
      section: secMatch.section,
      sectionScope: secMatch.scope,
      sectionPhrase: secMatch.phrase,
      categorySlug: null,
      uploaderHint: null,
      queryKeywords: null,
      dateResult,
    };
  }

  // 1. Schedule queries
  if (/امروز\s*(?:چه\s*)?(?:کلاس|کلاس‌هایی|کلاسهایی|کارهایی|برنامه)/.test(norm) || (/امروز/.test(norm) && /کلاس/.test(norm) && isQuestion)) {
    return {
      type: "schedule_today",
      confidence: "high",
      recordType,
      title: "",
      description: null,
      course,
      courseHint,
      professor: profMatch.professor,
      professorHint: profMatch.hint,
      section: secMatch.section,
      sectionScope: secMatch.scope,
      sectionPhrase: secMatch.phrase,
      categorySlug: cat?.slug ?? null,
      uploaderHint,
      queryKeywords: norm,
      dateResult,
    };
  }

  if (/فردا\s*(?:چه\s*)?(?:کلاس|کلاس‌هایی|کلاسهایی|کارهایی|برنامه)|برای\s*فردا/.test(norm) && isQuestion) {
    return {
      type: "schedule_tomorrow",
      confidence: "high",
      recordType,
      title: "",
      description: null,
      course,
      courseHint,
      professor: profMatch.professor,
      professorHint: profMatch.hint,
      section: secMatch.section,
      sectionScope: secMatch.scope,
      sectionPhrase: secMatch.phrase,
      categorySlug: cat?.slug ?? null,
      uploaderHint,
      queryKeywords: norm,
      dateResult,
    };
  }

  if (/برنامه\s*هفتگی|هفته\s*(?:آینده|بعد)\s*چه\s*کلاس|این\s*هفته\s*چند\s*جلسه|برنامه\s*کلاس/.test(norm)) {
    return {
      type: "schedule_week",
      confidence: "high",
      recordType,
      title: "",
      description: null,
      course,
      courseHint,
      professor: profMatch.professor,
      professorHint: profMatch.hint,
      section: secMatch.section,
      sectionScope: secMatch.scope,
      sectionPhrase: secMatch.phrase,
      categorySlug: cat?.slug ?? null,
      uploaderHint,
      queryKeywords: norm,
      wantsCount: /چند\s*جلسه|تعداد/.test(norm),
      dateResult,
    };
  }

  if (/کلاس.*(?:چه روزیه|چه روزی|ساعت چنده|کجاست|کی هست)|چه روزیه/.test(norm)) {
    return {
      type: "schedule_query",
      confidence: "high",
      recordType,
      title: "",
      description: null,
      course,
      courseHint,
      professor: profMatch.professor,
      professorHint: profMatch.hint,
      section: secMatch.section,
      sectionScope: secMatch.scope,
      sectionPhrase: secMatch.phrase,
      categorySlug: cat?.slug ?? null,
      uploaderHint,
      queryKeywords: norm,
      dateResult,
    };
  }

  // 2. Material search queries
  const asksMaterial =
    /(?:جزوه|جزوات|فایل|اسلاید|نمونه سوال|رفرنس|کتاب|دستنویس)/.test(norm) &&
    (isQuestion || /(?:پیدا کن|بده|بفرست|نشون بده|کدومه|کی گذاشت|آپلودشده|اپلود)/.test(norm));

  if (asksMaterial) {
    return {
      type: "material_search",
      confidence: "high",
      recordType,
      title: "",
      description: null,
      course,
      courseHint,
      professor: profMatch.professor,
      professorHint: profMatch.hint,
      section: secMatch.section,
      sectionScope: secMatch.scope,
      sectionPhrase: secMatch.phrase,
      categorySlug: cat?.slug ?? null,
      uploaderHint,
      queryKeywords: norm,
      wantsRecent: /آخرین|اخرین|جدیدترین|اخیر/.test(norm),
      dateResult,
    };
  }

  // 3. Retrieval queries about assignments, announcements, deadlines, professor statements
  if (
    isQuestion &&
    /(?:تکلیف|تکالیف|تمرین|تمرینات|پروژه|ددلاین|مهلت|اطلاعیه|امتحان|امتحانات|کوییز|جلسه قبل|چی گفته|داده بود|آماده کنیم|کارهایی داریم)/.test(norm)
  ) {
    return {
      type: "retrieval_query",
      confidence: "high",
      recordType,
      title: "",
      description: null,
      course,
      courseHint,
      professor: profMatch.professor,
      professorHint: profMatch.hint,
      section: secMatch.section,
      sectionScope: secMatch.scope,
      sectionPhrase: secMatch.phrase,
      categorySlug: cat?.slug ?? null,
      uploaderHint,
      queryKeywords: norm,
      dateResult,
    };
  }

  // 4. Create reminder / assignment from natural language
  const hasReminderVerb = /(?:یادآوری|یاداوری|یادآور|ریمایندر)/.test(norm);
  const hasTaskVerb =
    /(?:تکلیف|تکالیف|تمرین|پروژه|کوییز|امتحان|آزمون|تحویل|ارسال کنیم|ارسال کنید|بفرستید|انجام بدید|استاد.*گفته|دکتر.*گفته|استاد.*گفت|دکتر.*گفت|ددلاین|مهلت)/.test(
      norm,
    );

  if (hasReminderVerb && !hasTaskVerb) {
    return {
      type: "create_reminder",
      confidence: dateResult.found ? "high" : "medium",
      recordType,
      title: cleanTaskTitle(norm, dateResult.matchedPhrase, secMatch.phrase),
      description: norm,
      course,
      courseHint,
      professor: profMatch.professor,
      professorHint: profMatch.hint,
      section: secMatch.section,
      sectionScope: secMatch.scope,
      sectionPhrase: secMatch.phrase,
      categorySlug: null,
      uploaderHint: null,
      queryKeywords: null,
      dateResult,
    };
  }

  if (hasTaskVerb || (hasReminderVerb && hasTaskVerb)) {
    return {
      type: "create_assignment",
      confidence: dateResult.found || course || profMatch.professor ? "high" : "medium",
      recordType,
      title: cleanTaskTitle(norm, dateResult.matchedPhrase, secMatch.phrase),
      description: norm,
      course,
      courseHint,
      professor: profMatch.professor,
      professorHint: profMatch.hint,
      section: secMatch.section,
      sectionScope: secMatch.scope,
      sectionPhrase: secMatch.phrase,
      categorySlug: null,
      uploaderHint: null,
      queryKeywords: null,
      dateResult,
    };
  }

  return {
    type: "unknown",
    confidence: "low",
    recordType,
    title: "",
    description: null,
    course,
    courseHint,
    professor: profMatch.professor,
    professorHint: profMatch.hint,
    section: secMatch.section,
    sectionScope: secMatch.scope,
    sectionPhrase: secMatch.phrase,
    categorySlug: cat?.slug ?? null,
    uploaderHint,
    queryKeywords: norm,
    dateResult,
  };
}
