import { normalizePersianText, toPersianDigits } from "./sanitize";

export interface JalaliDate {
  jy: number;
  jm: number;
  jd: number;
}

export interface GregorianDate {
  gy: number;
  gm: number;
  gd: number;
}

export interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday .. 6 = Saturday
}

export const PERSIAN_MONTH_NAMES = [
  "",
  "فروردین",
  "اردیبهشت",
  "خرداد",
  "تیر",
  "مرداد",
  "شهریور",
  "مهر",
  "آبان",
  "آذر",
  "دی",
  "بهمن",
  "اسفند",
] as const;

export const PERSIAN_WEEKDAYS = [
  "یکشنبه",   // 0 (JS Sunday)
  "دوشنبه",   // 1
  "سه‌شنبه",  // 2
  "چهارشنبه", // 3
  "پنج‌شنبه", // 4
  "جمعه",     // 5
  "شنبه",     // 6 (JS Saturday)
] as const;

/**
 * Display order in Iranian academic week: Saturday (6) through Friday (5).
 */
export const IRANIAN_WEEKDAY_ORDER = [6, 0, 1, 2, 3, 4, 5] as const;

const JALALI_MONTH_ALIASES: Record<string, number> = {
  فروردین: 1,
  اردیبهشت: 2,
  خرداد: 3,
  تیر: 4,
  مرداد: 5,
  امرداد: 5,
  شهریور: 6,
  مهر: 7,
  آبان: 8,
  ابان: 8,
  آذر: 9,
  اذر: 9,
  دی: 10,
  بهمن: 11,
  اسفند: 12,
};

const WEEKDAY_ALIASES: Array<[string, number]> = [
  ["پنج شنبه", 4],
  ["پنجشنبه", 4],
  ["چهار شنبه", 3],
  ["چهارشنبه", 3],
  ["سه شنبه", 2],
  ["دو شنبه", 1],
  ["یک شنبه", 0],
  ["دوشنبه", 1],
  ["یکشنبه", 0],
  ["جمعه", 5],
  ["شنبه", 6],
];

function div(a: number, b: number): number {
  return Math.trunc(a / b);
}

function mod(a: number, b: number): number {
  return a - Math.trunc(a / b) * b;
}

/**
 * Jalaali-JS (Kazem / Borkowski) exact algorithm for Gregorian <-> Jalali conversion.
 */
function jalCal(jy: number): { leap: number; gy: number; march: number } {
  const breaks = [
    -61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210, 1635, 2060, 2097,
    2192, 2262, 2324, 2394, 2456, 3178,
  ];
  const bl = breaks.length;
  const gy = jy + 621;
  let leapJ = -14;
  let jp = breaks[0];
  let jm = 0;
  let jump = 0;

  for (let i = 1; i < bl; i++) {
    jm = breaks[i];
    jump = jm - jp;
    if (jy < jm) break;
    leapJ = leapJ + div(jump, 33) * 8 + div(mod(jump, 33), 4);
    jp = jm;
  }

  let n = jy - jp;
  leapJ = leapJ + div(n, 33) * 8 + div(mod(n, 33) + 3, 4);
  if (mod(jump, 33) === 4 && jump - n === 4) {
    leapJ += 1;
  }

  const leapG = div(gy, 4) - div((div(gy, 100) + 1) * 3, 4) - 150;
  const march = 20 + leapJ - leapG;

  if (jump - n < 6) {
    n = n - jump + div(jump + 4, 33) * 33;
  }
  let leap = mod(mod(n + 1, 33) - 1, 4);
  if (leap === -1) leap = 4;

  return { leap, gy, march };
}

function g2d(gy: number, gm: number, gd: number): number {
  let d =
    div((gy + div(gm - 8, 6) + 100100) * 1461, 4) +
    div(153 * mod(gm + 9, 12) + 2, 5) +
    gd -
    34840408;
  d = d - div(div(gy + 100100 + div(gm - 8, 6), 100) * 3, 4) + 752;
  return d;
}

function d2g(jdn: number): GregorianDate {
  let j = 4 * jdn + 139361631;
  j = j + div(div(4 * jdn + 183187720, 146097) * 3, 4) * 4 - 3908;
  const i = div(mod(j, 1461), 4) * 5 + 308;
  const gd = div(mod(i, 153), 5) + 1;
  const gm = mod(div(i, 153), 12) + 1;
  const gy = div(j, 1461) - 100100 + div(8 - gm, 6);
  return { gy, gm, gd };
}

function j2d(jy: number, jm: number, jd: number): number {
  const r = jalCal(jy);
  return g2d(r.gy, 3, r.march) + (jm - 1) * 31 - div(jm, 7) * (jm - 7) + jd - 1;
}

function d2j(jdn: number): JalaliDate {
  const gy = d2g(jdn).gy;
  let jy = gy - 621;
  const r = jalCal(jy);
  const jdn1f = g2d(gy, 3, r.march);
  let k = jdn - jdn1f;
  let jm = 0;
  let jd = 0;

  if (k >= 0) {
    if (k <= 185) {
      jm = 1 + div(k, 31);
      jd = mod(k, 31) + 1;
      return { jy, jm, jd };
    }
    k -= 186;
  } else {
    jy -= 1;
    k += 179;
    if (r.leap === 1) k += 1;
  }
  jm = 7 + div(k, 30);
  jd = mod(k, 30) + 1;
  return { jy, jm, jd };
}

export function isLeapJalaliYear(jy: number): boolean {
  return jalCal(jy).leap === 0;
}

export function jalaliMonthLength(jy: number, jm: number): number {
  if (jm <= 6) return 31;
  if (jm <= 11) return 30;
  return isLeapJalaliYear(jy) ? 30 : 29;
}

export function isValidJalaliDate(jy: number, jm: number, jd: number): boolean {
  return jy >= 1300 && jy <= 1500 && jm >= 1 && jm <= 12 && jd >= 1 && jd <= jalaliMonthLength(jy, jm);
}

export function gregorianToJalali(gy: number, gm: number, gd: number): JalaliDate {
  return d2j(g2d(gy, gm, gd));
}

export function jalaliToGregorian(jy: number, jm: number, jd: number): GregorianDate {
  return d2g(j2d(jy, jm, jd));
}

export function getZonedParts(date: Date, timeZone: string): ZonedDateTimeParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") map[part.type] = part.value;
  }

  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };

  let hour = Number.parseInt(map.hour ?? "0", 10);
  if (hour === 24) hour = 0;

  return {
    year: Number.parseInt(map.year ?? "1970", 10),
    month: Number.parseInt(map.month ?? "1", 10),
    day: Number.parseInt(map.day ?? "1", 10),
    hour,
    minute: Number.parseInt(map.minute ?? "0", 10),
    second: Number.parseInt(map.second ?? "0", 10),
    weekday: weekdayMap[map.weekday ?? "Sun"] ?? 0,
  };
}

/**
 * Convert a local wall-clock date/time in an IANA timezone to a UTC Date.
 */
export function zonedDateTimeToUtc(
  params: {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second?: number;
  },
  timeZone: string,
): Date {
  const targetAsUtc = Date.UTC(
    params.year,
    params.month - 1,
    params.day,
    params.hour,
    params.minute,
    params.second ?? 0,
    0,
  );

  // Two-pass fixed-point offset resolution handles DST transitions cleanly
  let guess = targetAsUtc;
  for (let i = 0; i < 3; i++) {
    const zoned = getZonedParts(new Date(guess), timeZone);
    const zonedAsUtc = Date.UTC(
      zoned.year,
      zoned.month - 1,
      zoned.day,
      zoned.hour,
      zoned.minute,
      zoned.second,
      0,
    );
    const diff = targetAsUtc - zonedAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

export function jalaliDateTimeToUtc(
  params: { jy: number; jm: number; jd: number; hour: number; minute: number },
  timeZone: string,
): Date {
  const g = jalaliToGregorian(params.jy, params.jm, params.jd);
  return zonedDateTimeToUtc(
    {
      year: g.gy,
      month: g.gm,
      day: g.gd,
      hour: params.hour,
      minute: params.minute,
      second: 0,
    },
    timeZone,
  );
}

export function addDaysGregorian(gy: number, gm: number, gd: number, deltaDays: number): GregorianDate {
  const dt = new Date(Date.UTC(gy, gm - 1, gd + deltaDays));
  return {
    gy: dt.getUTCFullYear(),
    gm: dt.getUTCMonth() + 1,
    gd: dt.getUTCDate(),
  };
}

export function getWeekdayOfGregorian(gy: number, gm: number, gd: number): number {
  return new Date(Date.UTC(gy, gm - 1, gd)).getUTCDay();
}

export function getWeekdayOfJalali(jy: number, jm: number, jd: number): number {
  const g = jalaliToGregorian(jy, jm, jd);
  return getWeekdayOfGregorian(g.gy, g.gm, g.gd);
}

export function formatJalaliDate(isoUtc: string, timeZone = "Asia/Tehran", includeTime = true): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return isoUtc;
  const parts = getZonedParts(date, timeZone);
  const j = gregorianToJalali(parts.year, parts.month, parts.day);
  const weekdayFa = PERSIAN_WEEKDAYS[parts.weekday] ?? "";
  const monthFa = PERSIAN_MONTH_NAMES[j.jm] ?? "";
  const base = `${weekdayFa} ${toPersianDigits(j.jd)} ${monthFa} ${toPersianDigits(j.jy)}`;
  if (!includeTime) return base;
  const hh = String(parts.hour).padStart(2, "0");
  const mm = String(parts.minute).padStart(2, "0");
  return `${base}، ساعت ${toPersianDigits(`${hh}:${mm}`)}`;
}

export function formatShortJalaliDate(isoUtc: string, timeZone = "Asia/Tehran"): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return isoUtc;
  const parts = getZonedParts(date, timeZone);
  const j = gregorianToJalali(parts.year, parts.month, parts.day);
  return `${j.jy}-${String(j.jm).padStart(2, "0")}-${String(j.jd).padStart(2, "0")}`;
}

export function formatRemainingPersian(targetIsoUtc: string, now = new Date()): string {
  const diffMs = new Date(targetIsoUtc).getTime() - now.getTime();
  if (diffMs <= 0) return "مهلت به پایان رسیده است";

  const totalMinutes = Math.round(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;

  const chunks: string[] = [];
  if (days > 0) chunks.push(`${toPersianDigits(days)} روز`);
  if (hours > 0) chunks.push(`${toPersianDigits(hours)} ساعت`);
  if (days === 0 && minutes > 0) chunks.push(`${toPersianDigits(minutes)} دقیقه`);

  if (chunks.length === 0) return "کمتر از یک دقیقه باقی مانده است";
  return `${chunks.join(" و ")} تا پایان مهلت باقی مانده است`;
}

export function parseWeekdayName(token: string): number | null {
  const norm = normalizePersianText(token);
  for (const [k, v] of WEEKDAY_ALIASES) {
    if (norm === k) return v;
  }
  for (const [k, v] of WEEKDAY_ALIASES) {
    if (norm.includes(k)) return v;
  }
  return null;
}

export function parseJalaliMonthName(token: string): number | null {
  const norm = normalizePersianText(token);
  return JALALI_MONTH_ALIASES[norm] ?? null;
}

export function isValidIanaTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function getZonedDateKey(date: Date, timeZone: string): string {
  const p = getZonedParts(date, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}
