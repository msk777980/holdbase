# گزارش توسعه و ممیزی (Development Log)

## ۱. ممیزی اولیه (Pre-Implementation Audit)

- **محیط کاری محلی:** پوشه پروژه در ابتدا کاملاً خالی بود. Node.js `v24.22.2` و npm `11.19.1` و Git `2.54.0` در دسترس بودند.
- **زیرساخت Cloudflare (اکانت فعال تولید `1f6636976516d45c5c6e7aaa396fe736` — `mrmki1300`):**
  - انتقال به اکانت سالم پس از شناسایی محدودیت HTTP `Error 1101` (`scriptName: __unknown__`) در لایه `workers.dev` اکانت قبلی (`ae982c2d1f2c95f39c74ce5e78ddf5a5`).
  - سه KV Namespace موجود در اکانت جدید (`181e5ec44924458b9c9304084950d50b`، `4190cb36c55948e4aaff68d3b3603e7c`، `e780446b1b02425294d07dcbd350b076`) **بدون هیچ تغییری دست‌نخورده باقی ماندند**.
  - دیتابیس D1 اختصاصی `study-assistant-db` (`01cfa828-b794-41cc-a0df-58f2d4a34cc4`) در منطقه `WEUR` ایجاد و با اسکیمای پروژه مهاجرت داده شد.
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

### موارد مستقر و تأییدشده در محیط تولید (Verified Live)

- **بررسی و تست‌های محلی (روی `wrangler.jsonc` و نسخه نهایی):**
  - `npm run types` (`wrangler types`)، `npm run typecheck` (`tsc --noEmit`) و `npm run build:dry-run` (`241.34 KiB / gzip: 47.44 KiB`) بدون خطا اجرا شدند.
  - `npm test` (`vitest run` v5.1.2 درون `@cloudflare/vitest-plugin` / `workerd`): هر ۸ فایل تست و هر ۲۹ تست (از جمله تست‌های اعتبارسنجی وب‌هوک، پارسر فارسی و تقویم جلالی، یادآوری ۷۲/۲۴ ساعته در کرون و پایپ‌لاین آپلود بدون انتقال بایت فایل) با موفقیت پاس شدند.
  - اسکن محرمانگی کل مخزن (`src/`، `migrations/`، `tests/`، `docs/`، `.github/`، `README.md`، `wrangler.jsonc`، `package.json`): `0` مورد افشای کلید یا سکرت.
- **دیتابیس Cloudflare D1 (`study-assistant-db` — `01cfa828-b794-41cc-a0df-58f2d4a34cc4`، منطقه `WEUR`):**
  - مهاجرت `0001_initial_schema.sql` با موفقیت ثبت شده است (`applied_at: 2026-12-23 19:35:08`).
  - وجود کل ساختار دیتابیس در کوئری مستقیم SQL تأیید شد (۱۵ جدول اصلی برنامه به همراه `d1_migrations`، `_cf_KV` و `sqlite_sequence`، و ۳۱ ردیف ایندکس شامل ۱۷ ایندکس سفارشی) و هیچ کلید موقت استقرار (`_deploy_*`) در `bot_config` باقی نمانده است.
- **Cloudflare Worker (`study-assistant-bot`) روی `https://study-assistant-bot.mrmki1300.workers.dev`:**
  - نسخه فعال (`version_id`: `c83efc1e-57d0-4ca4-a28a-825bb5ea2c44`، `etag`: `4fb80ca07bc6cde95cbd72e53c4080437e886c63c424ce3774df48400dded7d0`، `compatibility_date`: `2026-12-17`، فلگ `nodejs_compat`، هندلرها: `fetch` و `scheduled`) با بایندینگ‌های `DB` و `AI`، هشت متغیر محیطی، چهار سکرت رمزگذاری‌شده (`TELEGRAM_BOT_TOKEN`، `TELEGRAM_WEBHOOK_SECRET`، `GITHUB_DISPATCH_TOKEN`، `UPLOAD_CALLBACK_SECRET`)، قابلیت Workers Observability (`logs` با نرخ ۱۰۰٪ و `traces` با نرخ ۱۰٪) و کران `* * * * *` مستقر و روی زیردامنه `workers.dev` فعال است.
  - کران `* * * * *` با موفقیت ثبت شده است (`created_on: 2026-12-23T20:21:13.623539Z`) و طبق مستندات Cloudflare انتشار تغییرات کران جدید روی شبکه جهانی تا حدود ۱۵ دقیقه زمان می‌برد؛ عملکرد کامل `scheduled` و `processDueReminders` در تست Runtime روی `workerd` تأیید شده است.
- **راه‌اندازی و تأیید زنده تلگرام + گیت‌هاب اکشنز (`.github/workflows/verify-and-register.yml` — اجرای `51429789549`):**
  - `GET https://study-assistant-bot.mrmki1300.workers.dev/health`: پاسخ `HTTP/2 200` (`{"ok":true,"service":"study-assistant-bot","status":"healthy"}`، `cf-ray: a6ea14a5a8bd5108-MSP`).
  - `POST /telegram/webhook` (بدون توکن وب‌هوک): پاسخ `401 Unauthorized`.
  - `POST /internal/upload-callback` (بدون امضای HMAC-SHA256): پاسخ `401 Unauthorized`.
  - `POST /internal/admin/sync-telegram` (با امضای HMAC-SHA256): پاسخ `200 OK`، تایید هویت ربات `@lazygoombabot` (شناسه `8905822976`)، ثبت منوی دستورات فارسی (`commandsSet: true`) و ثبت وب‌هوک (`webhookSet: true`) روی `https://study-assistant-bot.mrmki1300.workers.dev/telegram/webhook`.
  - در Workers Observability، تحویل واقعی درخواست تلگرام روی `/telegram/webhook` با وضعیت `200` و `outcome: "ok"` و ثبت کاربر/آپدیت در جداول D1 (`processed_updates` و `users`) و `bot_username` در `bot_config` مشاهده شد.

### یادداشت انتقال از اکانت قبلی (History)

- در استقرار اولیه روی اکانت قبلی (`ae982c2d1f2c95f39c74ce5e78ddf5a5` / `mrmki1200-pl-me.workers.dev`)، تمام درخواست‌های HTTP روی لایه پلتفرم Cloudflare حتی برای اسکریپت خالی به خطای `HTTP/2 500` (`error code: 1101`، `scriptName: "__unknown__"`) می‌خوردند. با انتقال زیرساخت به اکانت جدید `1f6636976516d45c5c6e7aaa396fe736` (`mrmki1300`) مشکل `1101` به کلی برطرف و ربات با موفقیت راه‌اندازی شد.

### اقدامات باقی‌مانده در گروه تلگرام و توصیه‌های امنیتی

1. **راه‌اندازی در گروه درسی دانشگاه:** ربات `@lazygoombabot` را به گروه تلگرام کلاس اضافه کنید و ادمین گروه دستور `/setup` را ارسال کند تا گروه و لیست مدیران به‌صورت خودکار در D1 ثبت شوند.
2. **تنظیم Privacy Mode در `@BotFather`:** در حالت پیش‌فرض تلگرام (`Privacy Mode: Enabled`)، ربات در گروه فقط دستورات (`/start`, `/today`, ...)، پیام‌های دارای `@lazygoombabot`، ریپلای به ربات و فایل‌های دارای کپشن را دریافت می‌کند. اگر می‌خواهید ربات پیام‌های محاوره‌ای بدون منشن/ریپلای را هم بخواند، از `@BotFather` مسیر `/setprivacy` -> انتخاب `@lazygoombabot` -> `Disable` را بزنید.
3. **تست یک آپلود واقعی فایل در گروه:** پس از `/setup` و افزودن حداقل یک درس، یک فایل PDF یا عکس با کپشن مربوط به درس در گروه ارسال کنید تا چرخه کامل `repository_dispatch` -> `.github/workflows/upload-material.yml` -> commit در `materials/` -> کال‌بک D1 -> پیام تأیید با لینک واقعی GitHub در گروه آزمایش شود.
4. **چرخش کلیدها (Security Rotation):** با توجه به ارسال `TELEGRAM_BOT_TOKEN` و `GITHUB_DISPATCH_TOKEN` در متن گفتگو، حتماً پس از پایان راه‌اندازی هر دو توکن را در `@BotFather` (`/revoke`) و تنظیمات GitHub PAT جایگزین کرده و مقادیر جدید را در Secrets کلادفلر و مخزن `msk777980/holdbase` به‌روزرسانی کنید.
