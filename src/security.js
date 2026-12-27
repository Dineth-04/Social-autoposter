import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileTypeFromBuffer } from 'file-type';

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export const MAX_CAPTION_LENGTH = 2200; // Matches Instagram caption cap
export const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB (Instagram API cap)
export const DEFAULT_SEEN_LIMIT = 500;
export const DEFAULT_HOURLY_POST_LIMIT = 20;

const POST_COMMAND_PREFIX_RE = /^\s*#(post|preview)(?:\s+|$)/i;

// Optional inline schedule token immediately following command/flags:
// e.g. "@5pm", "at 8pm", "8pm", "8:30 pm", "@20:30", "20:30"
const LEADING_SCHEDULE_TOKEN_RE =
  /^\s*(?:@|at\s+)?(?:(?:\d{4}-\d{2}-\d{2}[T\s]+)?(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\s?[ap]m)?|(?:1[0-2]|0?[1-9])\s?[ap]m)(?:\s+|$)/i;

const PLATFORM_ALIAS_MAP = {
  fb: 'facebook',
  facebook: 'facebook',
  ig: 'instagram',
  instagram: 'instagram',
  li: 'linkedin',
  linkedin: 'linkedin',
  wa: 'whatsapp',
  whatsapp: 'whatsapp',
  wa_channel: 'whatsapp',
  channel: 'whatsapp',
};

/**
 * Validates an image buffer purely in memory by checking size and real file
 * magic bytes via file-type. Never writes untrusted files to disk and never
 * trusts declared MIME types or file extensions.
 */
export async function validateImageBuffer(buffer, maxBytes = DEFAULT_MAX_IMAGE_BYTES) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Image payload is empty or invalid.');
  }

  if (buffer.length > maxBytes) {
    const maxMb = (maxBytes / (1024 * 1024)).toFixed(1);
    throw new Error(`Image exceeds maximum allowed size of ${maxMb} MB.`);
  }

  const detected = await fileTypeFromBuffer(buffer);
  if (!detected || !ALLOWED_IMAGE_MIME_TYPES.has(detected.mime)) {
    throw new Error(
      `Unsupported image format${detected?.mime ? ` (${detected.mime})` : ''}. Allowed formats: image/jpeg, image/png, image/webp.`
    );
  }

  return {
    mime: detected.mime,
    ext: detected.ext,
    bytes: buffer.length,
  };
}

/**
 * Pure-JS in-memory image dimension parser for PNG, JPEG, and WebP (zero native deps).
 * Returns { width, height, aspectRatio } or null if dimensions cannot be parsed.
 */
export function getImageDimensions(buffer, mimeType = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return null;

  const mime = String(mimeType || '').toLowerCase();

  try {
    // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20, big-endian uint32)
    if (
      (mime === 'image/png' ||
        (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)) &&
      buffer.length >= 24
    ) {
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      if (width > 0 && height > 0) {
        return { width, height, aspectRatio: width / height };
      }
    }

    // JPEG: scan segments for SOF markers (0xFFC0..0xFFCF excluding DHT/JPG/DAC)
    if (
      mime === 'image/jpeg' ||
      (buffer[0] === 0xff && buffer[1] === 0xd8)
    ) {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) break;
        const marker = buffer[offset + 1];
        // Padding 0xFF bytes
        if (marker === 0xff) {
          offset += 1;
          continue;
        }
        // SOS or EOI reached before SOF
        if (marker === 0xda || marker === 0xd9) break;
        const segLen = buffer.readUInt16BE(offset + 2);
        if (segLen < 2) break;

        const isSof =
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 &&
          marker !== 0xc8 &&
          marker !== 0xcc;
        if (isSof && offset + 9 <= buffer.length) {
          const height = buffer.readUInt16BE(offset + 5);
          const width = buffer.readUInt16BE(offset + 7);
          if (width > 0 && height > 0) {
            return { width, height, aspectRatio: width / height };
          }
          break;
        }
        offset += 2 + segLen;
      }
    }

    // WebP: RIFF....WEBP followed by VP8X, VP8L, or VP8 chunk
    if (
      (mime === 'image/webp' ||
        (buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
          buffer.subarray(8, 12).toString('ascii') === 'WEBP')) &&
      buffer.length >= 30
    ) {
      const chunk = buffer.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8X' && buffer.length >= 30) {
        const width = 1 + buffer.readUIntLE(24, 3);
        const height = 1 + buffer.readUIntLE(27, 3);
        if (width > 0 && height > 0) {
          return { width, height, aspectRatio: width / height };
        }
      } else if (chunk === 'VP8L' && buffer.length >= 25) {
        const b1 = buffer[21];
        const b2 = buffer[22];
        const b3 = buffer[23];
        const b4 = buffer[24];
        const width = 1 + (((b2 & 0x3f) << 8) | b1);
        const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
        if (width > 0 && height > 0) {
          return { width, height, aspectRatio: width / height };
        }
      } else if (chunk === 'VP8 ' && buffer.length >= 30) {
        const width = buffer.readUInt16LE(26) & 0x3fff;
        const height = buffer.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) {
          return { width, height, aspectRatio: width / height };
        }
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Evaluates image dimensions against Instagram's accepted 4:5 (0.8) to 1.91:1 range.
 */
export function analyzeInstagramAspectRatio(dimensions) {
  if (!dimensions || !dimensions.width || !dimensions.height) {
    return {
      aspectRatio: null,
      status: 'unknown',
      paddingNote: 'Dimensions unreadable. Cloudinary will pad only if outside 4:5 to 1.91:1.',
    };
  }

  const ar = dimensions.width / dimensions.height;
  if (ar < 0.8) {
    return {
      aspectRatio: ar,
      status: 'pad_tall',
      paddingNote: `Ratio ${ar.toFixed(2)}:1 is taller than 4:5. Cloudinary will pad sides to 4:5 with a blurred background.`,
    };
  }
  if (ar > 1.91) {
    return {
      aspectRatio: ar,
      status: 'pad_wide',
      paddingNote: `Ratio ${ar.toFixed(2)}:1 is wider than 1.91:1. Cloudinary will pad top/bottom to 1.91:1 with a blurred background.`,
    };
  }
  return {
    aspectRatio: ar,
    status: 'ok',
    paddingNote: `Ratio ${ar.toFixed(2)}:1 fits Instagram (4:5 to 1.91:1). No padding needed.`,
  };
}

/**
 * Checks whether a caption starts with "#post" or "#preview" (case-insensitive).
 */
export function isPostCommandCaption(rawCaption) {
  if (typeof rawCaption !== 'string') return false;
  return POST_COMMAND_PREFIX_RE.test(rawCaption);
}

const ALL_CANONICAL_PLATFORMS = ['facebook', 'instagram', 'linkedin', 'whatsapp'];

/**
 * Parses leading "#post" or "#preview" command, optional "now" confirmation bypass,
 * optional platform flags (skip:<list>, only:<list>, --fb/--ig/--li/--wa), and
 * optional schedule token (e.g. "8pm", "20:30").
 *
 * Unknown platform names return { isCommand: true, error: '...' } so callers can
 * reply politely instead of leaving flags inside the published caption.
 */
export function extractPostCommand(rawCaption) {
  if (typeof rawCaption !== 'string') {
    return {
      isCommand: false,
      command: null,
      error: null,
      skipConfirm: false,
      targetPlatforms: null,
      scheduleToken: null,
      caption: '',
    };
  }

  const cmdMatch = rawCaption.match(POST_COMMAND_PREFIX_RE);
  if (!cmdMatch) {
    return {
      isCommand: false,
      command: null,
      error: null,
      skipConfirm: false,
      targetPlatforms: null,
      scheduleToken: null,
      caption: '',
    };
  }

  const command = cmdMatch[1].toLowerCase();
  let remainder = rawCaption.slice(cmdMatch[0].length);
  let skipConfirm = false;
  let force = false;
  let scheduleToken = null;
  const onlySet = new Set();
  const skipSet = new Set();
  let hasOnlyFlag = false;

  // Consume optional leading flags in any order
  for (let i = 0; i < 12; i += 1) {
    const trimmed = remainder.replace(/^[ \t]+/, '');
    if (!trimmed) {
      remainder = '';
      break;
    }

    // Check "now" bypass flag (e.g. "#post now ...")
    const nowMatch = trimmed.match(/^now(?:\s+|$)/i);
    if (nowMatch && !skipConfirm && !scheduleToken) {
      skipConfirm = true;
      remainder = trimmed.slice(nowMatch[0].length);
      continue;
    }

    // Check "force" duplicate-override flag (e.g. "#post force ...")
    const forceMatch = trimmed.match(/^force(?:\s+|$)/i);
    if (forceMatch && !force && !scheduleToken) {
      force = true;
      remainder = trimmed.slice(forceMatch[0].length);
      continue;
    }

    // Check "only:<list>" flag (validate every item)
    const onlyMatch = trimmed.match(/^only:([^\s]+)(?:\s+|$)/i);
    if (onlyMatch) {
      hasOnlyFlag = true;
      const parts = onlyMatch[1].split(',').map((p) => p.trim()).filter(Boolean);
      if (parts.length === 0) {
        return {
          isCommand: true,
          command,
          error: 'Empty only: list. Supported platforms: fb, ig, li, wa (e.g. #post only:fb,wa).',
          skipConfirm,
          targetPlatforms: null,
          scheduleToken,
          caption: '',
        };
      }
      for (const part of parts) {
        const mapped = PLATFORM_ALIAS_MAP[part.toLowerCase()];
        if (!mapped) {
          return {
            isCommand: true,
            command,
            error: `Unknown platform "${part}" in only:. Supported: fb, ig, li, wa (e.g. #post only:fb,wa).`,
            skipConfirm,
            targetPlatforms: null,
            scheduleToken,
            caption: '',
          };
        }
        onlySet.add(mapped);
      }
      remainder = trimmed.slice(onlyMatch[0].length);
      continue;
    }

    // Check "skip:<list>" flag (validate every item)
    const skipMatch = trimmed.match(/^skip:([^\s]+)(?:\s+|$)/i);
    if (skipMatch) {
      const parts = skipMatch[1].split(',').map((p) => p.trim()).filter(Boolean);
      if (parts.length === 0) {
        return {
          isCommand: true,
          command,
          error: 'Empty skip: list. Supported platforms: fb, ig, li, wa (e.g. #post skip:linkedin).',
          skipConfirm,
          targetPlatforms: null,
          scheduleToken,
          caption: '',
        };
      }
      for (const part of parts) {
        const mapped = PLATFORM_ALIAS_MAP[part.toLowerCase()];
        if (!mapped) {
          return {
            isCommand: true,
            command,
            error: `Unknown platform "${part}" in skip:. Supported: fb, ig, li, wa (e.g. #post skip:linkedin or #post skip:fb,ig).`,
            skipConfirm,
            targetPlatforms: null,
            scheduleToken,
            caption: '',
          };
        }
        skipSet.add(mapped);
      }
      remainder = trimmed.slice(skipMatch[0].length);
      continue;
    }

    // Check "--fb", "--ig", "--li", "--wa" flags
    const dashFlagMatch = trimmed.match(/^--([^\s]+)(?:\s+|$)/i);
    if (dashFlagMatch) {
      const mapped = PLATFORM_ALIAS_MAP[dashFlagMatch[1].toLowerCase()];
      if (!mapped) {
        return {
          isCommand: true,
          command,
          error: `Unknown flag "--${dashFlagMatch[1]}". Supported: fb, ig, li, wa (e.g. #post only:fb,wa).`,
          skipConfirm,
          targetPlatforms: null,
          scheduleToken,
          caption: '',
        };
      }
      hasOnlyFlag = true;
      onlySet.add(mapped);
      remainder = trimmed.slice(dashFlagMatch[0].length);
      continue;
    }

    // Check leading schedule token (only once, and never after explicit "now")
    if (!scheduleToken && !skipConfirm) {
      const schedMatch = trimmed.match(LEADING_SCHEDULE_TOKEN_RE);
      if (schedMatch) {
        scheduleToken = schedMatch[0].trim().replace(/^(?:@|at\s+)/i, '').trim();
        remainder = trimmed.slice(schedMatch[0].length);
        continue;
      }
    }

    remainder = trimmed;
    break;
  }

  let targetPlatforms = null;
  if (hasOnlyFlag || skipSet.size > 0) {
    const base = hasOnlyFlag ? [...onlySet] : [...ALL_CANONICAL_PLATFORMS];
    const filtered = base.filter((p) => !skipSet.has(p));
    if (filtered.length === 0) {
      return {
        isCommand: true,
        command,
        error: 'No target platforms left after applying only:/skip: flags. At least one platform must be selected.',
        skipConfirm,
        targetPlatforms: null,
        scheduleToken,
        caption: '',
      };
    }
    targetPlatforms = filtered;
  }

  return {
    isCommand: true,
    command,
    error: null,
    skipConfirm,
    force,
    targetPlatforms,
    scheduleToken,
    caption: sanitizeCaption(remainder),
  };
}

/**
 * Sanitizes a social media caption:
 * - normalizes line endings to \n
 * - strips null bytes and stray ASCII control characters
 * - strips invisible bidi override / zero-width spoofing characters
 * - preserves emojis, punctuation, hashtags, and line breaks
 * - caps caption length cleanly
 */
export function sanitizeCaption(rawCaption, maxLength = MAX_CAPTION_LENGTH) {
  if (typeof rawCaption !== 'string') return '';

  const cleaned = rawCaption
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // Remove null bytes and ASCII control chars except tab (\x09) and newline (\x0A)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    // Remove invisible bidi override / zero-width spoofing characters
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    // Trim trailing spaces on each line without collapsing intentional paragraphs
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();

  if (cleaned.length <= maxLength) {
    return cleaned;
  }

  // Slice on Unicode code points so multi-byte emojis are never split mid-pair
  const codePoints = Array.from(cleaned);
  if (codePoints.length <= maxLength) {
    return cleaned;
  }
  return `${codePoints.slice(0, Math.max(0, maxLength - 3)).join('').trimEnd()}...`;
}

/**
 * Timing-safe string comparison using SHA-256 digests so lengths never leak via timing.
 */
export function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Verifies HTTP Basic Auth credentials in constant time.
 */
export function verifyBasicAuthHeader(authHeader, expectedUser, expectedPassword) {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Basic ')) {
    return false;
  }

  let decoded;
  try {
    decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
  } catch {
    return false;
  }

  const sepIdx = decoded.indexOf(':');
  if (sepIdx === -1) return false;

  const providedUser = decoded.slice(0, sepIdx);
  const providedPass = decoded.slice(sepIdx + 1);

  return (
    timingSafeEqualString(providedUser, expectedUser) &&
    timingSafeEqualString(providedPass, expectedPassword)
  );
}

/**
 * Bounded in-memory Set helper (FIFO eviction) used for tracking bot-sent
 * message IDs so the bot ignores its own replies and never loops.
 */
export function createBoundedIdSet(maxSize = 500) {
  const ids = new Set();

  return {
    has(id) {
      if (!id) return false;
      return ids.has(String(id));
    },
    add(id) {
      if (!id) return;
      const strId = String(id);
      if (ids.has(strId)) return;
      if (ids.size >= maxSize) {
        const oldest = ids.values().next().value;
        if (oldest !== undefined) ids.delete(oldest);
      }
      ids.add(strId);
    },
    size() {
      return ids.size;
    },
  };
}

/**
 * Per-group cooldown and hourly cap rate limiter.
 * Defaults to 10s cooldown and max 20 posts per hour.
 */
export function createCooldownLimiter(
  cooldownMs = 10_000,
  maxKeys = 500,
  maxPerHour = DEFAULT_HOURLY_POST_LIMIT
) {
  const lastSeen = new Map();
  const hourlyBuckets = new Map();
  const ONE_HOUR_MS = 60 * 60 * 1000;

  return {
    checkAndMark(key) {
      const now = Date.now();
      const normalizedKey = String(key || 'global');

      // 1. Cooldown check
      const prev = lastSeen.get(normalizedKey);
      if (prev !== undefined && now - prev < cooldownMs) {
        return {
          allowed: false,
          reason: 'cooldown',
          retryAfterMs: cooldownMs - (now - prev),
        };
      }

      // 2. Hourly cap check
      const bucket = (hourlyBuckets.get(normalizedKey) || []).filter(
        (ts) => now - ts < ONE_HOUR_MS
      );
      if (bucket.length >= maxPerHour) {
        const oldestInWindow = bucket[0];
        return {
          allowed: false,
          reason: 'hourly_limit',
          retryAfterMs: Math.max(1000, ONE_HOUR_MS - (now - oldestInWindow)),
        };
      }

      if (lastSeen.size >= maxKeys) {
        const oldestKey = lastSeen.keys().next().value;
        if (oldestKey !== undefined) {
          lastSeen.delete(oldestKey);
          hourlyBuckets.delete(oldestKey);
        }
      }

      bucket.push(now);
      hourlyBuckets.set(normalizedKey, bucket);
      lastSeen.set(normalizedKey, now);

      return { allowed: true, reason: null, retryAfterMs: 0 };
    },
    size() {
      return lastSeen.size;
    },
  };
}

/**
 * Bounded in-memory deduplication store with TTL to prevent duplicate publishing
 * on WhatsApp reconnects or retries.
 */
export function createDeduplicationStore({ ttlMs = 60 * 60 * 1000, maxEntries = 1000 } = {}) {
  const entries = new Map();

  function prune(now) {
    for (const [key, expiresAt] of entries) {
      if (expiresAt <= now) {
        entries.delete(key);
      }
    }
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  }

  return {
    has(key) {
      if (!key) return false;
      const now = Date.now();
      const expiresAt = entries.get(String(key));
      if (expiresAt === undefined) return false;
      if (expiresAt <= now) {
        entries.delete(String(key));
        return false;
      }
      return true;
    },
    add(key) {
      if (!key) return false;
      const now = Date.now();
      prune(now);
      const strKey = String(key);
      if (entries.has(strKey)) return false;
      entries.set(strKey, now + ttlMs);
      return true;
    },
    delete(key) {
      if (!key) return;
      entries.delete(String(key));
    },
    size() {
      prune(Date.now());
      return entries.size;
    },
  };
}

async function atomicWriteSeenIds(filePath, idsArray) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify({ ids: idsArray }, null, 2);

  let handle;
  try {
    handle = await fs.open(tmpPath, 'w', 0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Bounded deduplication Set persisted atomically to data/seen-messages.json
 * so reconnects or VM restarts never double-post the same WhatsApp message.
 */
export function createPersistentDeduplicationStore({
  filePath,
  maxEntries = DEFAULT_SEEN_LIMIT,
} = {}) {
  const ids = new Set();
  let loaded = false;
  let writeChain = Promise.resolve();

  async function init() {
    if (loaded) return ids.size;
    if (!filePath) {
      loaded = true;
      return 0;
    }
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed?.ids) ? parsed.ids : [];
      for (const id of list.slice(-maxEntries)) {
        if (typeof id === 'string' && id.trim()) {
          ids.add(id.trim());
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Leave empty on unreadable file; next write will recreate it cleanly
      }
    }
    loaded = true;
    return ids.size;
  }

  function persist() {
    if (!filePath) return writeChain;
    const snapshot = Array.from(ids).slice(-maxEntries);
    writeChain = writeChain
      .then(() => atomicWriteSeenIds(filePath, snapshot))
      .catch(() => {});
    return writeChain;
  }

  return {
    init,
    has(id) {
      if (!id) return false;
      return ids.has(String(id));
    },
    async add(id) {
      if (!id) return false;
      if (!loaded) await init();
      const strId = String(id);
      if (ids.has(strId)) return false;
      if (ids.size >= maxEntries) {
        const oldest = ids.values().next().value;
        if (oldest !== undefined) ids.delete(oldest);
      }
      ids.add(strId);
      await persist();
      return true;
    },
    size() {
      return ids.size;
    },
    async clear() {
      const cleared = ids.size;
      ids.clear();
      loaded = true;
      await persist();
      return cleared;
    },
  };
}

/**
 * Computes a short SHA-256 content hash for image/caption deduplication.
 */
export function computeContentHash(buffer, caption = '') {
  return crypto
    .createHash('sha256')
    .update(buffer)
    .update('\0')
    .update(caption, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

/**
 * Computes the full SHA-256 hex digest of an image buffer purely in memory.
 */
export function computeImageSha256(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Strictly validates that a value is a safe HTTPS URL (rejects javascript:, data:, http:).
 */
export function isSafeHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed.startsWith('https://')) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}
