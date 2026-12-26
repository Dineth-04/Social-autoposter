# CSESS WhatsApp-to-Social-Media Auto-Poster

A lightweight, privacy-first Node.js automation bot that turns a single approved WhatsApp group message into synchronized posts across **Facebook Page**, **Instagram Business**, **LinkedIn**, and a **WhatsApp Channel** — running 24/7 at **Rs. 0 cost** using only free tiers.

---

## How to Use (For Non-Technical PR Members)

1. **Post now:** Send the flyer image (JPEG, PNG, or WebP, under 8 MB) in the approved WhatsApp group with a caption starting with `#post` (e.g., `#post Join us this Friday! 🚀 #CSESS`).
2. **Schedule for later (optional):** Put an `Asia/Colombo` time right after `#post` (e.g., `#post 8pm Join us this Friday!` or `#post 20:30`). Invalid times like `#post soon` are rejected politely with an example instead of posting by mistake.
3. **Check the confirmation reply:** Within ~15–25 seconds, the bot replies directly to your message showing `✅` or `❌` for every platform:
   ```text
   Post Results:
   ✅ Facebook
   ✅ Instagram
   ✅ LinkedIn
   ✅ WhatsApp Channel
   ```

> **Ready-to-pin WhatsApp group message:**
> ```text
> 📌 To publish a flyer to FB, IG, LinkedIn & Channel, send the image starting with: #post Your caption here
> ⏰ To schedule in Sri Lanka time, add a time right after: #post 8pm Your caption here (or #post 20:30)
> ```

---

## Architecture Flow

```text
PR Member sends image + "#post ..." in TARGET_GROUP_ID
  │
  ▼
1. Baileys v7.3.1 Listener (src/whatsapp.js)
   • Drops DMs, status broadcasts & other groups BEFORE logging or reading content
   • Ignores bot's own messages, non-images & random chat without "#post"
   • Checks magic bytes (JPEG/PNG/WebP), 8 MB cap, cooldown & dedup store
  │
  ├──► If scheduled (#post 8pm): saves flyer to data/pending/ (chmod 0700)
  │    and job metadata to data/jobs.json -> fires at Asia/Colombo time
  │
  ▼
2. Parallel Publisher Pipeline (src/pipeline.js) — Promise.allSettled()
   ├─► Cloudinary (temp HTTPS sRGB JPEG padded to 4:5–1.91:1)
   │     ├─► Facebook Page (Meta Graph API v27.0)
   │     └─► Instagram Business (2-step Media + Publish)
   │     └─► finally: deleteTempFlyer(publicId) with CDN invalidation
   ├─► LinkedIn Profile (REST Images + Posts API 202611, raw bytes)
   └─► WhatsApp Channel (@newsletter)
  │
  ▼
3. Group Confirmation Reply + Bounded Atomic History (data/posts.json)
   • Private localhost status dashboard (127.0.0.1:3000, Basic Auth + Retry)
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

- **Spare SIM isolation:** Runs on a dedicated spare WhatsApp number linked as a companion device (`auth_info_baileys/`, `chmod 0700`).
- **Target-group-only filter:** Incoming messages are checked against `TARGET_GROUP_ID` **before** logging, storing, or reading any content. DMs, status updates, and other groups are silently discarded.
- **No media left behind:** Flyers are validated in memory (`file-type` magic-byte check, max `8 MB`), uploaded to Cloudinary with a random UUID `public_id`, and deleted inside a `finally` block right after FB/IG finish.
- **Secret & PII redaction:** Baileys runs with `pino({ level: 'silent' })`. All logs, API responses, and WhatsApp replies pass through `logger.redact()` to strip `Bearer` tokens, `access_token` query params, secrets, media keys, and phone numbers.
- **Hardened local dashboard:** Binds to `127.0.0.1` by default, protected by timing-safe HTTP Basic Auth (`crypto.timingSafeEqual`), strict Helmet CSP, rate limits (`60/min` API, `10/min` retry), UUID param validation, and XSS-safe `textContent` rendering (zero `innerHTML`).
- **Zero secrets in repo:** `.env`, `auth_info_baileys/`, `data/`, `logs/`, and local notes are excluded by `.gitignore`.

---

## Setup Instructions

### 1. Install Dependencies & Configure `.env`
```bash
git clone <YOUR_REPO_URL>
cd <repo-folder>
npm ci
cp .env.example .env
# Fill in your own credentials and JIDs in .env (never commit .env)
chmod 600 .env
```

### 2. Link WhatsApp & Discover Chat JIDs
```bash
# Option A: Terminal QR code
node scripts/link-whatsapp.js

# Option B: Headless 8-digit pairing code (for SSH/VM setup)
PAIRING_PHONE_NUMBER=9477XXXXXXX node scripts/link-whatsapp.js

# List joined Group JIDs and Channel metadata to paste into .env
node scripts/list-chats.js
```

### 3. Run Local Security & Service Tests
```bash
npm run check
node scripts/security-check.js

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
  See [deploy/DEPLOY.md](deploy/DEPLOY.md) and [deploy/ecosystem.config.cjs](deploy/ecosystem.config.cjs) for full SSH hardening, firewall rules, `pm2-logrotate`, reboot persistence, and SSH-tunnel dashboard access (`ssh -N -L 3000:127.0.0.1:3000 botuser@VM_IP`).

---

## Troubleshooting

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `401` / `Token expired or unauthorized` on Meta or LinkedIn | Expired access token or wrong `LINKEDIN_PERSON_URN` | Refresh the token in `.env`. For LinkedIn, verify `LINKEDIN_PERSON_URN` matches `urn:li:person:<sub>` from `GET /v2/userinfo`. |
| Instagram rejects image / aspect ratio error | Unsupported format, >8 MB, or aspect ratio outside `4:5`–`1.91:1` | Send JPEG, PNG, or WebP under `8 MB`. Cloudinary automatically pads tall/wide flyers to `4:5` or `1.91:1` sRGB JPEG. |
| WhatsApp stops responding after ~14 days | Companion device expired because the spare SIM phone was offline | Open WhatsApp on the spare SIM phone at least once every 14 days, or re-link with `node scripts/link-whatsapp.js --relink`. |
| Duplicate test post ignored silently | Same message ID is cached in `data/seen-messages.json` | Send a fresh message in WhatsApp instead of replaying the same message ID. |
| Judge / evaluator number cannot trigger `#post` | Sender is not listed in `ALLOWED_SENDERS` | Leave `ALLOWED_SENDERS=` empty in `.env` during live evaluation so any member in `TARGET_GROUP_ID` can trigger `#post`, then restart. |
