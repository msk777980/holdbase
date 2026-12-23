# معماری سیستم (System Architecture)

## ۱. نمای کلی رویدادمحور

این سامانه از دو لایه کاملاً تفکیک‌شده برای بهینه‌سازی مصرف درخواست و پهنای باند Cloudflare استفاده می‌کند:

```mermaid
flowchart LR
    TG["Telegram Bot API"] -->|"POST /telegram/webhook<br/>(Secret Token)"| W["Cloudflare Worker<br/>(study-assistant-bot)"]
    W -->|"SQL (Prepared Statements)"| D1[("Cloudflare D1<br/>study-assistant-db")]
    W -.->|"Optional NL fallback"| AI["Workers AI<br/>(Llama 3.3 70B)"]
    CRON["Cloudflare Cron<br/>(* * * * *)"] --> W
    W -->|"repository_dispatch<br/>(Metadata JSON Only)"| GHA["GitHub Actions Runner<br/>(upload-material.yml)"]
    GHA -->|"Direct getFile + Download"| TG
    GHA -->|"Git Commit & Push"| REPO["GitHub Repository<br/>materials/ + index.json"]
    GHA -->|"Send Confirmation"| TG
    GHA -->|"POST /internal/upload-callback<br/>(HMAC-SHA256)"| W
```

### اصل تفکیک بایت فایل‌ها

- **Cloudflare Worker** هرگز `getFile` تلگرام را صدا نمی‌زند، بایت فایل را دانلود نمی‌کند، از R2 به عنوان واسط استفاده نمی‌کند و محتوای Base64 در `repository_dispatch` نمی‌فرستد.
- حجم پیلود ارسالی از Worker به GitHub کمتر از ۲ کیلوبایت و شامل شناسه‌های فایل تلگرام و متادیتای دسته‌بندی است.
- **GitHub Actions Runner** با `concurrency` صف‌بندی‌شده (`cancel-in-progress: false`) فایل را مستقیم از تلگرام دریافت می‌کند، Magic Bytes و سقف ۲۰ مگابایت را بررسی می‌کند، SHA-256 را محاسبه می‌کند، فایل‌های تکراری را از `materials/index.json` تشخیص می‌دهد و در صورت جدید بودن، در مسیر `materials/<course-slug>/<category-slug>/` کامیت می‌کند.

## ۲. ساختار پایگاه داده D1

مهاجرت‌ها در [`migrations/0001_initial_schema.sql`](../migrations/0001_initial_schema.sql) نگهداری می‌شوند و شامل ۱۵ جدول نرمال‌شده با کلیدهای خارجی و ایندکس‌های بهینه هستند:

| جدول | نقش |
| --- | --- |
| `groups` | تنظیمات گروه مجاز، منطقه زمانی (`Asia/Tehran`)، زمان‌بندی یادآوری پیش‌فرض |
| `users` | پروفایل کاربران تلگرام بر اساس `telegram_user_id` عددی |
| `group_members` | نقش و وضعیت دسترسی (`admin`, `student`, `banned`) به ازای هر گروه |
| `professors` | اساتید و نام‌های مستعار نرمال‌شده برای جست‌وجو و تطبیق NL |
| `courses` | درس‌ها، اسلاگ انگلیسی مسیر گیت‌هاب (`slug`) و استاد مرتبط |
| `class_schedules` | برنامه هفتگی تکرارشونده (`weekly`, `even_weeks`, `odd_weeks`) |
| `assignments` | تکالیف، آزمون‌ها، پروژه‌ها و اطلاعیه‌ها به همراه ددلاین UTC و منبع |
| `reminders` | صف یادآورهای زمان‌بندی‌شده (تکلیف + کلاس + سفارشی) با قفل هم‌زمانی |
| `reminder_deliveries` | تاریخچه کامل ارسال‌های موفق و ناموفق برای ممیزی |
| `materials` | متادیتای جزوه‌ها و فایل‌های ثبت‌شده با `UNIQUE(chat_id, sha256)` |
| `upload_jobs` | وضعیت صف آپلود و `idempotency_key` جلوگیری از تکرار |
| `processed_updates` | جلوگیری از پردازش تکراری `update_id` وب‌هوک تلگرام |
| `conversation_states` | وضعیت مکالمه‌های چندمرحله‌ای (تایید تاریخ مبهم، انتخاب درس و دسته) |
| `rate_limits` | محدودسازی نرخ درخواست در هر دقیقه به ازای کاربر و گروه |
| `bot_config` | تنظیمات سطح ربات (`owner_user_id`, `bot_username`) |

## ۳. ساختار مخزن فایل‌های آموزشی در گیت‌هاب

```text
materials/
├── index.json                       # فهرست جامع JSON برای جست‌وجو و تشخیص فایل تکراری
├── README.md                        # جدول خودکار Markdown از همه جزوه‌ها
└── <course-slug>/
    └── <category-slug>/             # notes | slides | exercises | exams | references | syllabus | general
        └── YYYY-MM-DD_<sha8>_<sanitized-name>.<ext>
```

## ۴. لایه‌های امنیتی

- **وب‌هوک تلگرام:** بررسی هدر `X-Telegram-Bot-Api-Secret-Token` با مقایسه زمان-ثابت (`crypto.subtle.timingSafeEqual`).
- **کال‌بک GitHub Actions به Worker:** امضای `HMAC-SHA256` روی `timestamp.body` در هدر `X-Callback-Signature` با پنجره زمانی ۳۰۰ ثانیه ضد Replay Attack.
- **کنترل مسیر و فایل:** جلوگیری از Path Traversal (`^[a-z0-9][a-z0-9_-]{0,63}$`)، بررسی پسوند مجاز، رد کردن پسوندهای اجرایی/اسکریپتی و بررسی Magic Bytes باینری (رد کردن MZ/PE، ELF و فایل‌های جعلی).
- **عدم وجود سکرت در کد و لاگ:** لاگر ساخت‌یافته JSON تمام توکن‌ها و کلیدها را پیش از چاپ سانسور می‌کند.
