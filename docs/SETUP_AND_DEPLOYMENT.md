# راهنمای نصب، پیکربندی و استقرار

## ۱. پیش‌نیازها و سکرت‌های لازم

هیچ توکنی در کد یا فایل‌های عمومی مخزن قرار نمی‌گیرد. همه کلیدها فقط به صورت Encrypted Secrets تنظیم می‌شوند.

### سکرت‌های Cloudflare Worker

| نام سکرت | توضیح |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | توکن ربات تلگرام از `@BotFather` |
| `TELEGRAM_WEBHOOK_SECRET` | رشته تصادفی امن ۳۲ بایتی (هگز) برای تایید وب‌هوک تلگرام |
| `GITHUB_DISPATCH_TOKEN` | توکن Fine-Grained PAT محدودشده به مخزن هدف با دسترسی `Contents: Read and write` |
| `UPLOAD_CALLBACK_SECRET` | رشته تصادفی امن ۳۲ بایتی مشترک با GitHub Actions برای امضای HMAC کال‌بک |

### سکرت‌های GitHub Actions (در مخزن `msk777980/holdbase`)

| نام سکرت | توضیح |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | توکن ربات تلگرام (برای دانلود مستقیم فایل از Telegram File API و ارسال تاییدیه) |
| `UPLOAD_CALLBACK_SECRET` | همان سکرت امضای HMAC مشترک با Cloudflare Worker |

> نکته: متغیر `GITHUB_TOKEN` به‌صورت خودکار توسط GitHub Actions با سطح دسترسی `contents: write` تعریف‌شده در ورک‌فلو تامین می‌شود.

## ۲. پیکربندی Cloudflare (`wrangler.jsonc`)

- نام Worker: `study-assistant-bot`
- پایگاه داده D1 اختصاصی: `study-assistant-db` (`01cfa828-b794-41cc-a0df-58f2d4a34cc4`)
- متغیرهای عمومی (`vars`): شامل `ADMIN_USER_IDS`، `DEFAULT_TIMEZONE: "Asia/Tehran"`، `ENABLE_WORKERS_AI: "true"` و تنظیمات مخزن گیت‌هاب.
- Cron Trigger: `* * * * *` (اجرای دقیقه‌ای برای ارسال به‌موقع یادآور تکالیف و کلاس‌ها)
- Observability: `logs` و `traces` فعال هستند (`head_sampling_rate: 1` برای لاگ‌ها).
- Workers AI: بایندینگ `AI` با مدل `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (اختیاری؛ با `ENABLE_WORKERS_AI: "false"` کاملاً غیرفعال می‌شود).

### اجرای مهاجرت‌های D1 و استقرار

```bash
# اجرای مهاجرت‌های نسخه‌بندی‌شده D1 (0001 و 0002)
npx wrangler d1 migrations apply study-assistant-db --remote

# ثبت سکرت‌ها
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put GITHUB_DISPATCH_TOKEN
npx wrangler secret put UPLOAD_CALLBACK_SECRET

# استقرار Worker و همگام‌سازی خودکار دستورات + وب‌هوک (از طریق verify-and-register.yml یا wrangler deploy)
npx wrangler deploy
```

## ۳. تنظیمات BotFather، حالت حریم خصوصی (Privacy Mode) و تریگر `گومبا`

در هنگام بررسی واقعی ربات `@lazygoombabot` (شناسه `8905822976`) با متد `getMe` تلگرام و اجرای ورک‌فلو `.github/workflows/verify-and-register.yml`، این مقادیر ثبت شدند:

- `can_join_groups`: `true`
- `can_read_all_group_messages`: `false` (در حال حاضر **Privacy Mode روی تلگرام فعال است**)
- ۱۸ دستور ربات (از جمله `/settings`) از طریق `setMyCommands` ثبت شده‌اند.

تأثیر عملی روی نحوه کار ربات:

- **در چت خصوصی (Private Chat):** هیچ محدودیتی وجود ندارد؛ `/start` و پیام مستقیم `گومبا` بلافاصله و حتی بدون عضویت قبلی در گروه تلگرام کار می‌کنند. (توجه: ربات تلگرام طبق قوانین تلگرام تا زمانی که دانشجو یک بار ربات را در پی‌وی استارت نکرده باشد نمی‌تواند به او پیام خصوصی آغازین بفرستد.)
- **در گروه تلگرامی با حالت فعلی (`Privacy Mode = Enabled`):**
  - دستورات اسلش (`/start`, `/today`, `/task`, `/materials`, `/upload`, `/settings`, `/admin`, ...)
  - منشن کردن `@lazygoombabot` (مثلاً `@lazygoombabot گومبا`)
  - ریپلای زدن روی پیام‌های ربات
  - ارسال فایل با کپشن حاوی `/upload` یا منشن ربات
  - همگی **بدون تغییر در تنظیمات فعلی** کار می‌کنند.
- **برای فعال شدن کلمه مستقل `گومبا` و پیام‌های متنی طبیعی بدون منشن یا ریپلای در گروه:**
  - تلگرام در حالت Privacy Mode پیام‌های متنی عادی مثل کلمه تنها «گومبا» را اصلاً برای سرور ربات ارسال نمی‌کند. برای دریافت آن در گروه باید یکی از دو کار زیر را انجام دهید:
    1. در `@BotFather` از مسیر `/mybots -> @lazygoombabot -> Bot Settings -> Group Privacy -> Turn off` حریم خصوصی ربات را غیرفعال کنید (سپس ربات را یک بار از گروه حذف و مجدد اضافه کنید یا دسترسی‌های گروه را به‌روزرسانی کنید)، **یا**
    2. ربات را با حداقل دسترسی لازم به‌عنوان Admin در گروه درسی اضافه کنید تا تلگرام پیام‌های متنی گروه را برای ربات ارسال کند.
  - منطق داخلی ربات به‌گونه‌ای طراحی شده است که پس از فعال شدن دریافت پیام‌ها، گفتگوهای عادی و غیرمرتبط دانشجویان در گروه را نادیده بگیرد و تنها به تریگر `گومبا`، دستورها، مراحل فعال ویزارد و درخواست‌های درسی مرتبط پاسخ دهد.

## ۴. پیکربندی پیش‌ازگروه و اتصال گروه اصلی

1. مدیر سیستم پیش از افزودن ربات به گروه، پی‌وی `@lazygoombabot` را استارت کرده و `/admin` را می‌زند تا درس‌ها، برنامه‌های کلاسی `گروه ۱` و `گروه ۲` و تکالیف را ثبت کند.
2. پس از افزودن ربات به گروه کلاسی، یکی از مدیران در گروه دستور `/setup` را اجرا می‌کند تا گروه تلگرامی به فضای آموزشی موجود (`workspace`) متصل شود.
3. در صورت داشتن گروه‌های تلگرامی مجزا برای `گروه ۱` و `گروه ۲`، مدیر می‌تواند از بخش مدیریت تنظیمات، هر گروه تلگرامی را به بخش مربوطه متصل کند.

## ۴. محدودیت‌های حجم فایل تلگرام

طبق محدودیت استاندارد **Telegram Bot API (`getFile`)**، ربات‌ها فقط تا سقف **۲۰ مگابایت** امکان دانلود مستقیم فایل دارند (`MAX_TELEGRAM_DOWNLOAD_BYTES = 20971520`). فایل‌های بزرگ‌تر پیش از ارسال به گیت‌هاب توسط Worker رد شده و پیام راهنمای فارسی مناسب به دانشجو نمایش داده می‌شود.

## ۵. پشتیبان‌گیری و بازیابی (Backup & Recovery)

- **پایگاه داده D1:**
  ```bash
  npx wrangler d1 export study-assistant-db --remote --output=backup-$(date +%F).sql
  ```
- **فایل‌ها و جزوه‌ها:** تمامی فایل‌ها و `materials/index.json` به‌صورت نسخه‌بندی‌شده در گیت‌هاب نگهداری می‌شوند و با `git clone` قابل بازیابی کامل هستند.

## ۶. توصیه‌های امنیتی

- در صورت افشای احتمالی هر یک از توکن‌ها در چت یا لاگ، پس از پایان استقرار حتماً توکن ربات (`/revoke` در BotFather) و PAT گیت‌هاب را Rotate کنید و مقدار جدید را در Cloudflare Secrets و GitHub Secrets جایگزین نمایید.
- هیچ فایل اجرایی (`.exe`, `.bat`, `.sh`, `.js`, `.html`, `.svg` و...) در مخزن جزوه‌ها پذیرفته نمی‌شود.
