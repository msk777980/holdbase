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


---

## فاز ۲: بازطراحی تجربه کاربری (UX)، ویزاردهای مکالمه‌ای، دسترسی خصوصی و پشتیبانی چندبخشی (گروه ۱ و گروه ۲)

### ۱. ریشه‌یابی مشکلات کشف‌شده در ممیزی کد و استقرار قبلی

1. **وابستگی دسترسی خصوصی به عضویت گروه (`auth.ts` و اسکیمای اولیه):** پیش‌تر درخواست‌های چت خصوصی برای کاربرانی که در `group_members` تایید نشده بودند مسدود می‌شد و جدول‌های اصلی نیازمند `chat_id` اجباری متصل به `groups` بودند؛ در نتیجه پیکربندی پیش‌ازگروه یا استفاده مستقل در پی‌وی ممکن نبود.
2. **علت خاموش ماندن هنگام ثبت درس در گروه (`study-handlers.ts`):** شرط `(isReplyToBot || auth.isPrivateChat || mentionsBot)` باعث می‌شد پاسخ‌های متنی عادی در گروه زمانی که یک مکالمه چندمرحله‌ای فعال است اصلاً به هندلر ویزارد نرسد و به‌صورت ساکت نادیده گرفته شود. علاوه بر این، وضعیت مکالمه پیش از اطمینان از ذخیره D1 پاک می‌شد و بازخوانی واقعی برای تایید نهایی وجود نداشت.
3. **شکاف‌های تطبیق زبان طبیعی فارسی (`persian-parser.ts`):** عبارت‌های جمع مانند «تکالیف»، «جزوات»، «تمرینات»، «امتحانات»، «داریم» و همچنین ساختارهای فعل‌پایانی مانند «درس جدید اضافه کنم» در الگوها پوشش داده نشده بودند.
4. **نبود مدل بخش تحصیلی و ردیابی تحویل خصوصی:** تمام دانشجویان گروه در یک گروه واحد در نظر گرفته می‌شدند و جدول‌ها فیلدهای `private_chat_id`، `dm_notifications_enabled`، `dm_blocked` یا نگاشت بخش هدف (`g1` / `g2` / `all`) را نداشتند.

### ۲. خلاصه تغییرات معماری و پایگاه داده

- **مهاجرت نسخه‌بندی‌شده [`migrations/0002_ux_sections_workspaces.sql`](../migrations/0002_ux_sections_workspaces.sql):**
  - افزودن جداول `workspaces`، `academic_sections` (با بخش‌های پیش‌فرض `g1` «گروه ۱» و `g2` «گروه ۲» و قابلیت افزودن بخش‌های جدید) و `workspace_members`.
  - افزودن ستون‌های پیام خصوصی روی `users` (`private_chat_id`، `dm_started_at`، `dm_notifications_enabled`، `dm_blocked`)، تفکیک بخش هدف روی `class_schedules` و `assignments` و ردیابی تحویل به ازای هر گیرنده در `reminder_deliveries`.
  - انتقال ایمن داده‌های موجود (`workspace 1` متصل به گروه `-5069709564` و عضویت کاربر `640422972` به عنوان `owner`) بدون حذف رکوردهای قبلی (`processed_updates`: ۲۲ رکورد حفظ شد).
- **موتور ویزارد مکالمه‌ای تک‌سوالی ([`src/services/wizard-engine.ts`](../src/services/wizard-engine.ts) و [`src/services/wizard-handlers.ts`](../src/services/wizard-handlers.ts)):**
  - بازطراحی ثبت درس/برنامه (بدون فیلدهای شماره کلاس و مکان برگزاری)، ثبت تکلیف و ثبت یادآور با نمایش `مرحله X از ۵`، پیش‌پرکردن مقادیر استخراج‌شده، پشتیبانی زمان‌های انعطاف‌پذیر فارسی و انگلیسی، دکمه‌های واقعی `بازگشت` (`wiz:back:`) و `انصراف` (`wiz:cancel:`) و تاییدیه نهایی منوط به Read-back از D1.
- **موتور یادآور تفکیک‌شده بر اساس بخش ([`src/services/reminder-engine.ts`](../src/services/reminder-engine.ts)):**
  - حفظ زمان‌بندی ۷۲ و ۲۴ ساعته پیش از ددلاین، ارسال یادآور اختصاصی `گروه ۱` / `گروه ۲` صرفاً به `private_chat_id` کاربران مجاز همان بخش (یا گروه تلگرامی اختصاصی متصل به آن بخش) و علامت‌گذاری خودکار `dm_blocked = 1` در مواجهه با خطای `403`.
- **شروع مستقل در پی‌وی و تریگر `گومبا` ([`src/services/study-handlers.ts`](../src/services/study-handlers.ts)، [`src/lib/sanitize.ts`](../src/lib/sanitize.ts)):**
  - آنبوردینگ پی‌وی با سوال «شما دانشجوی کدوم گروه هستید؟» بدون پیش‌نیاز عضویت گروه، دستور `/settings` و پشتیبانی تریگر دقیق `گومبا` با نرمال‌سازی حروف فارسی/عربی و بدون بازنشانی اطلاعات یا ویزارد فعال.

### ۳. فهرست فایل‌های ایجادشده و تغییریافته

- **فایل‌های جدید:**
  - `migrations/0002_ux_sections_workspaces.sql`
  - `src/services/wizard-engine.ts`
  - `src/services/wizard-handlers.ts`
  - `tests/runtime/ux-sections-wizards.test.ts`
- **فایل‌های ویرایش‌شده:**
  - `src/db/repositories.ts`، `src/lib/sanitize.ts`، `src/nlp/persian-parser.ts`، `src/services/admin-handlers.ts`، `src/services/auth.ts`، `src/services/reminder-engine.ts`، `src/services/schedule-service.ts`، `src/services/study-handlers.ts`، `src/services/telegram-sync.ts`، `src/services/upload-callback.ts`، `src/telegram/api.ts`، `src/telegram/keyboards.ts`، `src/types.ts`، `wrangler.jsonc`، `worker-configuration.d.ts`
  - تست‌ها: `tests/runtime/ux-sections-wizards.test.ts`، `tests/runtime/assignments-reminders.test.ts`، `tests/runtime/schedules-retrieval.test.ts`، `tests/runtime/upload-pipeline.test.ts`، `tests/runtime/webhook-auth.test.ts`، `tests/unit/crypto-sanitize.test.ts`، `tests/unit/persian-parser.test.ts`
  - مستندات: `README.md`، `docs/ARCHITECTURE.md`، `docs/SETUP_AND_DEPLOYMENT.md`، `docs/USER_AND_ADMIN_GUIDE.md`، `docs/DEVELOPMENT_LOG.md`

### ۴. نتایج واقعی تست، استقرار و راستی‌آزمایی زنده

- **تست‌های خودکار محلی (`workerd` + Vitest):** پس از تغییرات نهایی `npm run types`، `npm run typecheck`، `npm test` (۹ فایل تست، ۳۶ تست پاس‌شده بدون خطا یا skip) و `npm run build:dry-run` با موفقیت کامل اجرا شدند.
- **مهاجرت D1 زنده (`study-assistant-db` — `01cfa828-b794-41cc-a0df-58f2d4a34cc4`):**
  - جدول `d1_migrations` دارای ۲ مهاجرت ثبت‌شده (`0001_initial_schema.sql` و `0002_ux_sections_workspaces.sql`) است.
  - استعلام زنده پس از مهاجرت: `workspaces_cnt: 1`, `sections_cnt: 2` (`g1` و `g2`), `workspace_members_cnt: 1`, `groups_cnt: 1`, `users_cnt: 1`, `processed_updates_cnt: 22`, `conv_states_cnt: 0` (و جدول موقت `_mig_*` وجود ندارد).
- **استقرار Cloudflare Worker (`study-assistant-bot`):**
  - آدرس: `https://study-assistant-bot.mrmki1300.workers.dev`
  - آخرین نسخه مستقرشده: `etag: "efb2d9b04e35c04acfe822bada17688618f7fb652906deef49eeffb6b867e8c3"`، `modifiedOn: "2026-12-23T21:59:18.259972Z"`، حجم باندل فشرده‌سازی‌شده: `259.90 KiB` (`gzip: 55.47 KiB`).
  - بررسی سلامت و امنیت: `GET /health -> HTTP 200` (`healthy`)، `POST /telegram/webhook` بدون هدر معتبر `HTTP 401` و `POST /internal/upload-callback` بدون امضای HMAC `HTTP 401`.
- **همگام‌سازی تلگرام و GitHub Actions (`verify-and-register.yml` Run ID `51448149855`):**
  - وضعیت: `completed / success`.
  - خروجی `getMe()` ربات: `id: 8905822976`, `username: "lazygoombabot"`, `can_join_groups: true`, `can_read_all_group_messages: false`.
  - `commandsSet: true` (۱۸ دستور شامل `/settings`) و `webhookSet: true` با `pending_update_count: 0`.
- **تله‌متری Workers Observability:** رویدادهای زنده تایید می‌کنند که Cron دقیقه‌ای `* * * * *` هر دقیقه با لاگ `Scheduled reminder sweep completed` اجرا می‌شود و درخواست‌های `/health`، `sync-telegram` و رد درخواست‌های غیرمجاز `401` بدون خطا ثبت شده‌اند.

### ۵. موارد نیازمند اقدام دستی کاربر و محدودیت‌های باقی‌مانده

1. **حالت حریم خصوصی برای `گومبا` در گروه (`can_read_all_group_messages: false`):** تا زمانی که در `@BotFather` گزینه **Group Privacy -> Turn off** غیرفعال نشود یا ربات Admin گروه نشود، کلمه مستقل `گومبا` بدون منشن یا ریپلای در گروه تلگرام توسط سرور تلگرام به Worker تحویل داده نمی‌شود (در چت خصوصی همین الان فعال است).
2. **آزمایش میدانی با تعامل کاربر واقعی در گروه تلگرام:** جریان کامل در `workerd` (۳۶ تست) و سلامت/وب‌هوک/Cron در کلادفلر تایید شده‌اند؛ ارسال واقعی فایل از اپلیکیشن تلگرام توسط اعضای کلاس و ارسال کلمه `گومبا` در گروه پس از تنظیم Privacy Mode آماده آزمایش میدانی توسط مدیر است.
3. **چرخش سکرت‌ها (Security Rotation):** با توجه به درج `TELEGRAM_BOT_TOKEN` و `GITHUB_DISPATCH_TOKEN` در متن گفتگو، حتماً پس از اطمینان از عملکرد ربات هر دو توکن را بازتولید (Rotate) کرده و در Secrets کلادفلر و مخزن `msk777980/holdbase` به‌روزرسانی کنید.
