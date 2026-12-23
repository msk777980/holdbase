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

## ۲. ساختار پایگاه داده D1 و فضای کاری چندبخشی (v2)

مهاجرت‌های نسخه‌بندی‌شده در [`migrations/0001_initial_schema.sql`](../migrations/0001_initial_schema.sql) و [`migrations/0002_ux_sections_workspaces.sql`](../migrations/0002_ux_sections_workspaces.sql) نگهداری می‌شوند و فضای آموزشی منطقی (`workspaces`) را از چت/گروه تلگرام (`groups`) جدا می‌کنند تا ربات پیش از افزوده شدن به گروه نیز در چت خصوصی کاملاً قابل تنظیم و استفاده باشد:

| جدول | نقش |
| --- | --- |
| `workspaces` | محیط آموزشی منطقی مستقل از شناسه گروه تلگرام، متصل به گروه تلگرامی اصلی در صورت اتصال |
| `academic_sections` | بخش‌های تحصیلی قابل تنظیم (به‌صورت پیش‌فرض `g1` «گروه ۱» و `g2` «گروه ۲»، قابل گسترش بدون تغییر کد) به همراه امکان اتصال به گروه تلگرامی اختصاصی |
| `groups` | شناسه‌ها و تنظیمات گروه‌های تلگرامی متصل و مجاز، نگاشت‌شده به `workspace_id` |
| `users` | پروفایل کاربران تلگرام بر اساس `telegram_user_id` عددی، `private_chat_id`، `dm_started_at`، `dm_notifications_enabled` و `dm_blocked` |
| `workspace_members` | نقش، عضویت بخش تحصیلی (`section_id`) و وضعیت احراز گروه (`is_group_verified`) برای تفکیک کاربر خصوصی، دانشجو و مدیر |
| `group_members` | نگاشت تاریخی عضویت و نقش در سطح گروه تلگرام |
| `professors` | اساتید و نام‌های مستعار نرمال‌شده برای جست‌وجو و تطبیق NL |
| `courses` | درس‌ها، اسلاگ انگلیسی یکتای مسیر گیت‌هاب و استاد مرتبط |
| `class_schedules` | برنامه هفتگی تکرارشونده به تفکیک بخش تحصیلی (`g1`، `g2` یا مشترک) |
| `assignments` | تکالیف، آزمون‌ها، پروژه‌ها و اطلاعیه‌ها به همراه ددلاین UTC، بخش هدف و منبع |
| `reminders` | صف یادآورهای زمان‌بندی‌شده (تکلیف ۷۲ و ۲۴ ساعته، کلاس اختیاری و یادآور سفارشی) با قفل هم‌زمانی |
| `reminder_deliveries` | تاریخچه دقیق تحویل به تفکیک گیرنده (چت خصوصی، گروه بخش یا گروه اصلی) و نتیجه |
| `materials` | متادیتای جزوه‌ها و فایل‌های ثبت‌شده با `UNIQUE` روی SHA-256 برای جلوگیری از تکرار |
| `upload_jobs` | وضعیت صف آپلود گیت‌هاب و کلید یکتاسازی (`idempotency_key`) |
| `processed_updates` | جلوگیری از پردازش تکراری `update_id` وب‌هوک تلگرام |
| `conversation_states` | وضعیت پایدار ماشین حالت مکالمه (`WizardSession`) به ازای هر کاربر و چت، با انقضای خودکار و تاریخچه بازگشت |
| `rate_limits` | محدودسازی نرخ درخواست در هر دقیقه |
| `bot_config` | تنظیمات سطح ربات (`owner_user_id`, `bot_username`, `default_workspace_id`) |

## ۳. ماشین حالت مکالمه و تضمین پایداری نوشتن (Persistence)

- تمامی جریان‌های ثبت و ویرایش چندمرحله‌ای (ثبت درس + برنامه کلاسی، ثبت تکلیف، ثبت یادآور و ویرایش زمان‌بندی) از طریق ماشین حالت متمرکز (`WizardEngine` / `WizardHandlers`) در `conversation_states` ذخیره می‌شوند تا هم‌زمانی کاربران تداخل نداشته باشد و پس از ری‌استارت Worker باقی بماند.
- هر ویزارد در هر پیام فقط یک پرسش مطرح می‌کند، مقادیر استخراج‌شده از پیام اولیه را از قبل پر می‌کند، با دکمه‌های `بازگشت` (`wiz:back:`) و `انصراف` (`wiz:cancel:`) پیمایش دوطرفه دارد و دستورات جهانی `/cancel`، `لغو`، `انصراف` و `بازگشت` را می‌شناسد.
- پیام‌های متنی کاربر زمانی که یک ویزارد فعال دارد (حتی در گروه بدون Reply یا منشن ربات، در صورت ارسال پیام به ربات) به مرحله فعال هدایت می‌شوند و وضعیت مکالمه تنها **پس از موفقیت قطعی عملیات D1** پاک می‌شود.
- پیش از ارسال پیام «✅ با موفقیت ثبت شد»، ربات رکورد ثبت‌شده را از D1 بازخوانی (`Read-back Verification`) کرده و تطابق مقادیر را بررسی می‌کند.

## ۴. تفکیک بخش‌های تحصیلی و معماری ارسال یادآور

- یادآوری تکالیف و ددلاین‌ها به‌صورت خصوصی در پی‌وی (`private_chat_id`) دانشجویان واجد شرایط همان بخش ارسال می‌شود تا تکلیف `گروه ۱` هرگز به گروه `گروه ۲` یا بالعکس اشتباه ارسال نشود.
- اگر گروه تلگرامی اختصاصی برای بخش ثبت شده باشد، یادآور همان بخش می‌تواند به آن گروه اختصاصی نیز ارسال شود؛ تکالیف مشترک (`all`) به گروه اصلی (در صورت اتصال) و یا پیام خصوصی کاربران فعال فرستاده می‌شوند.
- در صورت خطای `403` هنگام ارسال خصوصی، فیلد `dm_blocked = 1` ثبت می‌شود و پیام‌های آتی به‌طور خودکار فقط به مقاصد معتبر هدایت می‌شوند.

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
