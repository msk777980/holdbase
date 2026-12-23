import { MATERIAL_CATEGORIES } from "../config/constants";
import type { AcademicSectionRecord, AssignmentRecord, ClassScheduleRecord, CourseRecord } from "../types";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "./api";
import { PERSIAN_WEEKDAYS } from "../lib/jalali";
import { toPersianDigits } from "../lib/sanitize";
import type { AuthContext } from "../services/auth";

export function startMenuKeyboard(auth: AuthContext, botUsername: string | null): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [
    [
      { text: "📅 برنامه کلاسی", callback_data: "nav:sched_menu" },
      { text: "📝 تکالیف و ددلاین‌ها", callback_data: "nav:tasks_menu" },
    ],
    [
      { text: "🔔 یادآورهای من", callback_data: "nav:reminders" },
      { text: "📖 جست‌وجوی جزوات", callback_data: "nav:materials" },
    ],
    [
      { text: "📤 ارسال جزوه", callback_data: "nav:upload_hint" },
      { text: "🎓 درس‌های من", callback_data: "nav:courses" },
    ],
    [
      { text: "⚙️ تنظیمات", callback_data: "nav:settings" },
      { text: "❓ راهنما", callback_data: "nav:help" },
    ],
  ];

  if (!auth.isPrivateChat && botUsername && (!auth.user.private_chat_id || auth.user.dm_blocked === 1)) {
    rows.push([
      {
        text: "📩 فعال‌سازی یادآور خصوصی (پی‌وی)",
        url: `https://t.me/${botUsername}?start=dm`,
      },
    ]);
  }

  if (auth.isAdmin) {
    rows.push([{ text: "🛠 پنل مدیریت", callback_data: "adm:menu" }]);
  }
  return { inline_keyboard: rows };
}

export function sectionOnboardingKeyboard(
  sections: AcademicSectionRecord[],
  isAdmin = false,
): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  for (let i = 0; i < sections.length; i += 2) {
    rows.push(
      sections.slice(i, i + 2).map((s) => ({
        text: `👥 ${s.title}`,
        callback_data: `sec:pick:${s.id}`,
      })),
    );
  }
  if (isAdmin) {
    rows.push([{ text: "🛠 ورود مستقیم به پنل مدیریت", callback_data: "adm:menu" }]);
  }
  return { inline_keyboard: rows };
}

export function scheduleMenuKeyboard(isAdmin: boolean, sections: AcademicSectionRecord[]): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [
    [
      { text: "📅 کلاس‌های امروز", callback_data: "nav:today" },
      { text: "🗓 برنامه فردا", callback_data: "nav:tomorrow" },
    ],
    [
      { text: "📆 برنامه هفتگی", callback_data: "nav:week" },
      { text: "🎓 لیست درس‌ها", callback_data: "nav:courses" },
    ],
  ];
  if (isAdmin && sections.length > 0) {
    const secButtons = sections.map((s) => ({
      text: `📋 برنامه ${s.title}`,
      callback_data: `nav:week_sec:${s.id}`,
    }));
    for (let i = 0; i < secButtons.length; i += 2) {
      rows.push(secButtons.slice(i, i + 2));
    }
    rows.push([{ text: "🌐 نمای کلی همه گروه‌ها", callback_data: "nav:week_all" }]);
  }
  rows.push([{ text: "🔙 بازگشت به منو", callback_data: "nav:home" }]);
  return { inline_keyboard: rows };
}

export function tasksMenuKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "⏳ تکالیف و ددلاین‌ها", callback_data: "nav:deadlines" },
        { text: "➕ ثبت تکلیف جدید", callback_data: "nav:new_task" },
      ],
      [
        { text: "✔️ تکالیف و یادآورهای من", callback_data: "nav:mytasks" },
        { text: "⌛ منقضی‌شده‌ها", callback_data: "nav:expired" },
      ],
      [{ text: "🔙 بازگشت به منو", callback_data: "nav:home" }],
    ],
  };
}

export function settingsMenuKeyboard(auth: AuthContext): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  const canChangeSection =
    auth.isAdmin || (auth.workspace.section_change_locked === 0 && auth.member.section_locked === 0);

  if (canChangeSection) {
    for (let i = 0; i < auth.sections.length; i += 2) {
      rows.push(
        auth.sections.slice(i, i + 2).map((s) => {
          const isCurrent = auth.member.section_id === s.id;
          return {
            text: `${isCurrent ? "✅ " : ""}${s.title}`,
            callback_data: `sec:pick:${s.id}`,
          };
        }),
      );
    }
  }

  if (auth.isPrivateChat || auth.user.private_chat_id) {
    const enabled = auth.user.dm_notifications_enabled === 1 && auth.user.dm_blocked === 0;
    rows.push([
      {
        text: enabled ? "🔕 خاموش کردن یادآور خصوصی" : "🔔 روشن کردن یادآور خصوصی",
        callback_data: "cfg:toggle_dm",
      },
    ]);
  }

  rows.push([{ text: "🔙 بازگشت به منو", callback_data: "nav:home" }]);
  return { inline_keyboard: rows };
}

export function uploadCoursePickerKeyboard(jobId: string, courses: CourseRecord[]): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  for (let i = 0; i < courses.length; i += 2) {
    const chunk = courses.slice(i, i + 2).map((c) => ({
      text: `📘 ${c.title}`,
      callback_data: `up:course:${jobId}:${c.id}`,
    }));
    rows.push(chunk);
  }
  rows.push([
    { text: "📚 عمومی (بدون درس خاص)", callback_data: `up:course:${jobId}:0` },
    { text: "❌ لغو", callback_data: `up:cancel:${jobId}` },
  ]);
  return { inline_keyboard: rows };
}

export function uploadCategoryPickerKeyboard(jobId: string): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  for (let i = 0; i < MATERIAL_CATEGORIES.length; i += 2) {
    const chunk = MATERIAL_CATEGORIES.slice(i, i + 2).map((cat) => ({
      text: cat.labelFa,
      callback_data: `up:cat:${jobId}:${cat.slug}`,
    }));
    rows.push(chunk);
  }
  rows.push([{ text: "❌ لغو", callback_data: `up:cancel:${jobId}` }]);
  return { inline_keyboard: rows };
}

export function coursesOverviewKeyboard(courses: CourseRecord[]): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  for (let i = 0; i < courses.length; i += 2) {
    rows.push(
      courses.slice(i, i + 2).map((c) => ({
        text: `📘 ${c.title}`,
        callback_data: `course:info:${c.id}`,
      })),
    );
  }
  rows.push([{ text: "🔙 بازگشت به منو", callback_data: "nav:home" }]);
  return { inline_keyboard: rows };
}

export function courseDetailKeyboard(courseId: number): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "📁 جزوه‌های این درس", callback_data: `course:mats:${courseId}` },
        { text: "📝 تکالیف این درس", callback_data: `course:tasks:${courseId}` },
      ],
      [
        { text: "🔙 لیست درس‌ها", callback_data: "nav:courses" },
        { text: "🏠 منوی اصلی", callback_data: "nav:home" },
      ],
    ],
  };
}

export function myTasksKeyboard(assignments: AssignmentRecord[]): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  for (const item of assignments.slice(0, 6)) {
    const shortTitle = item.title.length > 20 ? `${item.title.slice(0, 18)}…` : item.title;
    rows.push([
      { text: `✔️ انجام شد: ${shortTitle}`, callback_data: `task:done:${item.id}` },
      { text: "🗑 لغو", callback_data: `task:cancel:${item.id}` },
    ]);
  }
  rows.push([
    { text: "➕ ثبت تکلیف جدید", callback_data: "nav:new_task" },
    { text: "🔙 بازگشت به منو", callback_data: "nav:home" },
  ]);
  return { inline_keyboard: rows };
}

export function uploadOfferKeyboard(jobId: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "📤 ذخیره در مخزن جزوه‌ها", callback_data: `up:start:${jobId}` },
        { text: "🚫 نادیده گرفتن", callback_data: `up:cancel:${jobId}` },
      ],
    ],
  };
}

export function adminMainKeyboard(isPrivateChat: boolean): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [
    [
      { text: "➕ افزودن درس و کلاس", callback_data: "adm:add_course" },
      { text: "📆 ویرایش / حذف برنامه", callback_data: "adm:sched_list" },
    ],
    [
      { text: "🗑 حذف درس", callback_data: "adm:del_course_menu" },
      { text: "🏫 گروه‌های کلاسی", callback_data: "adm:sections" },
    ],
    [
      { text: "👥 اعضا و گروه‌بندی", callback_data: "adm:members" },
      { text: "🔔 تنظیمات یادآور", callback_data: "adm:class_rem_menu" },
    ],
    [
      { text: "🌍 منطقه زمانی و قوانین", callback_data: "adm:tz_menu" },
      { text: "📊 آمار سیستم", callback_data: "adm:stats" },
    ],
  ];
  if (!isPrivateChat) {
    rows.push([{ text: "🔗 اتصال این گروه تلگرام به گروه کلاسی", callback_data: "adm:group_link_menu" }]);
  }
  rows.push([{ text: "🏠 منوی اصلی", callback_data: "nav:home" }]);
  return { inline_keyboard: rows };
}

export function adminScheduleListKeyboard(schedules: ClassScheduleRecord[]): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  for (const s of schedules.slice(0, 12)) {
    const secLabel = s.section_title ?? "مشترک";
    rows.push([
      {
        text: `✏️ ${s.course_title ?? "درس"} (${secLabel} • ${PERSIAN_WEEKDAYS[s.weekday]} ${toPersianDigits(s.start_time)})`,
        callback_data: `adm:sched_edit:${s.id}`,
      },
    ]);
  }
  rows.push([
    { text: "➕ افزودن درس/کلاس جدید", callback_data: "adm:add_course" },
    { text: "🔙 پنل مدیریت", callback_data: "adm:menu" },
  ]);
  return { inline_keyboard: rows };
}
