# گزارش توسعه و ممیزی (Development Log)

## ۱. ممیزی اولیه (Pre-Implementation Audit)

- **محیط کاری محلی:** پوشه پروژه در ابتدا کاملاً خالی بود. Node.js `v24.22.2` و npm `11.19.1` و Git `2.54.0` در دسترس بودند.
- **زیرساخت Cloudflare (اکانت `ae982c2d1f2c95f39c74ce5e78ddf5a5`):**
  - پروژه Pages موجود (`golden-grove-5632-f6322f8f`) متصل به D1 `amber-otter-13d6-db` و KV شناسایی شد و **بدون هیچ تغییری دست‌نخورده باقی ماند**.
  - دیتابیس D1 جدید و اختصاصی `study-assistant-db` (`5e3b81ce-6731-452e-9e32-9bccead423b9`) در منطقه `WEUR` ایجاد شد.
- **زیرساخت GitHub:**
  - با بررسی PAT ارائه‌شده مشخص شد توکن متعلق به حساب `msk777980` با دسترسی مستقیم به مخزن خالی `msk777980/holdbase` است.
  - مخزن `msk777980/holdbase` به عنوان مخزن اصلی کد، ورک‌فلو و پوشه `materials/` انتخاب شد.
- **نکته شبکه محلی:** دسترسی مستقیم به `api.telegram.org` از ماشین ویندوزی محلی مسدود بود؛ بنابراین ارتباط با Telegram Bot API از طریق Cloudflare Workers و GitHub Actions انجام و تایید می‌شود.

## ۲. کارهای تکمیل‌شده در مرحله پیاده‌سازی

- [x] طراحی و پیاده‌سازی اسکیمای نرمال‌شده D1 با ۱۵ جدول و ایندکس‌ها (`migrations/0001_initial_schema.sql`)
- [x] پیاده‌سازی تقویم دقیق شمسی/میلادی (جلالی)، منطقه زمانی IANA (`Asia/Tehran`) و شمارش معکوس فارسی (`src/lib/jalali.ts`)
- [x] پیاده‌سازی موتور پردازش زبان طبیعی فارسی با تشخیص تاریخ مبهم و مغایرت روز هفته (`src/nlp/persian-parser.ts`) و ماژول اختیاری Workers AI (`src/nlp/ai-assistant.ts`)
- [x] پیاده‌سازی موتور یادآوری خودکار ۷۲ و ۲۴ ساعته + یادآور کلاس + قفل هم‌زمانی + تلاش مجدد با Exponential Backoff (`src/services/reminder-engine.ts`)
- [x] پیاده‌سازی مدیریت برنامه هفتگی، دروس، اساتید، دسترسی مبتنی بر شناسه عددی و دستورات `/admin` و `/setup`
- [x] پیاده‌سازی پایپ‌لاین آپلود بدون انتقال بایت فایل از Cloudflare: ارسال متادیتای `repository_dispatch` (`src/services/github-dispatch.ts`) -> دانلود/اعتبارسنجی/SHA-256/کامیت در GitHub Actions (`.github/scripts/process-upload.mjs`) -> کال‌بک HMAC-SHA256 به D1 (`src/services/upload-callback.ts`)
- [x] نوشتن ۲۸ تست واحد و Runtime درون `workerd` با `@cloudflare/vitest-plugin` و پاس شدن کامل همه تست‌ها (`npm test`)

## ۳. وضعیت استقرار و تست‌های نهایی (در حال تکمیل)

- نتایج مهاجرت D1، استقرار Worker، تنظیم سکرت‌ها، ثبت وب‌هوک تلگرام، تست واقعی GitHub Actions و بررسی نهایی بلافاصله پس از اجرا در این بخش ثبت می‌شوند.
