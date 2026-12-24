<p align="center">
  <img src="./src/assets/images/sokkan_logo_1795713602488.jpg" alt="Sokkan Logo" width="128" />
</p>

<h1 align="center">سکان (Sokkan) — پلتفرم سبک PaaS و CI/CD خودمیزبان برای VPS</h1>

**سکان (Sokkan)** یک **PaaS (Platform as a Service)** سبک، سریع و فارسی (RTL) برای استقرار خودکار پروژه‌های GitHub، نصب یک‌کلیکه دیتابیس‌ها و سرویس‌های آماده، مدیریت کانتینرهای Docker (بدون نیاز به Portainer) و کنترل زنده `Caddyfile` با SSL خودکار روی سرورهای مجازی کم‌مصرف — **به‌ویژه بهینه‌شده برای VPSهای ۲ گیگابایت رم و شبکه ایران.**

> صفحه معرفی و مستندات آنلاین (GitHub Pages): **[ebad84.github.io/sokkan](https://ebad84.github.io/sokkan/)** · مستند کامل معماری و توسعه: [`DOCS.md`](./DOCS.md)

---

## مصرف منابع تقریبی سکان (Resource Footprint)

سکان طوری طراحی شده که روی یک **VPS ۲ گیگابایتی** بیش از **۱.۵ گیگابایت رم آزاد** برای پروژه‌ها و دیتابیس‌های شما باقی بگذارد:

| سرویس / کانتینر | رم تقریبی (Idle) | سقف مجاز (`mem_limit`) | مصرف CPU (Idle) | توضیح |
| :--- | :--- | :--- | :--- | :--- |
| **`sokkan-panel`** (پنل + API + SQLite) | ~۶۰ تا ۱۲۰ MB | `300m` | < ۱٪ | یک پردازش Node.js بدون دیتابیس جداگانه |
| **`caddy`** (Reverse Proxy + Auto SSL) | ~۲۰ تا ۴۵ MB | `150m` | ~۰٪ | ترافیک HTTP/HTTPS، گواهی SSL و Basic Auth |
| **مجموع استک اصلی (۲ کانتینر)** | **~۸۰ تا ۱۶۵ MB** | **`450m`** | **< ۱٪** | **فضای دیسک اولیه: ~۳۵۰ تا ۵۰۰ MB** |
| **`uptime-kuma`** *(اختیاری)* | ~۸۰ تا ۱۵۰ MB | `250m` | < ۱٪ | مانیتورینگ آپتایم سایت‌ها |

> **نکته:** در زمان اجرای `docker build` برای پروژه‌های Node.js/Next.js، مصرف رم موقتاً افزایش می‌یابد؛ به همین دلیل اسکریپت نصب سکان به‌طور خودکار **۲ گیگابایت Swap** روی سرور فعال می‌کند تا VPSهای ۲ گیگابایتی هرگز با خطای OOM متوقف نشوند.

---

## مقایسه سکان با Portainer و Coolify

| معیار مقایسه | سکان (Sokkan) | Portainer (CE) | Coolify |
| :--- | :--- | :--- | :--- |
| **رم پایه در حالت آماده (Idle)** | **~۸۰ تا ۱۶۵ MB** *(پنل + Caddy)* | ~۴۰ تا ۱۰۰ MB *(فقط پنل، بدون Proxy/CI)* | **~۷۰۰ MB تا ۱.۴ GB** *(استک کامل)* |
| **CPU در حالت آماده** | < ۱٪ | < ۱٪ | ~۲٪ تا ۵٪ *(صف‌ها و هلس‌چک‌های متعدد)* |
| **فضای دیسک پایه** | ~۴۰۰ MB | ~۲۵۰ MB | ~۲ تا ۴ GB+ |
| **تعداد کانتینرهای زیرساخت** | **۲ کانتینر** (`sokkan-panel` + `caddy`) | ۱ کانتینر *(نیازمند Proxy جداگانه)* | **۵ تا ۷ کانتینر** *(App, Postgres, Redis, Soketi, Proxy...)* |
| **حداقل VPS پیشنهادی** | **۱ vCPU / ۱–۲ GB RAM** | ۱ vCPU / ۱ GB RAM | ۲ vCPU / **۴ GB RAM** *(روی ۲GB سریع پر می‌شود)* |
| **دیتابیس داخلی پنل** | SQLite تک‌فایلی | BoltDB تک‌فایلی | PostgreSQL + Redis جداگانه |
| **CI/CD خودکار گیتهاب (Webhook + Polling)** | **دارد** *(لاگ زنده SSE + تشخیص خودکار)* | ندارد *(در نسخه رایگان محدود/دستی)* | **دارد** *(کامل و چندسروره)* |
| **Reverse Proxy و SSL خودکار** | **دارد** *(Caddy v2 + ویرایشگر زنده + Rollback)* | ندارد *(باید دستی نصب شود)* | **دارد** *(Traefik / Caddy خودکار، ویرایش دستی محدود)* |
| **مدیریت کانتینر و پاک‌سازی دیسک داکر** | **دارد** *(جایگزین سبک Portainer)* | **دارد** *(بسیار پیشرفته + Swarm/K8s)* | محدودتر از Portainer |
| **نصب یک‌کلیکه دیتابیس و اپ آماده** | **دارد** *(۱۰ سرویس پرکاربرد + `mem_limit`)* | قالب دستی / Stack YAML | **دارد** *(کاتالوگ بسیار گسترده)* |
| **ابزار خط فرمان (`CLI`)** | **دارد** (`sokkan update/status/logs/prune/doctor`) | ندارد | محدود |
| **سازگاری با VPS و اینترنت ایران** | **بومی** *(میرور آروان/Docker.ir، بدون Alpine APK)* | متوسط *(وابسته به Docker Hub)* | دشوار *(اغلب در نصب/بیلد تحریم می‌خورد)* |
| **مناسب برای چه کسی؟** | **توسعه‌دهنده و تیم کوچک روی VPSهای ۱ تا ۴ گیگ** | مدیریت خالص کانتینرها بدون نیاز به PaaS | سرورهای قوی (۴GB+) و زیرساخت‌های چندسروره |

---

## قابلیت‌ها و امکانات فعلی

### ۱. دیپلوی خودکار از گیتهاب (GitHub CI/CD)
- **تحلیل خودکار مخزن:** تشخیص خودکار `Dockerfile` یا `docker-compose.yml`، پورت `EXPOSE` و کلیدهای `.env.example` با یک کلیک.
- **پر شدن هوشمند نام و اسلاگ:** استخراج خودکار نام پروژه و شناسه کانتینر از انتهای لینک ریپو.
- **دیپلوی خودکار با Webhook و Polling:** پشتیبانی از GitHub Webhook آنی (با اعتبارسنجی امضای `HMAC-SHA256`) و بررسی دوره‌ای (Polling) برای مخازن Public و Private.
- **استریم زنده لاگ بیلد (SSE):** مشاهده لحظه‌ای خروجی `git` و `docker build` بدون رفرش صفحه.
- **مدیریت کامل `.env`:** ورود یکجا (Bulk Paste)، ویرایش، حذف متغیرها و ذخیره رمزنگاری‌شده با `AES-256-GCM`.
- **ایزوله‌سازی کامل پورت‌ها:** اجرای کانتینرها روی شبکه اختصاصی هر مالک (`sokkan-owner-...`) بدون اشغال پورت‌های Host (چندین پروژه می‌توانند هم‌زمان روی پورت `80` یا `3000` بدون تداخل اجرا شوند) + محافظت در برابر ثبت دامنه تکراری.
- **اشتراک‌گذاری امن شبکه:** مالک شبکه (یا ادمین) می‌تواند یک پروژه/سرویس مشخص یا یک کاربر مشخص را به شبکه‌های خودش متصل کند؛ کاربران دیگر به‌صورت پیش‌فرض از هم ایزوله هستند.

### ۲. نصب یک‌کلیکه سرویس‌های آماده و دیتابیس‌ها (One-Click Apps)
راه‌اندازی سریع سرویس‌های پرکاربرد با **Volume دائمی**، **تولید خودکار رمزهای قوی**، **محدودیت رم/CPU/PID**، **رشته اتصال آماده کپی (`DATABASE_URL` / `REDIS_URL`)** و **اتصال خودکار به Caddy و SSL**:
- **دیتابیس و کش (روی شبکه اختصاصی مالک):** `PostgreSQL 16` · `Redis 7` · `MariaDB 11` · `MongoDB 7`
- **اپلیکیشن‌های آماده (با دامنه و SSL خودکار):** `n8n` · `Uptime Kuma` · `MinIO (S3)` · `Memos`
- **ابزارهای مدیریت:** `Vaultwarden` · `Adminer`

### ۳. مدیریت مستقیم Docker و تمیزکاری دیسک (جایگزین Portainer)
- لیست کامل کانتینرهای سرور با وضعیت، شبکه و آمار مصرف لحظه‌ای CPU و RAM.
- مشاهده لاگ کانتینرها و کنترل مستقیم Start / Stop / Restart / Remove.
- **مانیتور فضای دیسک داکر (`docker system df`) و پاک‌سازی ایمن:** حذف ایمیج‌های قدیمی و کش بیلد بلااستفاده با یک کلیک (بدون دست زدن به کانتینرهای فعال و Volumeها).

### ۴. مدیریت زنده Caddy Reverse Proxy و SSL
- ویرایشگر کامل `Caddyfile` سراسری سرور + تزریق خودکار مسیر پروژه‌ها و سرویس‌های آماده بین نشانگرهای `# BEGIN MANAGED ROUTES` و `# END MANAGED ROUTES`.
- اعتبارسنجی واقعی و Reload زنده بدون قطعی از طریق `docker exec caddy` با بازگشت خودکار در صورت خطا.
- ثبت تاریخچه تغییرات (Snapshot) و **Rollback تک‌کلیکه** به نسخه‌های قبلی.

### ۵. امنیت دولایه و نشست پایدار
- **لایه اول (لبه سرور):** Caddy `basic_auth` با هش `bcrypt` (و مستثنی کردن هوشمند `/api/webhooks/*` برای دریافت Webhook گیتهاب).
- **لایه دوم (اپلیکیشن):** رمز عبور مدیر (`scrypt`) با کوکی امن **`HttpOnly; SameSite=Lax`** با اعتبار ۳۰ روزه (قابل تنظیم با `SESSION_TTL_DAYS`).
- رمزنگاری اسرار حساس (توکن‌های گیتهاب، کلید Webhook و متغیرهای `.env`) با `AES-256-GCM`.

### ۶. مانیتورینگ، خط فرمان (`sokkan`) و بکاپ
- نمایش لحظه‌ای و تاریخچه کوتاه‌مدت (۴ ساعت اخیر) مصرف CPU، RAM و دیسک سرور به‌صورت داخلی (بدون سرویس مانیتورینگ اضافه).
- دستور سراسری **`sokkan`** در ترمینال سرور برای مدیریت، آپدیت، rollback، لاگ، بکاپ و عیب‌یابی سریع.
- خروجی و بازیابی پشتیبان JSON **رمزنگاری‌شده** از پروژه‌ها و تنظیمات `Caddyfile`.

---

## معماری کوتاه

```text
Internet / ArvanCloud DNS
          │
          ▼
   Caddy v2 (:80 / :443, Auto SSL, Layer 1 Auth)
          │   (Docker bridge network: "web" + per-owner networks)
          ├──► sokkan-panel (:3000)     ← پنل وب + SQLite + Docker Socket
          ├──► sokkan-<project>         ← پروژه‌های دیپلوی‌شده از GitHub (شبکه اختصاصی مالک)
          ├──► sokkan-<service>         ← دیتابیس‌ها و اپ‌های یک‌کلیکه (شبکه اختصاصی مالک)
          └──► kuma (:3001)             ← مانیتورینگ اختیاری آپتایم (kuma.<domain>)
```

---

## نصب سریع صفر تا صد روی VPS جدید (Ubuntu / Debian)

۱. مخزن را روی سرور کلون کنید:

```bash
sudo apt-get update && sudo apt-get install -y git
sudo git clone https://github.com/ebad84/sokkan.git /opt/sokkan
cd /opt/sokkan
```

۲. اسکریپت نصب کامل (کاملاً انگلیسی) را اجرا کنید:

```bash
chmod +x bootstrap-vps.sh
sudo bash bootstrap-vps.sh
```

این اسکریپت به‌طور خودکار موارد زیر را آماده می‌کند:
- نصب `docker.io` و `docker-compose-v2` از مخازن اوبونتو و تنظیم رجیستری میرورهای ایرانی (`docker.arvancloud.ir` و `registry.docker.ir`)
- فعال‌سازی ۲ گیگابایت `Swap` در صورت نبود و تنظیم فایروال `UFW` (`22`, `80`, `443`)
- ساخت شبکه مشترک `web` و تولید کلیدهای امنیتی یکتا در `/opt/sokkan/.env` (کلیدهای گم‌شده در `.env` موجود هم تولید می‌شوند)
- پیکربندی `Caddyfile` با Basic Auth دولایه روی پنل و راه‌اندازی `Caddy`، `sokkan-panel` و در صورت تمایل `Uptime Kuma`
- اعتبارسنجی واقعی Caddyfile و بررسی سلامت پنل پیش از اعلام موفقیت نصب
- نصب دستور سراسری **`sokkan`** در `/usr/local/bin/sokkan`

۳. مرورگر را روی دامنه پنل باز کنید:
- **لایه اول:** نام کاربری و رمز Caddy Basic Auth را وارد کنید.
- **لایه دوم:** رمز عبور مدیر سکان را ثبت کرده و وارد داشبورد شوید.

---

## ابزار خط فرمان `sokkan` CLI

پس از نصب، دستور `sokkan` در سراسر سرور در دسترس است:

```bash
sokkan status                  # نمایش وضعیت سرویس‌ها و مصرف رم/CPU کانتینرها
sokkan update                  # دریافت آخرین نسخه از گیت، بکاپ، migrate و بیلد مجدد sokkan-panel
sokkan update --full           # آپدیت کامل استک (شامل تغییرات docker-compose مثل Caddy/Kuma)
sokkan migrate [env|permissions|caddy] # اجرای دستورهای idempotent مهاجرت
sokkan logs [service] [lines]  # مشاهده لاگ زنده (پیش‌فرض: sokkan-panel)
sokkan restart [service]       # ری‌استارت کردن کل استک یا یک سرویس مشخص
sokkan reload-caddy            # اعتبارسنجی و Reload زنده Caddyfile
sokkan prune                   # پاک‌سازی ایمن ایمیج‌ها و کش بیلد بلااستفاده
sokkan hash-password           # ساخت هش bcrypt برای Basic Auth در Caddyfile
sokkan rollback [--force]      # بازگشت کد به کامیت پیش از آخرین آپدیت در صورت بروز مشکل (دیتابیس و .env حفظ می‌شوند)
sokkan backup [file.tar.gz|dir] # تهیه بکاپ فشرده tar.gz از .env، caddy/ و snapshot سازگار data/panel.db
sokkan doctor                  # بررسی سلامت داکر، شبکه web، رم، Swap و Caddyfile
sokkan help                    # نمایش لیست کامل دستورات
```

### به‌روزرسانی سریع روی سرور

```bash
sokkan update            # فقط کد پنل؛ اگر docker-compose.yml عوض شده باشد هشدار می‌دهد
sokkan update --full     # آپدیت کامل استک (Caddy و سرویس‌های Compose هم بازسازی می‌شوند)
```

هر دو دستور پیش از تغییرات بکاپ online/offline می‌گیرند، `git pull --ff-only` می‌زنند، migrateها را اجرا می‌کنند و در پایان سلامت و commit را بررسی می‌کنند. از آپدیت دستی با `git pull && docker compose up` خودداری کنید چون بکاپ، migrate و بررسی commit را دور می‌زند.

### بازیابی بکاپ tar (در صورت خرابی جدی)

```bash
sudo sokkan backup            # بکاپ‌های پیش از هر آپدیت هم در data/backups/ ساخته می‌شوند
# پس از توقف پنل، محتوای آرشیو (.env، caddy/ و data/panel.db) را روی سرور مقصد بازگردانی کنید:
sudo tar -xzf /opt/sokkan/data/backups/pre-update-XXXXXXXX.tar.gz -C /opt/sokkan
sudo chown ubuntu:ubuntu /opt/sokkan/.env && sudo chmod 600 /opt/sokkan/.env
sudo docker compose up -d
```

---

## متغیرهای محیطی مهم (`.env`)

| متغیر | توضیح | پیش‌فرض |
| :--- | :--- | :--- |
| `PORT` | پورت داخلی پنل سکان | `3000` |
| `DOCKER_NETWORK` | نام شبکه مشترک داکر بین Caddy و سرویس‌ها | `web` |
| `CADDYFILE_PATH` | مسیر فایل `Caddyfile` داخل کانتینر | `/etc/caddy/Caddyfile` |
| `CADDY_CONTAINER_NAME` | نام کانتینر Caddy برای Validate/Reload زنده | `caddy` |
| `SESSION_SECRET` | کلید امضای کوکی نشست مدیر | تولید خودکار در نصب |
| `DATA_ENCRYPTION_KEY` | کلید رمزنگاری `AES-256-GCM` اسرار دیتابیس | تولید خودکار در نصب |
| `SESSION_TTL_DAYS` | مدت اعتبار لاگین مدیر (روز) | `30` |
| `SERVICE_CPUS` / `SERVICE_PIDS_LIMIT` | محدودیت CPU و تعداد پردازش کانتینرهای سرویس‌های آماده | `1` / `256` |
| `MAX_SERVICES_PER_USER` | سهمیه تعداد سرویس برای هر کاربر (صفر = بدون محدودیت) | `25` |

---

## توسعه محلی (Development)

```bash
npm install --legacy-peer-deps
npm run dev      # اجرای Express + Vite روی http://localhost:3000
npm run lint     # بررسی تایپ‌ها (tsc --noEmit)
npm run build    # بیلد نسخه پروداکشن
```

---

## نقشه راه و TODO (برنامه‌های آینده)

- [ ] **اتصال مستقیم به API ابر آروان (ArvanCloud CDN & DNS):**
  - ثبت، ویرایش و حذف خودکار رکوردهای DNS (`A` / `AAAA` / `CNAME`) هنگام ساخت یا تغییر دامنه پروژه/سرویس در سکان.
  - مدیریت خودکار وضعیت ابر/پروکسی CDN (خاموش کردن موقت پروکسی هنگام صدور اولیه SSL در Caddy و فعال‌سازی مجدد).
  - پاک‌سازی کش CDN (Purge Cache) به‌صورت خودکار پس از هر دیپلوی موفق.
- [ ] **بکاپ زمان‌بندی‌شده دیتابیس‌ها (PostgreSQL / MariaDB / MongoDB):** خروجی خودکار `pg_dump` / `mysqldump` به دیسک یا S3 (MinIO / آروان).
- [ ] **اعلان‌های دیپلوی و سلامت سرویس:** ارسال پیام موفقیت/خطای بیلد به تلگرام، بله یا Webhook دلخواه.
- [ ] **ترمینال وب کانتینر (Web Exec Shell):** اجرای دستورهای سریع داخل کانتینرها از محیط پنل.
- [ ] **ساخت خودکار Webhook در گیتهاب:** ثبت خودکار Webhook روی ریپو هنگام اتصال پروژه با PAT.
- [ ] **پیش‌نمایش Pull Requestها (Preview Deployments):** بالا آوردن نسخه موقت برای هر PR روی ساب‌دامین جداگانه.

---

## لایسنس (License)

این پروژه تحت مجوز **MIT** منتشر شده است. برای جزئیات بیشتر فایل [`LICENSE.md`](./LICENSE.md) را ببینید.

---

<p align="center">
  <img src="./docs/synapse-logo.png" alt="Synapse Electronics Logo" width="28" height="28" align="absmiddle" />
  &nbsp;
  توسعه‌یافته توسط <a href="https://ebad84.ir"><strong>ebad84.ir</strong></a>
  &nbsp;·&nbsp;
  کانال تلگرام: <a href="https://t.me/Synapse_Electronics"><strong>@Synapse_Electronics</strong></a>
</p>


### نکات امنیتی و محدودیت‌های نسخه توسعه

- دسترسی Administrator کامل است؛ استفاده Member از GitHub App مشترک و استقرار Compose محدود شده است. هر کاربر شبکه اختصاصی خودش را دارد و به‌صورت پیش‌فرض کاربران به کانتینرهای یکدیگر دسترسی ندارند؛ با این حال کانتینر و Compose دلخواه مرز ایزولاسیون کامل محسوب نمی‌شوند و اتصال عمدی به شبکه مشترک (از طریق دسترسی شبکه یا `dockerRunArgs` ادمین) باید آگاهانه انجام شود.
- **شبکه شخصی و اشتراک‌گذاری:** هر کاربر یک شبکه شخصی خودکار (`sokkan-owner-<hash>`) دارد که همه پروژه‌ها/سرویس‌های او به آن متصل می‌شوند. ادمین یا مالک شبکه می‌تواند از طریق بخش «شبکه‌های خصوصی» یک پروژه/سرویس مشخص را به شبکه دیگری متصل کند یا با «افزودن دسترسی کاربر» به یک کاربر اجازه دهد منابع خودش را به آن شبکه وصل کند. برای سازگاری ارتقا، کانتینرهای قدیمی به‌صورت خودکار به شبکه شخصی مالک هم متصل می‌شوند و در اولین دیپلوی مجدد از شبکه `web` جدا می‌شوند. همچنین Caddy به‌صورت دوره‌ای به شبکه‌های شخصی/خصوصی منابع دارای دامنه دوباره متصل می‌شود تا بازسازی کانتینر Caddy مسیرها را قطع نکند.
- در نصب جدید، Admin API مربوط به Caddy فقط روی loopback کانتینر Caddy گوش می‌دهد و پنل برای reload از Docker exec استفاده می‌کند. **نصب قبلی خودکار مهاجرت داده نمی‌شود:** تنظیمات `.env` و Caddyfile موجود را پیش از اعمال هر تغییر بررسی و پس از پشتیبان‌گیری در محیط آزمایشی مهاجرت کنید.
- ثبت کانتینر دستی در صفحه کانتینرها غیرمخرب است و صرفاً آن را ثبت می‌کند؛ به‌طور خودکار آن را به پروژه CI/CD تبدیل نمی‌کند و دامنه یا SSL نمی‌سازد.
- دستور `sokkan backup` از SQLite فعال با Online Backup API نسخه سازگار تهیه می‌کند؛ این خروجی شامل محتوای Volumeها و دیتابیس‌های برنامه‌ها نیست. برای داده برنامه‌ها بکاپ جدا و تست بازیابی لازم است.
- مقادیر پیش‌فرض محدودیت برای اجرای مستقیم کانتینر پروژه `PROJECT_MEMORY_MB=512`، `PROJECT_CPUS=1` و `PROJECT_PIDS_LIMIT=256` است؛ ادمین می‌تواند آن‌ها را در `.env` تغییر دهد. این مقادیر Compose یا منابع مرحله build را محدود نمی‌کنند.

- استقرارها در یک صف SQLite و با حداکثر یک بیلد هم‌زمان اجرا می‌شوند؛ کارهای در صف پس از راه‌اندازی مجدد حفظ می‌شوند، اما کاری که هنگام توقف در حال اجرا بوده ناموفق علامت می‌خورد. این صف برای اجرای تک‌نمونه‌ای پنل طراحی شده است.
- تنظیم «فرمان داخل کانتینر» در ویرایش پروژه یک آرایه JSON از آرگومان‌هاست (مثلاً `["node", "server.js"]`) و بدون shell بعد از نام ایمیج قرار می‌گیرد. `[]` از CMD پیش‌فرض ایمیج استفاده می‌کند. این تنظیم ENTRYPOINT، پرچم‌های `docker run` یا فایل Compose را تغییر نمی‌دهد و در استقرار بعدی اعمال می‌شود.

- مدیر می‌تواند گزینه‌های اضافی `docker run` را به‌صورت آرایه JSON (مثل `["--entrypoint", "/bin/sh"]`) پیش از ایمیج تعریف کند. این گزینه‌ها دسترسی خطرناک به میزبان می‌دهند؛ افزودن و ویرایششان فقط برای مدیر است و استقرار پروژه عضو با این گزینه‌ها نیز فقط با اقدام مدیر مجاز است. پرچم‌های خطرناک و دورزننده محدودیت‌ها (مانند `--privileged`، `--cap-add`، `--network host`، `--pid=host`، `--volume`/`--mount`، `--env-file`، `--security-opt` و پرچم‌های `--memory`/`--cpus`/`--pids-limit`) در اعتبارسنجی رد می‌شوند. در Compose اعمال نمی‌شوند.

- ادمین در صفحه پروژه‌ها می‌تواند مهلت هر دستور دیپلوی را به دقیقه تنظیم کند (پیش‌فرض ۶۰، بازه ۰ تا ۱۴۴۰، صفر یعنی بدون محدودیت). مقدار جدید برای دستورهای بعدی اعمال می‌شود نه فرمانی که در حال اجراست. توقف دستور Docker لزوماً توقف فوری کار در موتور Docker را تضمین نمی‌کند. این تنظیم سقف RAM یا CPU بیلد نیست.

- برای پروژهٔ Compose دارای دامنه، مدیر نام سرویس وب (مثلاً `api`) را در تنظیمات پروژه وارد می‌کند؛ برای فایل تک‌سرویسی می‌توان آن را خالی گذاشت. فقط آن سرویس با alias `sokkan-<slug>` به شبکه اصلی (شبکه شخصی مالک یا شبکه خصوصی انتخاب‌شده) اضافه می‌شود و Caddy به آن شبکه متصل می‌گردد. پیکربندی پروژه و شبکه‌های قبلی حفظ می‌شوند؛ سرویس‌های دیگر به این شبکه اضافه نمی‌شوند. سرویس‌های با `network_mode` پشتیبانی نمی‌شوند. در پروژهٔ چندسرویسی موجود، پیش از دیپلوی مجدد نام سرویس را مشخص کنید. بررسی شبکه، بررسی سلامت یا آمادگی HTTP نیست.
- حذف پروژه به‌طور پیش‌فرض workspace و فایل‌های آن را نگه می‌دارد؛ حذف آن تنها با انتخاب صریح انجام می‌شود. پاک‌سازی معمول Docker نیز workspaceهای بدون پروژه را حذف نمی‌کند. این پوشه‌ها می‌توانند شامل اطلاعات محرمانه باشند و باید آگاهانه نگهداری یا حذف شوند. شناسه پروژه‌ای که workspace با همان نام باقی دارد، تا زمان رسیدگی قابل استفاده مجدد نیست.
- فایل‌های bind mount تابع مالکیت و مجوز سیستم‌عامل میزبان‌اند؛ `RW` بودن mount به‌تنهایی مجوز نوشتن برای UID/GID کانتینر نمی‌دهد. سکان مجوزها را خودکار تغییر نمی‌دهد. از پایگاه دادهٔ برنامه نسخه پشتیبان سازگار و جداگانه تهیه و بازیابی آن را تست کنید؛ بکاپ پنل جایگزین بکاپ دادهٔ برنامه نیست.
- برای حفظ تغییرات محلی، به‌روزرسانی پروژه fast-forward است و فایل‌های tracked یا ignored متعارض را به اجبار بازنویسی نمی‌کند؛ در صورت تعارض یا شاخهٔ واگرا دیپلوی متوقف می‌شود.

### Node.js build command

For an administrator-created project, select **Node.js — Build Command** to build a Node.js 22 application on the VPS without supplying a Dockerfile. The default is `npm ci && npm run build` (requires a lockfile); edit it to suit the repository. The generated image starts with `npm start` by default; set the container command in project settings to change it. Changes apply on the next deployment. This mode does not replace commands in an existing Dockerfile or Compose project, does not support GitHub Actions image builds, and cannot currently be switched on for an existing project. It adds no background service.

The command runs with `/bin/sh -c` inside the build container and is visible to administrators, build logs, image metadata and backups: never put credentials in it. Saved application environment variables are for runtime, not build time. The generated build context follows the repository's `.dockerignore` and additionally excludes `.env*` (except `.env.example`), Git metadata, `node_modules` and common SQLite names; other sensitive files must be excluded by the repository's `.dockerignore`. Build output and dependencies are copied into the runtime image; this is not an optimized or pruned image.
