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

function parseBoolean(raw, fallback = false, keyName = '') {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  throw new Error(`Invalid configuration: ${keyName} must be true or false.`);
}

function parseOptionalDate(raw, keyName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  const val = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) {
    throw new Error(`Invalid configuration: ${keyName} must use YYYY-MM-DD format.`);
  }
  const parsed = new Date(`${val}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid configuration: ${keyName} is not a valid calendar date.`);
  }
  return val;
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
  const requireConfirmation = parseBoolean(
    env.REQUIRE_CONFIRMATION,
    false,
    'REQUIRE_CONFIRMATION'
  );
  const confirmTimeoutMin = parsePositiveInt(
    env.CONFIRM_TIMEOUT_MIN,
    5,
    'CONFIRM_TIMEOUT_MIN'
  );
  const retryCacheHours = parsePositiveInt(
    env.RETRY_CACHE_HOURS,
    24,
    'RETRY_CACHE_HOURS'
  );
  const tokenWarnDays = parsePositiveInt(
    env.TOKEN_WARN_DAYS,
    7,
    'TOKEN_WARN_DAYS'
  );
  const duplicateWindowHours = parseNonNegativeInt(
    env.DUPLICATE_WINDOW_HOURS,
    24,
    'DUPLICATE_WINDOW_HOURS'
  );
  const rawWaChannelUrl = (env.WA_CHANNEL_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const waChannelPublicUrl =
    rawWaChannelUrl && rawWaChannelUrl.startsWith('https://') ? rawWaChannelUrl : '';
  const linkedinTokenIssuedAt = parseOptionalDate(
    env.LINKEDIN_TOKEN_ISSUED_AT,
    'LINKEDIN_TOKEN_ISSUED_AT'
  );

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
      publicChannelUrl: waChannelPublicUrl,
      allowedSenders: Object.freeze(parseCsvList(env.ALLOWED_SENDERS)),
      adminSenders: Object.freeze(parseCsvList(env.ADMIN_SENDERS)),
      postCooldownMs,
      authDir,
    }),
    workflow: Object.freeze({
      requireConfirmation,
      confirmTimeoutMin,
      retryCacheHours,
      tokenWarnDays,
      duplicateWindowHours,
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
      appId: (env.META_APP_ID || '').trim(),
      appSecret: (env.META_APP_SECRET || '').trim(),
    }),
    linkedin: Object.freeze({
      accessToken: env.LINKEDIN_ACCESS_TOKEN.trim(),
      personUrn: env.LINKEDIN_PERSON_URN.trim(),
      apiVersion: (env.LINKEDIN_API_VERSION || '202611').trim(),
      tokenIssuedAt: linkedinTokenIssuedAt,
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
