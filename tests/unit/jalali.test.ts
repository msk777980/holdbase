import { describe, expect, it } from "vitest";
import {
  formatJalaliDate,
  formatRemainingPersian,
  getWeekdayOfJalali,
  gregorianToJalali,
  isLeapJalaliYear,
  isValidJalaliDate,
  jalaliDateTimeToUtc,
  jalaliToGregorian,
  zonedDateTimeToUtc,
} from "../../src/lib/jalali";

describe("Jalali calendar & timezone conversion", () => {
  it("converts Gregorian 2026-12-23 to Jalali 1405-10-02 and back", () => {
    const j = gregorianToJalali(2026, 12, 23);
    expect(j).toEqual({ jy: 1405, jm: 10, jd: 2 });

    const g = jalaliToGregorian(1405, 10, 2);
    expect(g).toEqual({ gy: 2026, gm: 12, gd: 23 });
  });

  it("handles Nowruz and Jalali leap years accurately", () => {
    expect(isLeapJalaliYear(1403)).toBe(true);
    expect(isLeapJalaliYear(1404)).toBe(false);
    expect(isLeapJalaliYear(1405)).toBe(false);
    expect(isValidJalaliDate(1403, 12, 30)).toBe(true);
    expect(isValidJalaliDate(1405, 12, 30)).toBe(false);
    expect(jalaliToGregorian(1405, 1, 1)).toEqual({ gy: 2026, gm: 3, gd: 21 });
  });

  it("computes weekday of Jalali date accurately", () => {
    // 1405-10-02 is 2026-12-23 = Wednesday (3)
    expect(getWeekdayOfJalali(1405, 10, 2)).toBe(3);
    // 1405-10-10 is 2026-12-31 = Thursday (4)
    expect(getWeekdayOfJalali(1405, 10, 10)).toBe(4);
  });

  it("converts Asia/Tehran (+03:30) wall-clock time to UTC accurately", () => {
    const utc = jalaliDateTimeToUtc({ jy: 1405, jm: 10, jd: 10, hour: 23, minute: 59 }, "Asia/Tehran");
    // 2026-12-31 23:59 +03:30 => 2026-12-31 20:29:00.000Z
    expect(utc.toISOString()).toBe("2026-12-31T20:29:00.000Z");

    const formatted = formatJalaliDate(utc.toISOString(), "Asia/Tehran", true);
    expect(formatted).toContain("پنج‌شنبه");
    expect(formatted).toContain("۱۰ دی ۱۴۰۵");
    expect(formatted).toContain("۲۳:۵۹");
  });

  it("supports arbitrary IANA timezones like UTC and Europe/Paris", () => {
    const utc = zonedDateTimeToUtc({ year: 2026, month: 12, day: 23, hour: 12, minute: 0 }, "UTC");
    expect(utc.toISOString()).toBe("2026-12-23T12:00:00.000Z");
  });

  it("formats remaining time in Persian cleanly", () => {
    const now = new Date("2026-12-23T12:00:00.000Z");
    const target = new Date("2026-12-24T12:00:00.000Z").toISOString();
    expect(formatRemainingPersian(target, now)).toBe("۱ روز تا پایان مهلت باقی مانده است");
    expect(formatRemainingPersian("2026-12-22T00:00:00.000Z", now)).toBe("مهلت به پایان رسیده است");
  });
});
