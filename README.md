# CSESS WhatsApp-to-Social-Media Auto-Poster

A lightweight, privacy-first Node.js automation bot that turns a single approved WhatsApp group message into synchronized posts across **Facebook Page**, **Instagram Business**, **LinkedIn**, and a **WhatsApp Channel** — running 24/7 at **Rs. 0 cost** using only free tiers.

---

## How to Use (For Non-Technical PR Members)

1. **Post now:** Send the flyer image (JPEG, PNG, or WebP, under 8 MB) in the approved WhatsApp group with a caption starting with `#post` (e.g., `#post Join us this Friday! 🚀 #CSESS`).
2. **Schedule or preview (optional):** Put an `Asia/Colombo` time right after `#post` (e.g., `#post 8pm Join us this Friday!` or `#post 20:30`). Use `#preview` to test formatting and Instagram aspect-ratio fit without posting, or `skip:linkedin` / `only:fb,wa` to target specific platforms.
3. **Follow the reactions & reply:** The bot reacts on your message (`⏳` working, `👀` awaiting confirmation, `✅` all done, `⚠️` partial, `❌` failed/cancelled) and replies with the short post code and per-platform status:
   ```text
   Post Results (P-01):
   ✅ Facebook
   ✅ Instagram
   ⏭️ LinkedIn (skipped)
   ✅ WhatsApp Channel
   ```

> **Ready-to-pin WhatsApp group message:**
> ```text
> 📌 To publish a flyer to FB, IG, LinkedIn & Channel, send the image starting with: #post Your caption here
> ⏰ Schedule in Sri Lanka time: #post 8pm Your caption | Preview safely: #preview Your caption | All commands: #help
> ```

### WhatsApp Commands Reference

| Command | Purpose |
| :--- | :--- |
| `#post <caption>` | Validate and publish (or ask for confirmation if `REQUIRE_CONFIRMATION=true`) |
| `#post now <caption>` | Skip the two-step confirmation prompt and publish immediately |
| `#post 8pm <caption>` | Schedule in `Asia/Colombo` (`8pm`, `8:30pm`, `20:30`, `08:00`) |
| `#post skip:linkedin <caption>` | Skip listed platforms (`fb`, `ig`, `li`, `wa` / `channel`) |
| `#post only:fb,wa <caption>` | Publish **only** to listed platforms (skips Cloudinary if neither FB nor IG is targeted) |
| `#preview <caption>` | Dry-run check (dimensions, Instagram `4:5`–`1.91:1` padding note, cleaned caption — zero uploads) |
| `#queue` | List pending confirmation & scheduled posts with short codes (`P-01`, `P-02`, ...) |
| `#reschedule P-01 20:30` | Move a scheduled post (or reply `#reschedule 20:30` to the flyer) |
| `#cancel P-01` | Cancel a pending/scheduled post and delete its temp flyer (or reply `#cancel`) |
| `#retry P-01 [platform]` | Retry **only failed** platforms (respects `ADMIN_SENDERS`, never duplicates `ok` posts) |
| `#edit P-01 <new caption>` | Edit Facebook & WhatsApp Channel caption (reports manual edit required on IG/LinkedIn) |
| `#delete P-01 [platform]` | Two-step confirmed delete (`#delete confirm P-01`, `ADMIN_SENDERS` only if set) |
| `#help` | Show plain-language command guide in the group |

*(When `REQUIRE_CONFIRMATION=true`, reply `yes` / `confirm` or react `👍` to publish; expires automatically after `CONFIRM_TIMEOUT_MIN` minutes.)*

---

## Architecture Flow

```text
PR Member sends image + "#post ..." (or "#preview ...") in TARGET_GROUP_ID
  │
  ▼
1. Baileys v7.3.1 Listener (src/whatsapp.js)
   • Drops DMs, status broadcasts & other groups BEFORE logging or reading content
   • Ignores bot's own messages, non-images & random chat not matching known commands
   • Checks magic bytes (JPEG/PNG/WebP), 8 MB cap, cooldown & persisted dedup store
   • Adds emoji reaction feedback (⏳ / 👀 / ✅ / ⚠️ / ❌)
  │
  ├──► If #preview: replies with dry-run summary & IG aspect-ratio check (no upload)
  ├──► If REQUIRE_CONFIRMATION=true: saves to data/pending/ (chmod 0700), waits for yes / 👍
  ├──► If scheduled (#post 8pm): saves flyer to data/pending/ & job to data/jobs.json
  │
  ▼
2. Parallel Publisher Pipeline (src/pipeline.js) — Promise.allSettled()
   ├─► Cloudinary (temp HTTPS sRGB JPEG padded to 4:5–1.91:1; only if FB or IG targeted)
   │     ├─► Facebook Page (Meta Graph API v27.0) — captures post_id & photoId
   │     └─► Instagram Business (2-step Media + Publish) — IPv4-forced DELETE
   │     └─► finally: deleteTempFlyer(publicId) with CDN invalidation
   ├─► LinkedIn Profile (REST Images + Posts API 202611, raw bytes) — captures x-restli-id URN
   └─► WhatsApp Channel (@newsletter) — captures message key & server_id for edit/delete
  │
  ▼
3. Group Reply + Bounded Atomic History (data/posts.json, short codes P-01..P-N)
   • Local flyers retained ONLY while awaiting confirmation, scheduled, or needing retry
   • Auto-purged immediately on completion/cancel, or hourly past RETRY_CACHE_HOURS
   • Proactive daily Token Health check (Meta /debug_token + 60-day LinkedIn countdown)
   • Hardened localhost dashboard (127.0.0.1:3000, Basic Auth, filters, Retry/Cancel/Delete)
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

## Security & Privacy Features

- **Spare SIM isolation:** Dedicated spare WhatsApp number linked as a companion device (`auth_info_baileys/`, `chmod 0700`).
- **Target-group-only filter:** Messages are checked against `TARGET_GROUP_ID` **before** logging, storing, or reading any content. DMs, status updates, and other groups are silently discarded.
- **Role separation:** Optional `ALLOWED_SENDERS` (who can post) and `ADMIN_SENDERS` (who can run `#retry` / `#delete` and receive private token-expiry alerts).
- **Safe deletion & retries:** Two-step `#delete confirm` guard, concurrency lock preventing double retries, HTTP `429` cooldown protection, and IPv4-forced Instagram `DELETE`.
- **No media left behind:** Flyers are validated in memory (`file-type` magic-byte check, max `8 MB`), uploaded to Cloudinary with a random UUID `public_id`, and deleted inside `finally`. Local retry/scheduled flyers live in `data/pending/` (`chmod 0700`) and auto-purge after `RETRY_CACHE_HOURS`.
- **Secret & PII redaction:** Baileys uses `pino({ level: 'silent' })`. All logs, alerts, API responses, and WhatsApp replies pass through `logger.redact()` (stripping `Bearer` tokens, `access_token`, `api_secret`, `app_secret`, media keys, and phone numbers).
- **Hardened local dashboard:** Binds to `127.0.0.1`, timing-safe Basic Auth (`crypto.timingSafeEqual`), strict Helmet CSP, rate limits (`60/min` API, `10/min` retry/delete/cancel), UUID validation, Token Health banner, status filter chips, and zero `innerHTML`.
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

Optional workflow & health settings in `.env`:
- `REQUIRE_CONFIRMATION=false` (set `true` to require `yes` / `👍` before publishing)
- `CONFIRM_TIMEOUT_MIN=5`, `RETRY_CACHE_HOURS=24`, `TOKEN_WARN_DAYS=7`
- `ADMIN_SENDERS=` (comma-separated JIDs allowed for `#retry` / `#delete` and token alerts)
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
| `401` / `Token expired or unauthorized` on Meta or LinkedIn | Expired access token or wrong `LINKEDIN_PERSON_URN` | Refresh token in `.env`. For LinkedIn, verify `LINKEDIN_PERSON_URN` matches `urn:li:person:<sub>` from `GET /v2/userinfo`. |
| Instagram delete fails mentioning `instagram_manage_contents` | Token lacks delete permission scope | Enable `instagram_manage_contents` in Meta App settings and regenerate `META_PAGE_ACCESS_TOKEN`. |
| Instagram rejects image / aspect ratio error | Unsupported format, >8 MB, or ratio outside `4:5`–`1.91:1` | Send JPEG, PNG, or WebP under `8 MB`. Run `#preview` first to check padding; Cloudinary auto-pads tall/wide flyers. |
| WhatsApp stops responding after ~14 days | Companion device expired because the spare SIM phone was offline | Open WhatsApp on the spare SIM phone at least once every 14 days, or re-link with `node scripts/link-whatsapp.js --relink`. |
| Duplicate test post ignored silently | Same message ID is cached in `data/seen-messages.json` | Send a fresh message in WhatsApp instead of replaying the same message ID. |
| Judge / evaluator number cannot trigger `#post` | Sender is not listed in `ALLOWED_SENDERS` | Leave `ALLOWED_SENDERS=` empty in `.env` during live evaluation so any member in `TARGET_GROUP_ID` can trigger `#post`, then restart. |
