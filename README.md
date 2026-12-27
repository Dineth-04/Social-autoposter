# CSESS WhatsApp-to-Social-Media Auto-Poster

A lightweight, privacy-first Node.js automation bot that turns a single approved WhatsApp group flyer into synchronized posts across **Facebook Page**, **Instagram Business**, **LinkedIn**, and a **WhatsApp Channel** — running 24/7 at **Rs. 0 cost** using only free tiers.

---

## How to Use (For Non-Technical PR Members)

1. **Drop the flyer with its caption:** Send the flyer image (HD Photo or lossless PNG/JPG **Document**, under 8 MB, with a non-empty caption) into the approved WhatsApp group. **Nothing happens yet**, so your team can review the flyer and caption first.
2. **Reply to publish or schedule:** Reply directly to that flyer message with `#post` (publish immediately) or `#post @5pm` (schedule in `Asia/Colombo`). Because you reply to the flyer, its caption stays **100% untouched** — even captions starting with `5PM`, words like `soon`, or bottom `#hashtags`.
3. **Follow the reaction & live links reply:** The bot reacts (`⏳` working, `👀` awaiting confirmation, `✅` all done, `⚠️` partial, `❌` failed/cancelled/missed) and replies with the short code and direct clickable links (including when scheduled posts go live):
   ```text
   Post Results (P-01):
   ✅ Facebook: https://...
   ✅ Instagram: https://...
   ⏭️ LinkedIn (skipped)
   ✅ WhatsApp Channel: https://...
   ```

> **Ready-to-pin WhatsApp group message:**
> ```text
> 📌 Drop your flyer (HD or Document) with its caption, then reply to it with: #post (or #post @5pm)
> 🔍 Dry-run: reply #preview | Bot status: #status | All commands: #help
> ```

---

## WhatsApp Commands Reference

### Posting, Scheduling & Previewing *(reply to a flyer message)*

| Command | Purpose |
| :--- | :--- |
| `#post` | Publish immediately using the flyer's exact caption |
| `#post @5pm` / `#post @20:30` / `#post at 8pm` | Schedule in `Asia/Colombo` (`8pm`, `8:30pm`, `20:30`, `08:00`) |
| `#post now` | Skip the two-step confirmation step and publish immediately |
| `#post force` | Override the SHA-256 duplicate-flyer warning |
| `#post skip:linkedin` | Skip listed platforms (supports `fb`/`facebook`, `ig`/`instagram`, `li`/`linkedin`, `wa`/`whatsapp`/`channel`) |
| `#post skip:fb,ig` | Skip multiple platforms at once |
| `#post only:fb,wa` | Publish **only** to listed platforms (skips Cloudinary when neither FB nor IG is targeted) |
| `#preview` / `#preview @5pm` | Dry-run preview (dimensions, Instagram `4:5`–`1.91:1` note, target platforms — zero uploads or posts) |

Flags can be combined in any order (for example: `#post @8pm skip:linkedin force`).

### Queue, Status & Post Management *(standalone or reply)*

| Command | Purpose |
| :--- | :--- |
| `#status` | Compact uptime, WhatsApp status, queue counts, and token health check (10s cooldown, no secrets) |
| `#queue` | Numbered list of `awaiting_confirmation` and `scheduled` posts with short codes (`P-01`, `P-02`, ...) |
| `#reschedule P-01 @20:30` | Move a scheduled post to a new `Asia/Colombo` time (or reply `#reschedule 20:30` to the flyer) |
| `#cancel P-01` | Cancel a pending or scheduled post and delete its temp flyer (or reply `#cancel`) |
| `#retry P-01` | Retry **only failed** platforms (never duplicates `ok` posts; respects `ADMIN_SENDERS` & `429` cooldown) |
| `#retry P-01 linkedin` | Retry a single failed platform on a post |
| `#edit P-01 <new caption>` | Edit Facebook & WhatsApp Channel caption (reports manual edit required on IG & LinkedIn) |
| `#delete P-01` | Start two-step delete (`ADMIN_SENDERS` only when set) |
| `#delete confirm P-01 [platform]` | Confirm deletion within 2 minutes (all live platforms, or one platform only) |
| `#help` | Show the plain-language command guide in the group |

*(When `REQUIRE_CONFIRMATION=true`, or when a duplicate flyer is detected, reply `yes` / `confirm` or react `👍` to proceed, or reply `#cancel` to abort before `CONFIRM_TIMEOUT_MIN` expires.)*

---

## Architecture Flow

```text
1. PR member drops flyer (HD Photo or lossless Document) + caption in TARGET_GROUP_ID
   • Bot stays silent so the team can review first

2. Approved member replies to that flyer with "#post" (or "#post @5pm" / "#preview")
   ▼
   Baileys v7.3.1 Listener (src/whatsapp.js)
   • Drops DMs, status broadcasts & other groups BEFORE logging or reading content
   • Ignores bot's own messages, random chat & unsupported attachments
   • Enforces mandatory non-empty caption, magic bytes (JPEG/PNG/WebP), 8 MB cap, cooldown & dedup
   • Sends subtle emoji reactions (⏳ / 👀 / ✅ / ⚠️ / ❌) and friendly 1-line error hints (10s cooldown)
   │
   ├──► #preview: replies with dry-run summary & IG ratio check (no upload)
   ├──► Duplicate SHA-256 within DUPLICATE_WINDOW_HOURS (unless "force"): waits for yes / 👍
   ├──► REQUIRE_CONFIRMATION=true (unless "now"): saves to data/pending/, waits for yes / 👍
   └──► Scheduled (@5pm): saves flyer to data/pending/ & job to data/jobs.json
          • Missed ≤15 min on reboot: runs automatically + sends Post Results reply
          • Missed >15 min on reboot: marked failed, temp file deleted + sends WhatsApp missed alert
   ▼
3. Parallel Publisher Pipeline (src/pipeline.js) — Promise.allSettled()
   ├─► Cloudinary (keeps 100% original format/resolution; only if FB or IG targeted)
   │     ├─► Facebook Page (Meta Graph API v27.0) — untouched original PNG/JPG + permalink lookup
   │     └─► Instagram Business (2-step Media + Publish) — q_100 sRGB JPEG, blurred auto-pad if outside 4:5–1.91:1
   │     └─► finally: deleteTempFlyer(publicId) with CDN invalidation
   ├─► LinkedIn Profile (REST Images + Posts API 202611, raw bytes) — captures x-restli-id URN & URL
   └─► WhatsApp Channel (@newsletter) — captures message key & server_id for edit/delete
   ▼
4. Group Reply with Live Links + Bounded Atomic History (data/posts.json, P-01..P-N)
   • Local flyers retained ONLY while awaiting confirmation, scheduled, or needing retry
   • Auto-purged immediately on completion/cancel, or hourly past RETRY_CACHE_HOURS
   • Daily Token Health check (Meta /debug_token + 60-day LinkedIn countdown)
   • Hardened localhost dashboard (127.0.0.1:3000): List & Calendar views, CSV export, Retry/Cancel/Delete
```

### Free Stack (Rs. 0 Total Cost)

| Component | Tool / Service | Cost |
| :--- | :--- | :---: |
| WhatsApp Listener & Channel | `baileys@^7.3.1` (linked spare number) | Free |
| Temporary Media Hosting | Cloudinary Free Tier (auto-deleted after publish) | Free |
| Facebook & Instagram Publishing | Meta Graph API `v27.0` | Free |
| LinkedIn Publishing | LinkedIn REST API `202611` (`w_member_social`) | Free |
| Runtime & Dashboard | Node.js (ESM) + Express + Helmet + PM2 | Free |
| 24/7 Hosting | Laptop or Oracle Cloud Always Free VM (AMD micro 1 GB / Ampere A1) | Rs. 0 |

---

## Image Quality Tips

- **Send flyers as a WhatsApp Document** (or toggle `HD`) so WhatsApp never shrinks them before the bot receives them.
- **Facebook & LinkedIn** receive your **100% original untouched file** (lossless PNG stays PNG for crisp text; avoid WebP on LinkedIn).
- **Instagram** requires JPEG (`q_100` sRGB JPEG delivered via Cloudinary).
- **Best universal aspect ratios:** **`1:1` (`1080×1080` or `1200×1200`)** or **`4:5` (`1080×1350`)** — zero padding, zero blur, zero borders on all 4 platforms.

---

## Security & Privacy Features

- **Spare SIM isolation:** Dedicated spare WhatsApp number linked as a companion device (`auth_info_baileys/`, `chmod 0700`).
- **Target-group-only filter:** Messages are checked against `TARGET_GROUP_ID` **before** logging, storing, or reading any content. DMs, status updates, and other groups are silently discarded.
- **Role separation:** Optional `ALLOWED_SENDERS` (who can post) and `ADMIN_SENDERS` (who can run `#retry` / `#delete` and receive private token-expiry alerts).
- **Safe deletion & retries:** Two-step `#delete confirm` guard, concurrency lock preventing double retries, HTTP `429` cooldown protection, and IPv4-forced Instagram `DELETE`.
- **No media left behind:** Flyers validated in memory (`file-type` magic bytes, max `8 MB`), uploaded to Cloudinary with a random UUID `public_id`, and deleted inside `finally`. Local retry/scheduled flyers live in `data/pending/` (`chmod 0700`) and auto-purge after `RETRY_CACHE_HOURS`.
- **Secret & PII redaction:** Baileys uses `pino({ level: 'silent' })`. All logs, alerts, API responses, and WhatsApp replies pass through `logger.redact()` (stripping `Bearer` tokens, `access_token`, `api_secret`, `app_secret`, media keys, and phone numbers).
- **Hardened local dashboard:** Binds to `127.0.0.1`, timing-safe Basic Auth (`crypto.timingSafeEqual`), strict Helmet CSP, rate limits (`60/min` API, `10/min` retry/delete/cancel), UUID validation, HTTPS-only links (`rel="noopener noreferrer"`), formula-safe CSV export, pure-DOM Calendar view, and zero `innerHTML`.
- **Zero secrets in repo:** `.env`, `auth_info_baileys/`, `data/`, `logs/`, and `Meta.txt` are excluded by `.gitignore`.

---

## Setup Instructions

### 1. Install Dependencies & Configure `.env`
```bash
git clone https://github.com/Dineth-04/Social-autoposter.git
cd Social-autoposter
npm ci
cp .env.example .env
# Fill in your own credentials and JIDs in .env (never commit .env)
chmod 600 .env
```

Optional settings in `.env`:
- `REQUIRE_CONFIRMATION=false` (set `true` to require `yes` / `👍` before publishing)
- `CONFIRM_TIMEOUT_MIN=5`, `RETRY_CACHE_HOURS=24`, `DUPLICATE_WINDOW_HOURS=24` (`0` disables), `TOKEN_WARN_DAYS=7`
- `ADMIN_SENDERS=` (comma-separated JIDs allowed for `#retry` / `#delete` and token alerts)
- `WA_CHANNEL_PUBLIC_URL=` (optional HTTPS channel base URL for clickable WA Channel links)
- `LINKEDIN_TOKEN_ISSUED_AT=` (`YYYY-MM-DD`, tracks 60-day expiry countdown)
- `META_APP_ID=` & `META_APP_SECRET=` (enables Meta `/debug_token` health checks)

### 2. Link WhatsApp & Discover Chat JIDs
```bash
# Option A: Terminal QR code
node scripts/link-whatsapp.js

# Option B: Headless 8-digit pairing code (for SSH/VM setup)
PAIRING_PHONE_NUMBER=9477XXXXXXX node scripts/link-whatsapp.js

# List joined Group JIDs and Channel metadata to paste into .env
node scripts/list-chats.js
```

### 3. Run Local Security, Feature & Service Tests
```bash
npm run check
node scripts/security-check.js
node scripts/test-features.js
node scripts/test-qol.js

# Optional live standalone service checks (uses a local sample JPEG)
node scripts/test-wa-channel.js sample.jpg
node scripts/test-cloudinary.js sample.jpg
node scripts/test-fb.js sample.jpg
node scripts/test-ig.js sample.jpg
node scripts/test-linkedin.js sample.jpg
```

### 4. Run Locally or Deploy 24/7
- **Local:**
  ```bash
  npm start
  # Open http://127.0.0.1:3000 and sign in with DASHBOARD_USER / DASHBOARD_PASSWORD
  ```
- **24/7 on Oracle Cloud Always Free (PM2):**
  See [deploy/DEPLOY.md](deploy/DEPLOY.md) and [deploy/ecosystem.config.cjs](deploy/ecosystem.config.cjs) for SSH hardening, firewall rules, `pm2-logrotate`, reboot persistence, and SSH-tunnel dashboard access (`ssh -N -L 3000:127.0.0.1:3000 botuser@VM_IP`).

---

## Troubleshooting

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| Bot ignores image sent with `#post` inside caption | Bot uses reply-only workflow | Send the flyer with its normal caption first, then reply `#post` (or `#post @5pm`) to it. |
| `Caption is required` reply | Flyer has no caption attached | Resend the flyer with a caption, then reply `#post`. |
| `LinkedIn daily share limit reached` | LinkedIn's rolling 24h API quota hit | Wait ~24 hours or use `#post skip:linkedin` while testing. |
| `401` / `Token expired or unauthorized` | Expired token or wrong `LINKEDIN_PERSON_URN` | Refresh token in `.env`. For LinkedIn, verify `LINKEDIN_PERSON_URN` matches `urn:li:person:<sub>` from `GET /v2/userinfo`. |
| Instagram delete fails mentioning `instagram_manage_contents` | Token lacks delete permission scope | Enable `instagram_manage_contents` in Meta App settings and regenerate `META_PAGE_ACCESS_TOKEN`. |
| Side blur/padding on Instagram | Flyer ratio is outside `4:5`–`1.91:1` (e.g. `3:4` or `9:16`) | Export flyers at `1:1` (`1080×1080`) or `4:5` (`1080×1350`) for zero padding on every platform. |
| WhatsApp stops responding after ~14 days | Companion device expired (spare phone offline) | Open WhatsApp on the spare SIM phone at least once every 14 days, or re-link with `node scripts/link-whatsapp.js --relink`. |
| Judge / evaluator number cannot trigger `#post` | Sender missing from `ALLOWED_SENDERS` | Leave `ALLOWED_SENDERS=` empty in `.env` during live evaluation, then restart. |
