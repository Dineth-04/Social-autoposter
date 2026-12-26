const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_EXACT = new Set([
  'token',
  'secret',
  'password',
  'api_key',
  'apikey',
  'authorization',
  'mediakey',
  'media_key',
  'directpath',
  'direct_path',
  'fileencsha256',
  'file_enc_sha256',
  'access_token',
  'api_secret',
  'cloudinary_api_secret',
  'cloudinary_api_key',
  'meta_page_access_token',
  'linkedin_access_token',
  'dashboard_password',
  'cookie',
  'set-cookie',
]);

const SENSITIVE_KEY_PATTERN = /(token|secret|password|api_?key|authorization|media_?key|cookie)/i;

const KNOWN_SECRET_ENV_KEYS = [
  'DASHBOARD_PASSWORD',
  'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET',
  'META_PAGE_ACCESS_TOKEN',
  'META_APP_SECRET',
  'LINKEDIN_ACCESS_TOKEN',
];

function isSensitiveKey(key) {
  const lower = String(key).toLowerCase();
  return SENSITIVE_KEY_EXACT.has(lower) || SENSITIVE_KEY_PATTERN.test(lower);
}

function redactString(input) {
  let out = String(input);

  // Strip literal values of any loaded secret env vars if present
  for (const envKey of KNOWN_SECRET_ENV_KEYS) {
    const val = process.env[envKey];
    if (val && val.length >= 6 && out.includes(val)) {
      out = out.split(val).join(REDACTED);
    }
  }

  // Cloudinary connection URIs: cloudinary://api_key:api_secret@cloud_name
  out = out.replace(/cloudinary:\/\/[^:@\s]+:[^@\s]+@/gi, `cloudinary://${REDACTED}:${REDACTED}@`);

  // Authorization headers (e.g., "Authorization: Bearer xxx" or "Authorization: Basic xxx")
  out = out.replace(/(authorization["']?\s*[:=]\s*["']?)(?:bearer|basic)\s+[^\s"',;}]+/gi, `$1${REDACTED}`);
  out = out.replace(/(authorization["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, `$1${REDACTED}`);

  // Standalone Bearer tokens
  out = out.replace(/\bbearer\s+[A-Za-z0-9\-._~+/=]{6,}/gi, `Bearer ${REDACTED}`);

  // Query parameters containing access_token, token, api_key, secret, signature
  out = out.replace(
    /([?&](?:access_token|token|api_key|apikey|api_secret|secret|signature|appsecret_proof)=)[^&\s"'#]+/gi,
    `$1${REDACTED}`
  );

  // Inline key=value or "key":"value" secrets
  out = out.replace(
    /(["']?(?:api_?secret|app_?secret|api_?key|access_?token|password|media_?key|client_?secret)["']?\s*[:=]\s*["']?)[^"',\s}&]+/gi,
    `$1${REDACTED}`
  );

  // WhatsApp personal phone JIDs (preserve @g.us and @newsletter identifiers conceptually, mask user JID digits)
  out = out.replace(/\b(\d{6,15})@(s\.whatsapp\.net|c\.us|lid)\b/gi, '[PHONE_REDACTED]@$2');

  // International phone numbers (e.g. +94771234567 or +94 77 123 4567)
  out = out.replace(/\+\d[\d\s\-()]{7,18}\d/g, '[PHONE_REDACTED]');

  return out;
}

function redactValue(value, seen, depth) {
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return redactString(value);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (depth > 8) {
    return '[MAX_DEPTH]';
  }

  if (value instanceof Error) {
    const errObj = {
      name: value.name,
      message: redactString(value.message || ''),
    };
    if (value.code) errObj.code = redactString(String(value.code));
    if (value.status) errObj.status = value.status;
    if (value.stack) errObj.stack = redactString(value.stack);
    return errObj;
  }

  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
    return `[Buffer ${value.length} bytes]`;
  }

  if (value instanceof Uint8Array) {
    return `[Uint8Array ${value.byteLength} bytes]`;
  }

  if (typeof value !== 'object') {
    return String(value);
  }

  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen, depth + 1));
  }

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactValue(val, seen, depth + 1);
    }
  }
  return out;
}

/**
 * Redacts secrets, tokens, Authorization headers, access_token query params,
 * Cloudinary secrets, media keys, sensitive object keys, and phone numbers.
 */
export function redact(objOrString) {
  return redactValue(objOrString, new WeakSet(), 0);
}

/**
 * Returns a redacted, single-line error message suitable for logs or API responses.
 */
export function safeErrorMessage(err) {
  if (!err) return 'Unknown error';
  let raw;
  if (typeof err === 'string') {
    raw = err;
  } else if (err instanceof Error) {
    raw = err.message || err.name || 'Error';
  } else if (typeof err === 'object') {
    raw =
      err.message ||
      err.error?.message ||
      err.http_code && `HTTP ${err.http_code}` ||
      JSON.stringify(redact(err));
  } else {
    raw = String(err);
  }
  return redactString(raw).slice(0, 500);
}

const LOG_LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function getThreshold() {
  const configured = (process.env.LOG_LEVEL || 'info').toLowerCase();
  return LOG_LEVELS[configured] ?? LOG_LEVELS.info;
}

function emit(level, message, meta) {
  if ((LOG_LEVELS[level] ?? 20) < getThreshold()) return;

  const entry = {
    time: new Date().toISOString(),
    level,
    msg: redact(String(message)),
  };

  if (meta !== undefined) {
    entry.data = redact(meta);
  }

  const line = JSON.stringify(entry);
  if (level === 'error') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

export const logger = {
  debug(message, meta) {
    emit('debug', message, meta);
  },
  info(message, meta) {
    emit('info', message, meta);
  },
  warn(message, meta) {
    emit('warn', message, meta);
  },
  error(message, meta) {
    emit('error', message, meta);
  },
  child(bindings = {}) {
    const safeBindings = redact(bindings);
    return {
      debug: (message, meta) => emit('debug', message, { ...safeBindings, ...(meta !== undefined ? { meta } : {}) }),
      info: (message, meta) => emit('info', message, { ...safeBindings, ...(meta !== undefined ? { meta } : {}) }),
      warn: (message, meta) => emit('warn', message, { ...safeBindings, ...(meta !== undefined ? { meta } : {}) }),
      error: (message, meta) => emit('error', message, { ...safeBindings, ...(meta !== undefined ? { meta } : {}) }),
    };
  },
};
