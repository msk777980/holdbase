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
- پایگاه داده D1 اختصاصی: `study-assistant-db`
- Cron Trigger: `* * * * *` (اجرای دقیقه‌ای برای ارسال به‌موقع یادآور تکالیف و کلاس‌ها)
- Observability: `logs` و `traces` فعال هستند (`head_sampling_rate: 1` برای لاگ‌ها).
- Workers AI: بایندینگ `AI` با مدل `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (اختیاری؛ با `ENABLE_WORKERS_AI: "false"` کاملاً غیرفعال می‌شود).

### اجرای مهاجرت‌های D1 و استقرار

```bash
# اجرای مهاجرت D1
npx wrangler d1 migrations apply study-assistant-db --remote

# ثبت سکرت‌ها
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put GITHUB_DISPATCH_TOKEN
npx wrangler secret put UPLOAD_CALLBACK_SECRET

# استقرار Worker
npx wrangler deploy
```

## ۳. تنظیمات BotFather و حالت حریم خصوصی (Privacy Mode)

در `@BotFather` دستورات زیر را برای ربات تنظیم کنید (همچنین هنگام استقرار با `setMyCommands` ثبت می‌شوند):

- **حالت پیش‌فرض (Privacy Mode = Enabled):**
  - دستورات اسلش (`/today`, `/task`, `/materials`, `/upload`, `/admin`, ...)
  - منشن کردن نام کاربری ربات (`@BotUsername ...`)
  - ریپلای زدن روی پیام‌های ربات
  - ارسال فایل با کپشن حاوی `/upload` یا منشن ربات
  - همگی **بدون نیاز به خاموش کردن Privacy Mode** کار می‌کنند.
- **اگر می‌خواهید پیام‌های متنی طبیعی بدون منشن ربات (مثل «استاد احمدی گفته تمرین صفحه ۲۵...») در گروه دریافت شوند:**
  - باید در `@BotFather` از مسیر `/mybots -> Bot Settings -> Group Privacy -> Turn off` حریم خصوصی ربات را غیرفعال کنید، **یا** ربات را بدون دسترسی‌های اضافی (فقط خواندن پیام‌ها) در گروه عضو/ادمین کنید.
  - ربات به‌صورت خودکار پیام‌های روزمره بی‌ربط را نادیده می‌گیرد تا در گروه مزاحمتی ایجاد نشود.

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
