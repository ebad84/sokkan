# مستند جامع معماری، فلسفه طراحی و راهنمای توسعه «سکان» (Sokkan)

> این سند برای این نوشته شده است که هر زمان (حتی چند ماه بعد) به پروژه برگشتید، بدون نیاز به گشتن در کل کدها، دقیقاً بدانید **چرا سکان ساخته شد، هر بخش چطور کار می‌کند، چه تصمیمات معماری و امنیتی گرفته شده، چه باگ‌های واقعی روی سرور ایران حل شده و چطور باید آن را ادامه داد.**

---

## ۱. چرا سکان ساخته شد؟ (مسئله و راه‌حل)

هنگام مدیریت یک **سرور مجازی سبک (مثلاً VPS با ۲ گیگابایت رم در ایران)** و دیپلوی چند پروژه شخصی/تیمی از GitHub، معمولاً بین دو گزینه نامناسب گیر می‌کنیم:

1. **ابزارهای سنگین مثل Coolify / CapRover / Dokploy:**
   - خودشون چند سرویس، دیتابیس (PostgreSQL/Redis) و ایجنت جدا بالا می‌آورند و بخش بزرگی از ۲ گیگابایت رم را می‌بلعند.
   - کنترل مستقیم روی `Caddyfile` (یا Traefik) را می‌گیرند و اعمال تنظیمات دستی (مثل Basic Auth سفارشی، ریدایرکت‌ها یا مسیرهای خاص) را سخت می‌کنند.
   - روی شبکه و اینترنت ایران به دلیل تحریم Docker Hub، `download.docker.com` و مخازن Alpine در مرحله نصب یا بیلد گیر می‌کنند.

2. **مدیریت کاملاً دستی با SSH + Portainer:**
   - برای هر آپدیت پروژه باید SSH زد، `git pull` کرد، بیلد گرفت، `Caddyfile` را دستی ویرایش کرد و Caddy را Reload زد.
   - Portainer به‌تنهایی CI/CD متصل به گیتهاب و مدیریت `Caddyfile` ندارد.

**سکان (Sokkan)** دقیقاً برای پر کردن این شکاف ساخته شد:
- **فوق‌العاده سبک:** کل استک اصلی فقط ۲ کانتینر است (`sokkan-panel` + `caddy`) و در حالت عادی حدود **۸۰ تا ۱۶۵ مگابایت رم** مصرف می‌کند (در مقایسه با ~۷۰۰MB تا ۱.۴GB رم در Coolify و نیاز به Proxy/CI جداگانه در Portainer).
- **جایگزین Portainer:** اتصال مستقیم به `/var/run/docker.sock` برای مشاهده کانتینرها، مصرف منابع (CPU/RAM)، لاگ زنده، پاک‌سازی دیسک (`docker system df` / `prune`) و Start/Stop/Restart/Remove.
- **CI/CD واقعی متصل به گیتهاب:** تشخیص خودکار `Dockerfile` و `docker-compose.yml`، دیپلوی دستی، **GitHub Webhook** (با امضای HMAC-SHA256) و **Polling دوره‌ای** با استریم زنده لاگ بیلد (SSE).
- **نصب یک‌کلیکه سرویس‌های آماده و دیتابیس‌ها:** PostgreSQL، Redis، MariaDB، MongoDB، n8n، MinIO، Uptime Kuma، Memos، Vaultwarden و Adminer.
- **کنترل کامل روی `Caddyfile`:** ویرایشگر زنده `Caddyfile` با اعتبارسنجی قبل از اعمال، Reload خودکار، تاریخچه نسخه‌ها (Snapshot) و Rollback آنی — بدون اینکه کنترل دستی شما را بگیرد.
- **ابزار خط فرمان اختصاصی (`sokkan`):** مدیریت سریع استک، آپدیت، بکاپ، تمیزکاری دیسک و عیب‌یابی مستقیم از ترمینال سرور.
- **بومی‌سازی‌شده برای VPS ایران:** نصب داکر از مخزن اوبونتو، رجیستری میرورهای ایرانی، حذف وابستگی به Alpine APK در بیلد پنل، Swap دو گیگابایتی و مدیریت محدودیت رم.

### بودجه منابع (Resource Budget) و مقایسه با Portainer و Coolify

| پلتفرم | رم پایه (Idle) | کانتینرهای زیرساخت | حداقل VPS عملی | نقاط قوت و محدودیت |
| :--- | :--- | :--- | :--- | :--- |
| **سکان (Sokkan)** | ~۸۰ تا ۱۶۵ MB | ۲ (`sokkan-panel`, `caddy`) | ۱ vCPU / ۱–۲ GB RAM | ترکیب PaaS + CI/CD + Caddyfile زنده + CLI، بهینه برای VPSهای کم‌مصرف و شبکه ایران |
| **Portainer CE** | ~۴۰ تا ۱۰۰ MB *(بدون Proxy/CI)* | ۱ (`portainer`) | ۱ vCPU / ۱ GB RAM | مدیریت عمیق Docker/Swarm، اما بدون CI/CD گیتهاب، بدون Reverse Proxy و بدون SSL خودکار |
| **Coolify** | ~۷۰۰ MB تا ۱.۴ GB | ۵ تا ۷ *(Laravel, Postgres, Redis, Proxy...)* | ۲ vCPU / ۴ GB RAM | بسیار کامل و چندسروره، اما سنگین برای VPS دوگیگی، کنترل دستی محدود روی Proxy و حساس به تحریم در ایران |

**راهنمای انتخاب سایز VPS برای سکان:**
- **VPS یک گیگابایتی (+ ۲GB Swap):** مناسب اجرای سکان + ۲ تا ۳ سرویس سبک (سایت استاتیک، API سبک Go/Node، Memos، Vaultwarden).
- **VPS دو گیگابایتی (+ ۲GB Swap — هدف اصلی سکان):** بیش از ۱.۵GB رم آزاد؛ مناسب اجرای هم‌زمان چندین پروژه Node/Python + PostgreSQL + Redis + n8n.
- **VPS چهار گیگابایتی به بالا:** بدون محدودیت برای بیلدهای سنگین Next.js/Rust و تعداد زیاد میکروسرویس و دیتابیس.

---

## ۲. معماری کلی سیستم و جریان ترافیک

هر کاربر یک **شبکه شخصی اختصاصی** (`sokkan-owner-<hash>`) دارد و پروژه‌ها/سرویس‌های او به‌صورت خودکار روی همان شبکه اجرا می‌شوند؛ شبکه `web` برای ارتباط Caddy و پنل و سازگاری منابع قدیمی حفظ شده است. فقط کانتینر `caddy` پورت‌های `80` و `443` را روی سرور باز می‌کند و Caddy برای مسیریابی دامنه‌ها به شبکه شخصی/خصوصی هر منبع متصل می‌شود. مالک شبکه (یا ادمین) می‌تواند یک پروژه/سرویس مشخص را به شبکه دیگری متصل کند یا با «افزودن دسترسی کاربر» به کاربر دیگری اجازه دهد منابع خودش را به آن شبکه وصل کند.

```text
Internet / User / GitHub Webhook
          │
          ▼  (DNS / CDN — e.g. ArvanCloud)
┌──────────────────────────────────────────────────────────┐
│  Caddy v2 (container: caddy)  [ports: 80, 443, 443/udp]  │
│  - Auto SSL (Let's Encrypt)                              │
│  - Layer 1 Basic Auth on panel (except /api/webhooks/*)  │
│  - Reverse Proxy over Docker bridge network: "web"       │
└───────────┬──────────────────────────┬───────────────────┘
            │                          │
            ▼                          ▼
┌───────────────────────────┐  ┌─────────────────────────────┐
│ sokkan-panel (:3000)      │  │ Deployed Projects & Apps    │
│ - Express + React SPA     │  │ - sokkan-app1 (:80)         │
│ - SQLite (./data/panel.db)│  │ - sokkan-app2 (:3000)       │
│ - /var/run/docker.sock    │  │ - sokkan-postgres-db (:5432)│
│ - ./caddy:/etc/caddy (rw) │  │ (No host -p ports needed!)  │
└───────────────────────────┘  └─────────────────────────────┘
            │
            ▼ (Optional lightweight companion)
┌──────────────────────────────────────────────────────────┐
│ Optional: uptime-kuma (:3001)           [kuma.<domain>]  │
└──────────────────────────────────────────────────────────┘
```

### نکته بسیار مهم درباره پورت‌ها (چرا تداخل پیش نمی‌آید؟)
در حالت `Dockerfile`، سکان هنگام اجرای کانتینر پروژه از `-p` (پورت Host) استفاده **نمی‌کند**؛ فقط کانتینر را با نام یکتای `sokkan-<slug>` به شبکه شخصی مالک (یا شبکه خصوصی انتخاب‌شده) وصل می‌کند و Caddy را هم به همان شبکه متصل می‌کند.
- بنابراین می‌توانید هم‌زمان ۱۰ پروژه داشته باشید که همه داخل کانتینر خود روی پورت `80` یا `3000` گوش می‌دهند و **هیچ تداخلی رخ نمی‌دهد**؛ چون هر کانتینر IP و نام DNS اختصاصی خودش را دارد (`sokkan-app1:80`، `sokkan-app2:80`).
- **تنها موارد تداخل:**
  1. **دامنه تکراری در Caddy** (مثلاً دو پروژه یا سرویس با دامنه `app.example.com`) که سکان در سطح API جلوی آن را می‌گیرد (`409 Conflict`).
  2. **استفاده از `ports:` در `docker-compose.yml` پروژه‌ها:** اگر پروژه شما حالت `compose` دارد، بهتر است به‌جای `ports:` از `expose:` استفاده کند تا پورت‌های Host اشغال نشوند؛ سرویس وب انتخاب‌شده به‌صورت خودکار به شبکه اصلی متصل می‌شود.

---

## ۳. نقشه فایل‌های کد (Codebase Map)

### بک‌اند (Express + TypeScript + SQLite)
| مسیر فایل | مسئولیت |
| :--- | :--- |
| `/server.ts` | نقطه ورود سرور (پورت `3000`)؛ تعریف تمام روت‌های API، میدلور احراز هویت، مدیریت کوکی نشست ۳۰ روزه (`sokkan_session`)، Webhook گیتهاب (با `express.raw` قبل از `express.json`) و سرو فرانت‌اند در پروداکشن. |
| `/server/db.ts` | اتصال `better-sqlite3` در `data/panel.db` (با حالت WAL)، تعریف جداول (`settings`, `projects`, `deployments`, `services`, `private_networks`, `network_attachments`, `network_grants`, `caddy_snapshots`, `metric_samples`) و بارگذاری اولیه `Caddyfile` از دیسک. |
| `/server/crypto.ts` | هش رمز مدیر با `scrypt`، امضای توکن نشست با `HMAC-SHA256`، رمزنگاری اسرار (`AES-256-GCM`) برای توکن گیتهاب / Webhook Secret / Env پروژه، و اعتبارسنجی امضای `X-Hub-Signature-256` گیتهاب. |
| `/server/cicd.ts` | موتور کامل CI/CD: کلون/فچ گیت، نوشتن امن `.env` با پرمیشن `0600`، اجرای `docker build`/`docker run` یا `docker compose up -d --build`، پخش زنده لاگ‌ها روی `EventEmitter` برای SSE، و زمان‌بند پس‌زمینه (Polling گیتهاب هر ۳۰ ثانیه + نمونه‌برداری متریک سیستم هر ۶۰ ثانیه). |
| `/server/caddy.ts` | مدیریت `Caddyfile`؛ تولید خودکار بلوک `# BEGIN MANAGED ROUTES ... # END MANAGED ROUTES`، اعتبارسنجی و Reload زنده با اولویت `admin_api` ← **`docker_exec` (`docker exec caddy caddy validate/reload`)** ← `cli`، همراه با Rollback خودکار در صورت خطا. |
| `/server/docker.ts` | ارتباط با Docker Engine و اجرای امن دستورات Docker (`execFile` بدون shell injection) برای لیست کانتینرها، آمار زنده، لاگ کانتینر، فضای دیسک (`docker system df`)، پاک‌سازی ایمن (`prune`) و متریک‌های سیستم عامل (CPU/RAM/Disk). |
| `/server/github.ts` | پارس آدرس مخازن گیتهاب (HTTPS/SSH/owner-repo)، تحلیل خودکار مخزن از GitHub API (تشخیص `Dockerfile`/`compose`، استخراج `EXPOSE` و کلیدهای `.env.example`) و بررسی آخرین کامیت برای Polling. |
| `/server/templates.ts` | کاتالوگ سرویس‌ها و دیتابیس‌های آماده یک‌کلیکه (PostgreSQL، Redis، MariaDB، MongoDB، n8n، MinIO، Uptime Kuma، Memos، Vaultwarden، Adminer) و موتور راه‌اندازی آن‌ها با Volume دائمی و محدودیت رم/CPU/PID. |
| `/server/bootstrap.ts` | ژنراتور کاملاً انگلیسی فایل‌های آماده نصب (`bootstrap-vps.sh`، `docker-compose.yml`، `Dockerfile`) برای بخش «راه‌اندازی و بکاپ» پنل. |

### فرانت‌اند (React 19 + Vite + Tailwind CSS v4 — فارسی RTL)
| مسیر فایل | مسئولیت |
| :--- | :--- |
| `/src/App.tsx` | اسکلت اصلی پنل، سایدبار راست‌چین با لوگوی سکان، مدیریت تب‌ها، وضعیت احراز هویت و دراور سراسری لاگ دیپلوی. |
| `/src/components/SokkanLogo.tsx` | کامپوننت لوگوی سکان (ترکیب نهنگ/کانتینرهای Docker و نیمه بالایی سکان کشتی) با فال‌بک SVG. |
| `/public/sokkan-logo.svg` | نسخه برداری شفاف لوگو برای Favicon مرورگر و فال‌بک. |
| `/src/api.ts` | کلاینت `apiFetch` (ارسال خودکار کوکی و هدر `X-Panel-Token`) و کلاینت `streamDeploymentLogs` برای خواندن استریم SSE لاگ‌های بیلد. |
| `/src/types.ts` | تایپ‌های مشترک TypeScript بین فرانت‌اند و پاسخ‌های API. |
| `/src/components/AuthGate.tsx` | صفحه ورود و تنظیم رمز اولیه مدیر (لایه دوم احراز هویت). |
| `/src/components/OverviewPage.tsx` | داشبورد نمای کلی: مصرف زنده CPU/RAM/Disk، نمودار تاریخچه ۴ ساعت اخیر نمونه‌گیری داخلی (محلی)، بررسی آپدیت و لیست آخرین دیپلوی‌ها. |
| `/src/components/ProjectsPage.tsx` | مدیریت پروژه‌ها: فرم اتصال مخزن گیتهاب (پر شدن خودکار نام و اسلاگ از انتهای لینک ریپو)، ورود یکجای `.env`، تحلیل خودکار مخزن، ویرایش تنظیمات/Webhook و دراور زنده لاگ دیپلوی. |
| `/src/components/TemplatesPage.tsx` | کاتالوگ نصب یک‌کلیکه سرویس‌های آماده و دیتابیس‌ها با تولید خودکار رمز امن، نمایش رشته اتصال داخلی و کنترل Start/Stop/Restart/Redeploy/Delete. |
| `/src/components/ContainersPage.tsx` | جایگزین Portainer: لیست کانتینرهای داکر، آمار زنده مصرف، پاک‌سازی کش و ایمیج‌های قدیمی (`docker system df` / `prune`)، مشاهده لاگ و کنترل کانتینرها. |
| `/src/components/CaddyPage.tsx` | ویرایشگر زنده `Caddyfile` کلی، جدول مسیرهای مدیریت‌شده پروژه‌ها و سرویس‌ها، اعتبارسنجی، Reload و تاریخچه Rollback. |
| `/src/components/ProvisioningPage.tsx` | تولید اسکریپت راه‌اندازی VPS و خروجی/بازیابی بکاپ کامل رمزنگاری‌شده JSON تنظیمات پنل. |

### زیرساخت، CLI و استقرار (Deployment & CLI Files)
| فایل | توضیح |
| :--- | :--- |
| `/bin/sokkan` | ابزار خط فرمان سراسری `sokkan` (نصب‌شده در `/usr/local/bin/sokkan`) برای مدیریت استک، آپدیت، rollback، لاگ، Reload Caddy، بکاپ، تمیزکاری دیسک و عیب‌یابی (`doctor`). |
| `/Dockerfile` | بیلد دومرحله‌ای روی `node:22.22-bookworm-slim` (با فال‌بک میرور دبیان ابر آروان)، کپی باینری `docker` و `docker-compose` از `docker:29.10.2-cli` (بدون نیاز به Alpine APK) و نصب پکیج‌ها با `--legacy-peer-deps`. |
| `/docker-compose.yml` | استک کامل: `caddy:2.11.9`، `sokkan-panel`، و پروفایل اختیاری `kuma` (`louislam/uptime-kuma:2.5.13`) با محدودیت رم (`mem_limit`) و شبکه `web`. |
| `/bootstrap-vps.sh` | اسکریپت کاملاً انگلیسی نصب صفر تا صد روی VPS جدید اوبونتو/دبیان (سازگار با ایران): Swap ۲GB، فایروال UFW، نصب `docker.io` + `docker-compose-v2`، تنظیم رجیستری میرورهای ایرانی، ساخت `Caddyfile` اولیه و نصب دستور `sokkan`. |

---

## ۴. مدل امنیتی و تصمیمات کلیدی

1. **احراز هویت دولایه (Two-Layer Auth):**
   - **لایه اول (در لبه سرور توسط Caddy):** `basic_auth` روی دامنه پنل با هش `bcrypt`. مسیر `/api/webhooks/*` با `@panel_protected { not path /api/webhooks/* }` از Basic Auth مستثنی شده تا گیتهاب بتواند Webhook بفرستد (امنیت Webhook با امضای `HMAC-SHA256` تضمین می‌شود).
   - **لایه دوم (در اپلیکیشن سکان):** رمز عبور مدیر (هش‌شده با `scrypt` در SQLite یا تنظیم‌شده با `PANEL_ADMIN_PASSCODE`). پس از ورود، یک کوکی **`HttpOnly; SameSite=Lax`** (`sokkan_session`) با اعتبار **۳۰ روز** (`SESSION_TTL_DAYS`) ست می‌شود و در هدر هم از `X-Panel-Token` پشتیبانی می‌شود تا هرگز با هدر `Authorization: Basic` مرورگر تداخل نکند.

2. **ایزوله‌سازی شبکه‌ای کاربران:**
   - هر کاربر شبکه شخصی خودکار (`sokkan-owner-<hash>`) دارد و منابعش روی آن شبکه اجرا می‌شوند؛ کاربران دیگر به‌صورت پیش‌فرض به آن دسترسی ندارند.
   - ادمین یا مالک شبکه می‌تواند پروژه/سرویس یا کاربر مشخصی را به شبکه‌اش متصل کند؛ اتصال‌های شبکه در جدول `network_attachments` و دسترسی کاربران در `network_grants` نگهداری می‌شوند. منابع قدیمی به‌صورت خودکار به شبکه شخصی مالک هم متصل می‌شوند و پس از دیپلوی مجدد از `web` جدا می‌شوند. Caddy هم به‌صورت دوره‌ای به شبکه‌های منابع دارای دامنه متصل می‌شود.

3. **جلوگیری از نشت Secret از طریق `.env` مخزن:**
   - فایل `.env` داخل ریپو فقط در صورت regular file بودن (نه symlink)، داخل workspace بودن و حجم محدود خوانده و به مسیر مدیریت‌شده `data/project-envs/<slug>.env` کپی می‌شود؛ Docker هرگز مستقیم symlink را دنبال نمی‌کند.

4. **اعتبارسنجی امنیتی `dockerRunArgs`:**
   - پرچم‌های خطرناک (`--privileged`, `--cap-add`, `--network host`, `--pid=host`, `--volume`/`--mount`, `--env-file`, `--security-opt` و پرچم‌های دورزننده محدودیت منابع) رد می‌شوند.

5. **بکاپ و بازیابی:**
   - بکاپ JSON فقط با رمز عبور حداقل ۸ کاراکتری (AES-256-GCM) قابل تهیه است؛ رمز عبور در export/import یکسان (trim‌شده) پردازش می‌شود.
   - شبکه‌های شخصی خودکار در بخش `privateNetworks` صادر نمی‌شوند ولی نگاشت مالک آن‌ها (`personalNetworkOwners`) و دسترسی‌ها/اتصال‌های مربوط به آن‌ها صادر می‌شوند و در سرور مقصد پس از بازیابی به شبکه شخصی جدید همان کاربر نگاشت می‌شوند.

6. **چرا Reload کانتینر Caddy از طریق `docker exec` انجام می‌شود؟**
   - وقتی `sokkan-panel` از داخل شبکه داکر به `http://caddy:2019` درخواست می‌فرستد، Caddy Admin API به دلیل محافظت `Host` header درخواست با `Host: caddy:2019` را با `403 Forbidden` رد می‌کند.
   - برای حل دائمی و امن این مسئله، `server/caddy.ts` به‌طور خودکار وجود کانتینر `caddy` را بررسی کرده و اعتبارسنجی و Reload را مستقیم با `docker exec caddy caddy validate ...` و `docker exec caddy caddy reload ...` انجام می‌دهد (بدون نیاز به باز کردن Admin API روی شبکه).

7. **رمزنگاری داده‌های حساس در دیتابیس:**
   - توکن‌های GitHub، کلیدهای Webhook و متغیرهای `.env` پروژه‌ها قبل از ذخیره در `panel.db` با `AES-256-GCM` و کلید `DATA_ENCRYPTION_KEY` (موجود در `/opt/sokkan/.env`) رمزنگاری می‌شوند.
   - **مهم:** فایل `/opt/sokkan/.env` را در بکاپ امن نگه دارید؛ بدون `DATA_ENCRYPTION_KEY` اسرار رمزنگاری‌شده در `panel.db` قابل رمزگشایی نیستند.

---

## ۵. نکات حیاتی که در اجرای واقعی روی VPS ایران یاد گرفتیم

این مشکلات در دنیای واقعی رخ دادند و برای همیشه در کد حل شده‌اند:

1. **تحریم `download.docker.com` (`curl 403`):** اسکریپت `bootstrap-vps.sh` به‌جای `get.docker.com`، پکیج‌های `docker.io` و `docker-compose-v2` را مستقیم از مخزن رسمی اوبونتو نصب می‌کند و میرورهای `docker.arvancloud.ir` و `registry.docker.ir` را در `/etc/docker/daemon.json` ست می‌کند.
2. **مشکل TLS مخازن `dl-cdn.alpinelinux.org` در بیلد ایمیج:** `Dockerfile` از `node:22-alpine` به `node:22-bookworm-slim` تغییر کرد و باینری‌های `docker` و `docker-compose` با `COPY --from=docker:cli` کپی شدند تا بیلد روی سرور ایران سریع و پایدار باشد.
3. **تداخل Peer Dependency در `vite@8` و `esbuild`:** در `Dockerfile` از `npm install --no-audit --no-fund --legacy-peer-deps` استفاده می‌شود.
4. **دو برابر شدن ساب‌دامین (مثل `sokkan.ceqom.ir.ceqom.ir`):** در `bootstrap-vps.sh` تابع `resolve_fqdn` اضافه شده تا اگر کاربر نام کامل دامنه را وارد کرد، دوباره `BASE_DOMAIN` به انتهای آن چسبانده نشود.
5. **تکرار دامنه در `Caddyfile` (`ambiguous site definition`):** اگر دامنه‌ای را قبلاً دستی در `Caddyfile` تعریف کرده باشید و هم‌زمان در پروژه‌های سکان هم همان دامنه را فعال کنید، `caddy validate` قبل از خراب شدن سرویس خطا می‌دهد؛ کافی است بلوک دستی تکراری را از ویرایشگر Caddy حذف کنید.

---

## ۶. راهنمای عملیات روزمره روی VPS (Cheatsheet)

### استفاده از دستور سراسری `sokkan`
```bash
sokkan status              # وضعیت کانتینرها و مصرف رم/CPU
sokkan update              # دریافت آخرین نسخه و بیلد مجدد sokkan-panel
sokkan logs                # لاگ زنده پنل سکان
sokkan logs caddy 100      # لاگ زنده کانتینر Caddy
sokkan reload-caddy        # اعتبارسنجی و Reload زنده Caddyfile
sokkan prune               # پاک‌سازی ایمیج‌ها و کش بیلد بلااستفاده
sokkan backup [file.tar.gz|dir]  # تهیه بکاپ tar.gz از .env، caddy/ و snapshot سازگار data/panel.db
sokkan rollback [--force]         # بازگشت کد به کامیت پیش از آخرین آپدیت (دیتابیس/.env حفظ می‌شوند)
sokkan doctor              # عیب‌یابی سلامت سرور، داکر و Caddy
```

### تنظیم یک پروژه تست سریع (بدون نیاز به دانلود پکیج)
یک ریپو در گیتهاب با ۲ فایل بسازید:
- `Dockerfile`:
  ```dockerfile
  FROM caddy:2
  COPY index.html /usr/share/caddy/index.html
  EXPOSE 80
  ```
- `index.html`: هر صفحه HTML دلخواه.
- در DNS (مثلاً ابر آروان) یک رکورد `A` به IP سرور بسازید، در سکان ریپو را وصل کنید و دیپلوی بزنید.

---

## ۷. راهنمای توسعه و نقشه راه آینده (ادامه پروژه)

### اجرای محیط توسعه محلی
```bash
npm install --legacy-peer-deps
npm run dev      # اجرای Express + Vite روی پورت 3000
npm run lint     # بررسی تایپ‌های TypeScript (tsc --noEmit)
npm run build    # بیلد فرانت‌اند در dist/
```

### ایده اول برای توسعه بعدی: اتصال مستقیم به API ابر آروان (ArvanCloud CDN & DNS)
ساختار پیشنهادی برای پیاده‌سازی این ویژگی در آینده:
1. **ماژول جدید `/server/arvan.ts`:**
   - ذخیره امن `API Key` ابر آروان و `Base Domain` + `Server IP` در جدول `settings` با `encryptSecret()` (دقیقاً به الگوی `/server/crypto.ts`).
   - متدهای API ابر آروان (`https://napi.arvancloud.ir/cdn/4.0/domains/{domain}/dns-records`):
     - `listDnsRecords()` برای مشاهده رکوردهای موجود.
     - `upsertARecord(subdomain, ip, cloud)` برای ساخت یا آپدیت خودکار رکورد `A` هنگام افزودن دامنه به پروژه در سکان.
     - `deleteDnsRecord(recordId)` هنگام حذف پروژه (اختیاری).
     - `purgeCache(domain)` برای پاک‌سازی کش CDN پس از هر دیپلوی موفق در `server/cicd.ts`.
   - مدیریت هوشمند SSL: هنگام ساخت ساب‌دامین جدید، ابتدا رکورد با `cloud: false` ساخته شود تا Caddy گواهی Let's Encrypt بگیرد، و در صورت تمایل کاربر بعد از تأیید TLS، ابر CDN (`cloud: true`) روشن شود.
2. **روت‌های API در `/server.ts`:**
   - `GET/PUT /api/integrations/arvan`
   - `POST /api/integrations/arvan/sync-dns`
   - `POST /api/integrations/arvan/purge`
3. **رابط کاربری:**
   - یک چک‌باکس «ثبت خودکار رکورد DNS در ابر آروان» در مودال ساخت/ویرایش پروژه (`ProjectsPage.tsx`) و کارت تنظیمات API Key در تب **مدیریت Caddy** یا **راه‌اندازی و بکاپ**.

### سایر قابلیت‌های پیشنهادی آینده
- **اعلان دیپلوی (Notifications):** ارسال پیام موفقیت/خطای بیلد به تلگرام، بله یا Webhook دلخواه در پایان `executePipeline()` در `server/cicd.ts`.
- **تولید خودکار Webhook در گیتهاب:** اگر کاربر PAT با دسترسی `admin:repo_hook` داد، سکان خودش Webhook را در ریپوی گیتهاب ثبت کند.
- **بکاپ زمان‌بندی‌شده دیتابیس‌ها:** زمان‌بند `pg_dump` / `mysqldump` به دیسک یا MinIO/آروان.
