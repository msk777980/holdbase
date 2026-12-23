import { MATERIAL_CATEGORIES } from "../config/constants";
import type { AssignmentRecord, CourseRecord } from "../types";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "./api";

export function startMenuKeyboard(isAdmin: boolean): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [
    [
      { text: "📅 برنامه امروز", callback_data: "nav:today" },
      { text: "🗓 برنامه فردا", callback_data: "nav:tomorrow" },
    ],
    [
      { text: "📆 برنامه هفتگی", callback_data: "nav:week" },
      { text: "⏳ ددلاین‌ها", callback_data: "nav:deadlines" },
    ],
    [
      { text: "📚 درس‌ها", callback_data: "nav:courses" },
      { text: "📁 جزوه‌ها", callback_data: "nav:materials" },
    ],
    [
      { text: "✅ تکالیف من", callback_data: "nav:mytasks" },
      { text: "❓ راهنما", callback_data: "nav:help" },
    ],
  ];
  if (isAdmin) {
    rows.push([{ text: "⚙️ پنل مدیریت", callback_data: "adm:menu" }]);
  }
  return { inline_keyboard: rows };
}

export function confirmDraftKeyboard(draftToken: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "✅ تایید و ثبت", callback_data: `draft:confirm:${draftToken}` },
        { text: "❌ انصراف", callback_data: `draft:cancel:${draftToken}` },
      ],
      [
        { text: "⏰ پیش‌فرض (۷۲ و ۲۴ ساعت)", callback_data: `draft:off:${draftToken}:4320,1440` },
        { text: "⏰ + ۲ ساعت قبل", callback_data: `draft:off:${draftToken}:4320,1440,120` },
      ],
    ],
  };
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
  return { inline_keyboard: rows };
}

export function courseDetailKeyboard(courseId: number): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "📁 جزوه‌های این درس", callback_data: `course:mats:${courseId}` },
        { text: "📝 تکالیف این درس", callback_data: `course:tasks:${courseId}` },
      ],
      [{ text: "🔙 لیست درس‌ها", callback_data: "nav:courses" }],
    ],
  };
}

export function myTasksKeyboard(assignments: AssignmentRecord[]): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  for (const item of assignments.slice(0, 6)) {
    const shortTitle = item.title.length > 22 ? `${item.title.slice(0, 20)}…` : item.title;
    rows.push([
      { text: `✔️ انجام شد: ${shortTitle}`, callback_data: `task:done:${item.id}` },
      { text: "🗑 لغو", callback_data: `task:cancel:${item.id}` },
    ]);
  }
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

export function adminMainKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "➕ افزودن درس", callback_data: "adm:add_course" },
        { text: "📅 افزودن برنامه کلاسی", callback_data: "adm:add_schedule" },
      ],
      [
        { text: "🗑 حذف برنامه کلاسی", callback_data: "adm:del_schedule_menu" },
        { text: "🗑 حذف درس", callback_data: "adm:del_course_menu" },
      ],
      [
        { text: "🕒 تنظیم یادآور کلاس", callback_data: "adm:class_rem_menu" },
        { text: "🌍 منطقه زمانی گروه", callback_data: "adm:tz_menu" },
      ],
      [
        { text: "👥 همگام‌سازی ادمین‌ها", callback_data: "adm:sync_admins" },
        { text: "📊 آمار پایگاه داده", callback_data: "adm:stats" },
      ],
    ],
  };
}
