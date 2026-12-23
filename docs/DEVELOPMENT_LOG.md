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
- [x] نوشتن ۲۹ تست واحد و Runtime درون `workerd` با `@cloudflare/vitest-plugin` و پاس شدن کامل همه تست‌ها (`npm test` — ۸ فایل تست، ۲۹ تست موفق)

## ۳. وضعیت استقرار و تست‌های نهایی

### موارد مستقر و تأییدشده (Verified)

- **بررسی و تست‌های محلی (پس از همگام‌سازی نهایی `compatibility_date: "2026-12-17"`):**
  - `npm run types` (`wrangler types`)، `npm run typecheck` (`tsc --noEmit`) و `npm run build:dry-run` (`241.34 KiB / gzip: 47.44 KiB`) بدون خطا اجرا شدند.
  - `npm test` (`vitest run` v5.1.2 درون `@cloudflare/vitest-plugin` / `workerd`): هر ۸ فایل تست و هر ۲۹ تست با موفقیت پاس شدند.
  - اسکن محرمانگی کل مخزن (`src/`, `migrations/`, `tests/`, `docs/`, `.github/`, `materials/`): `0` مورد افشای کلید یا سکرت.
- **دیتابیس Cloudflare D1 (`study-assistant-db` — `5e3b81ce-6731-452e-9e32-9bccead423b9`، منطقه `WEUR`):**
  - مهاجرت `0001_initial_schema.sql` با موفقیت ثبت شده است (`applied_at: 2026-12-23 17:44:17`).
  - وجود جداول کاربردی و ایندکس‌ها در اجرای مستقیم کوئری SQL تأیید شد (۱۵ جدول اصلی برنامه به همراه `d1_migrations`، `_cf_KV` و `sqlite_sequence`، و ۱۷ ایندکس سفارشی؛ تعداد ردیف‌ها پیش از راه‌اندازی گروه برابر `0` است).
- **Cloudflare Worker (`study-assistant-bot`) و Cron Trigger:**
  - نسخه فعال (`version_id`: `74c47b2f-fbfa-49cf-87b8-1ff6c47906b6`، `etag`: `c8657dd48d5116301ab2a63d3c4ce3a131edf2b66887fcc83f8db2f617731d51`، `compatibility_date`: `2026-12-17`، فلگ `nodejs_compat`) با بایندینگ‌های `DB` و `AI`، هشت متغیر محیطی، چهار سکرت رمزگذاری‌شده (`TELEGRAM_BOT_TOKEN`، `TELEGRAM_WEBHOOK_SECRET`، `GITHUB_DISPATCH_TOKEN`، `UPLOAD_CALLBACK_SECRET`) و کران `* * * * *` مستقر است.
  - اجرای واقعی Cron Trigger در محیط تولید Cloudflare Workers Observability تأیید شد (`outcome: "ok"`، ثبت پیام `"Scheduled reminder sweep completed"` هر دقیقه با زمان CPU بین ۳ تا ۸ میلی‌ثانیه و اجرای کوئری روی D1 در `WEUR` / `AMS`).
- **مخزن و پایپ‌لاین GitHub Actions (`msk777980/holdbase`):**
  - سکرت‌های `TELEGRAM_BOT_TOKEN` و `UPLOAD_CALLBACK_SECRET` در مخزن `msk777980/holdbase` ثبت شده‌اند.
  - از طریق رانر GitHub Actions (`ubuntu-26.04`)، متد `getMe` تلگرام ربات `@lazygoombabot` (شناسه `8905822976`) را تأیید کرد و وضعیت فعلی وب‌هوک خالی است (`url: ""`، `pending_update_count: 0`).
  - تست کنترل‌شده `repository_dispatch` (`event_type: "telegram_material_upload"`) روی ورک‌فلو `.github/workflows/upload-material.yml` (اجرای `51407656733`) با کد `204` ارسال شد، ورک‌فلو روی Node `22.24.0` اجرا گردید، اسکریپت `.github/scripts/process-upload.mjs` با توکن واقعی ربات به `api.telegram.org/bot.../getFile` متصل شد و روی `file_id` مصنوعی با خطای کنترل‌شده `Telegram getFile failed: Bad Request: invalid file_id` بدون ایجاد تغییر یا فایل جعلی در `materials/` متوقف شد.

### مانع خارجی کشف‌شده در لایه مسیریابی HTTP روی `workers.dev`

- در تست‌های HTTP از رانر GitHub Actions علیه `https://study-assistant-bot.mrmki1200-pl-me.workers.dev/health` (اجراهای `51406389145` با `cf-ray: a6e96950fd19f042-DFW` و `51407213539` با `cf-ray: a6e96f4b59ce45e0-DFW`) و آدرس پیش‌نمایش نسخه (`74c47b2f-study-assistant-bot.mrmki1200-pl-me.workers.dev/health`، `cf-ray: a6e96d65f8471705-EWR`) پاسخ `HTTP/2 500` با بدنه `error code: 1101` دریافت شد.
- برای تفکیک قطعی علت، دو تست کنترل‌شده انجام شد:
  1. درخواست به دامنه ناموجود `https://nonexistent-check-404.mrmki1200-pl-me.workers.dev/` پاسخ طبیعی `HTTP/2 404` با `error code: 1042` (`cf-ray: a6e96d669839177e-IAD`) برگرداند (یعنی DNS و مسیریابی پایه زیردامنه فعال است).
  2. استقرار یک Worker موقت تک‌خطی و کاملاً خالی (`diag-hello-check` با یک `return new Response("OK-DIAG")` و بدون هیچ بایندینگی) نیز فوراً `HTTP/2 500` و `error code: 1101` (`cf-ray: a6e96f4a8b5d71f9-DFW`) داد و در Workers Observability **صفر** رویداد `fetch` ثبت شد، در حالی که GraphQL `workersInvocationsAdaptive` مقدار `scriptName: "__unknown__"` و `status: "scriptThrewException"` را ثبت کرد (سپس Worker موقت `diag-hello-check` حذف شد).
- **نتیجه‌گیری فنی:** خطای `1101` روی درخواست‌های HTTP از سطح پلتفرم/اکانت Cloudflare پیش از اجرای کد جاوااسکریپت رخ می‌دهد (در حالی که همان Worker در `scheduled` Cron با `outcome: "ok"` بدون مشکل اجرا می‌شود). به همین دلیل، وب‌هوک تلگرام عمداً روی نشانی دچار خطای `500` قفل نشد تا آپدیت‌های گروه از دست نروند.

### مراحل تکمیل نهایی توسط مالک اکانت

1. **رفع خطای `1101` در لایه HTTP Cloudflare:** ثبت تیکت پشتیبانی Cloudflare با کدهای `cf-ray` بالا (`scriptName: __unknown__` و خطای `1101` حتی روی اسکریپت Hello World)، یا اتصال یک Custom Domain روی دامنه شخصی در Cloudflare، یا استقرار Worker روی یک اکانت جدید/بدون محدودیت Cloudflare (با همین مخزن و ران کردن `npm run db:migrate:remote` و `npx wrangler deploy`).
2. **ثبت خودکار وب‌هوک و دستورات تلگرام:** پس از آنکه آدرس Worker روی `/health` پاسخ `200` بدهد، ورک‌فلو `.github/workflows/verify-and-register.yml` را با `worker_url` سالم اجرا کنید تا وب‌هوک (`TELEGRAM_WEBHOOK_SECRET`) و منوی دستورات فارسی در تلگرام ثبت شوند.
3. **راه‌اندازی گروه و چرخش کلیدها (امنیت):** در گروه دانشگاه دستور `/setup` را اجرا کنید، تنظیم Privacy Mode ربات (`@BotFather` -> `/setprivacy` -> `Disable` در صورت نیاز به خواندن پیام‌های عادی بدون ریپلای/منشن) را در نظر بگیرید، و حتماً توکن ربات تلگرام و PAT گیت‌هاب را پس از پایان این گفتگو **Rotate / Revoke** کرده و مقادیر جدید را در Secrets کلادفلر و گیت‌هاب قرار دهید.
