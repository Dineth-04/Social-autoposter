import 'dotenv/config';
import path from 'node:path';

const REQUIRED_KEYS = [
  'DASHBOARD_USER',
  'DASHBOARD_PASSWORD',
  'TARGET_GROUP_ID',
  'TARGET_CHANNEL_ID',
  'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET',
  'FB_PAGE_ID',
  'IG_USER_ID',
  'META_PAGE_ACCESS_TOKEN',
  'LINKEDIN_ACCESS_TOKEN',
  'LINKEDIN_PERSON_URN',
];

function parsePositiveInt(raw, fallback, keyName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const num = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid configuration: ${keyName} must be a positive integer.`);
  }
  return num;
}

function parseNonNegativeInt(raw, fallback, keyName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const num = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid configuration: ${keyName} must be a non-negative integer.`);
  }
  return num;
}

function parseCsvList(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Loads and validates configuration from an environment map.
 * Throws a clear error listing missing keys without printing any secret values.
 */
export function loadConfig(env = process.env) {
  const missing = REQUIRED_KEYS.filter((key) => {
    const value = env[key];
    return typeof value !== 'string' || value.trim() === '';
  });

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. ` +
        'Copy .env.example to .env and fill in the required values.'
    );
  }

  const host = (env.HOST || '127.0.0.1').trim();
  const port = parsePositiveInt(env.PORT, 3000, 'PORT');
  if (port > 65535) {
    throw new Error('Invalid configuration: PORT must be between 1 and 65535.');
  }

  const maxImageMb = parsePositiveInt(env.MAX_IMAGE_MB, 8, 'MAX_IMAGE_MB');
  const postCooldownMs = parseNonNegativeInt(
    env.POST_COOLDOWN_MS,
    10000,
    'POST_COOLDOWN_MS'
  );
  const timezone = (env.TIMEZONE || 'Asia/Colombo').trim();

  // Validate timezone early so node-cron / Intl never fails silently later
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone });
  } catch {
    throw new Error(`Invalid configuration: TIMEZONE "${timezone}" is not a valid IANA timezone.`);
  }

  const dataDir = path.resolve(process.cwd(), 'data');
  const authDir = path.resolve(process.cwd(), 'auth_info_baileys');

  return Object.freeze({
    dashboard: Object.freeze({
      user: env.DASHBOARD_USER.trim(),
      password: env.DASHBOARD_PASSWORD,
      host,
      port,
    }),
    whatsapp: Object.freeze({
      targetGroupId: env.TARGET_GROUP_ID.trim(),
      targetChannelId: env.TARGET_CHANNEL_ID.trim(),
      allowedSenders: Object.freeze(parseCsvList(env.ALLOWED_SENDERS)),
      postCooldownMs,
      authDir,
    }),
    cloudinary: Object.freeze({
      cloudName: env.CLOUDINARY_CLOUD_NAME.trim(),
      apiKey: env.CLOUDINARY_API_KEY.trim(),
      apiSecret: env.CLOUDINARY_API_SECRET.trim(),
    }),
    meta: Object.freeze({
      fbPageId: env.FB_PAGE_ID.trim(),
      igUserId: env.IG_USER_ID.trim(),
      pageAccessToken: env.META_PAGE_ACCESS_TOKEN.trim(),
      apiVersion: (env.META_API_VERSION || 'v27.0').trim(),
    }),
    linkedin: Object.freeze({
      accessToken: env.LINKEDIN_ACCESS_TOKEN.trim(),
      personUrn: env.LINKEDIN_PERSON_URN.trim(),
      apiVersion: (env.LINKEDIN_API_VERSION || '202611').trim(),
    }),
    timezone,
    maxImageMb,
    maxImageBytes: maxImageMb * 1024 * 1024,
    paths: Object.freeze({
      dataDir,
      pendingDir: path.join(dataDir, 'pending'),
      historyFile: path.join(dataDir, 'posts.json'),
      schedulesFile: path.join(dataDir, 'jobs.json'),
    }),
  });
}

export const config = loadConfig();
