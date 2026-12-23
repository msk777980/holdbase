import { describe, expect, it } from "vitest";
import { detectSectionReference, parsePersianDateTime, parsePersianIntent } from "../../src/nlp/persian-parser";
import type { AcademicSectionRecord, CourseRecord, ProfessorRecord } from "../../src/types";

const mockSections: AcademicSectionRecord[] = [
  {
    id: 1,
    workspace_id: 1,
    code: "section_1",
    title: "گروه ۱",
    sort_order: 1,
    telegram_chat_id: null,
    is_active: 1,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
  },
  {
    id: 2,
    workspace_id: 1,
    code: "section_2",
    title: "گروه ۲",
    sort_order: 2,
    telegram_chat_id: null,
    is_active: 1,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
  },
];

const mockCourses: CourseRecord[] = [
  {
    id: 1,
    workspace_id: 1,
    chat_id: -1001,
    section_id: null,
    code: "FR101",
    slug: "basic-text",
    title: "متن پایه",
    normalized_title: "متن پایه",
    aliases_json: JSON.stringify(["متن", "فرانسه"]),
    professor_id: 10,
    professor_name: "دکتر احمدی",
    notes: null,
    is_active: 1,
    created_by: 1,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
  },
  {
    id: 2,
    workspace_id: 1,
    chat_id: -1001,
    section_id: null,
    code: "FR102",
    slug: "grammar",
    title: "گرامر",
    normalized_title: "گرامر",
    aliases_json: JSON.stringify(["دستور زبان"]),
    professor_id: 11,
    professor_name: "استاد رضایی",
    notes: null,
    is_active: 1,
    created_by: 1,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
  },
];

const mockProfessors: ProfessorRecord[] = [
  {
    id: 10,
    workspace_id: 1,
    chat_id: -1001,
    name: "دکتر احمدی",
    normalized_name: "احمدی",
    aliases_json: JSON.stringify(["احمدی"]),
    contact_info: null,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
  },
];

// Fixed reference: 2026-12-23T12:00:00+03:30 (1405-10-02, Wednesday)
const fixedNow = new Date("2026-12-23T08:30:00.000Z");

describe("Persian NL & Jalali Date Parser", () => {
  it("flags ambiguous 'تا هفته آینده' for confirmation instead of silently guessing", () => {
    const parsed = parsePersianIntent(
      "استاد احمدی گفته تمرین صفحه ۲۵ رو تا هفته آینده تحویل بدید.",
      { courses: mockCourses, professors: mockProfessors, timeZone: "Asia/Tehran", now: fixedNow },
    );

    expect(parsed.type).toBe("create_assignment");
    expect(parsed.professor?.id).toBe(10);
    expect(parsed.title).toContain("تمرین صفحه 25");
    expect(parsed.dateResult.found).toBe(true);
    expect(parsed.dateResult.ambiguous).toBe(true);
    expect(parsed.dateResult.dueAtUtc).toBe("2026-12-30T20:29:00.000Z");
  });

  it("detects weekday vs Jalali date mismatch ('شنبه ۱۰ دی' when ۱۰ دی 1405 is پنج‌شنبه)", () => {
    const dateRes = parsePersianDateTime("تا شنبه ۱۰ دی ارسال کنیم", "Asia/Tehran", fixedNow);
    expect(dateRes.found).toBe(true);
    expect(dateRes.ambiguous).toBe(true);
    expect(dateRes.reasonFa).toContain("پنج‌شنبه");
  });

  it("parses exact matching weekday + Jalali date + time accurately", () => {
    const dateRes = parsePersianDateTime("تا پنج‌شنبه ۱۰ دی ساعت ۱۸:۳۰ ارسال کنیم", "Asia/Tehran", fixedNow);
    expect(dateRes.found).toBe(true);
    expect(dateRes.ambiguous).toBe(false);
    expect(dateRes.hasExplicitTime).toBe(true);
    // 1405-10-10 18:30 +03:30 = 2026-12-31T15:00:00.000Z
    expect(dateRes.dueAtUtc).toBe("2026-12-31T15:00:00.000Z");
  });

  it("parses Persian retrieval, schedule, and material queries", () => {
    const q1 = parsePersianIntent("تکلیف درس متن پایه چی بود؟", {
      courses: mockCourses,
      professors: mockProfessors,
      now: fixedNow,
    });
    expect(q1.type).toBe("retrieval_query");
    expect(q1.course?.id).toBe(1);

    const q2 = parsePersianIntent("امروز چه کلاس‌هایی داریم؟", {
      courses: mockCourses,
      professors: mockProfessors,
      now: fixedNow,
    });
    expect(q2.type).toBe("schedule_today");

    const q3 = parsePersianIntent("جزوه گرامر رو برام پیدا کن.", {
      courses: mockCourses,
      professors: mockProfessors,
      now: fixedNow,
    });
    expect(q3.type).toBe("material_search");
    expect(q3.course?.id).toBe(2);
    expect(q3.categorySlug).toBe("notes");

    const q4 = parsePersianIntent("جزوه‌ای که محمد فرستاده کدومه؟", {
      courses: mockCourses,
      professors: mockProfessors,
      now: fixedNow,
    });
    expect(q4.type).toBe("material_search");
    expect(q4.uploaderHint).toBe("محمد");

    const q5 = parsePersianIntent("تکالیف ما چیه؟", {
      courses: mockCourses,
      professors: mockProfessors,
      sections: mockSections,
      now: fixedNow,
    });
    expect(q5.type).toBe("retrieval_query");

    const q6 = parsePersianIntent("می‌خوام درس جدید اضافه کنم", {
      courses: mockCourses,
      professors: mockProfessors,
      sections: mockSections,
      now: fixedNow,
    });
    expect(q6.type).toBe("create_course_wizard");
  });

  it("detects Group 1, Group 2, and shared section references accurately", () => {
    const s1 = detectSectionReference("برای گروه ۱ تمرین صفحه ۱۰", mockSections);
    expect(s1.scope).toBe("section");
    expect(s1.section?.code).toBe("section_1");

    const s2 = detectSectionReference("درس متن پایه گروه ۲", mockSections);
    expect(s2.scope).toBe("section");
    expect(s2.section?.code).toBe("section_2");

    const shared = detectSectionReference("برای هر دو گروه امتحان میان‌ترم", mockSections);
    expect(shared.scope).toBe("shared");
    expect(shared.section).toBeNull();
  });
});
