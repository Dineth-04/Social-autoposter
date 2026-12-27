import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import cron from 'node-cron';
import { logger, redact } from './logger.js';

export const MAX_POST_HISTORY = 100;
export const PLATFORM_KEYS = ['facebook', 'instagram', 'linkedin', 'whatsapp'];

export const POST_LIFECYCLE_STATUSES = new Set([
  'awaiting_confirmation',
  'scheduled',
  'publishing',
  'completed',
  'partial',
  'failed',
  'cancelled',
  'deleted',
]);

const PLATFORM_STATUSES = new Set([
  'pending',
  'ok',
  'failed',
  'skipped',
  'deleted',
]);

const PROTECTED_CACHE_STATUSES = new Set([
  'awaiting_confirmation',
  'scheduled',
]);

const DUPLICATE_ELIGIBLE_STATUSES = new Set([
  'completed',
  'partial',
  'scheduled',
  'awaiting_confirmation',
]);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function sanitizeHttpsUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('https://')) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && parsed.hostname ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Atomically writes JSON data to disk by writing to "<filePath>.tmp", syncing,
 * and renaming into place so crashes never corrupt JSON state.
 */
export async function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  const tmpPath = `${filePath}.tmp`;
  const payload = JSON.stringify(data, null, 2);

  let handle;
  try {
    handle = await fs.open(tmpPath, 'w', 0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Safely reads a JSON file, returning fallback if missing or corrupted.
 */
export async function readJsonFile(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn('Failed to parse JSON store file; using fallback', {
        file: path.basename(filePath),
      });
    }
    return fallback;
  }
}

/**
 * Hashes a WhatsApp sender JID into a short non-reversible identifier so raw
 * phone numbers are never stored or leaked on the dashboard API.
 */
export function hashSenderJid(senderJid) {
  if (!senderJid || typeof senderJid !== 'string') return null;
  const normalized = senderJid.trim().toLowerCase();
  if (!normalized) return null;
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
}

function formatPostCode(seq) {
  return `p${seq}`;
}

function parseCodeSeq(code) {
  if (typeof code !== 'string') return 0;
  const m = code.trim().match(/^(?:P-?|#)?(\d+)$/i);
  return m ? Number.parseInt(m[1], 10) : 0;
}

function sanitizePreview(text, maxLen = 200) {
  if (typeof text !== 'string') return '';
  const safe = String(redact(text)).replace(/\s+/g, ' ').trim();
  const codePoints = Array.from(safe);
  if (codePoints.length <= maxLen) return safe;
  return `${codePoints.slice(0, Math.max(0, maxLen - 3)).join('').trimEnd()}...`;
}

function sanitizeTriggerMsgKey(key) {
  if (!key || typeof key !== 'object') return null;
  const out = {};
  if (typeof key.id === 'string' && key.id) out.id = key.id;
  if (typeof key.remoteJid === 'string' && key.remoteJid) out.remoteJid = key.remoteJid;
  if (typeof key.fromMe === 'boolean') out.fromMe = key.fromMe;
  if (typeof key.participant === 'string' && key.participant) out.participant = key.participant;
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeExtra(extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return {};
  const redacted = redact(extra);
  return redacted && typeof redacted === 'object' && !Array.isArray(redacted)
    ? redacted
    : {};
}

function normalizePlatformEntry(entry) {
  const rawStatus = entry?.status || 'pending';
  let status = 'pending';
  if (rawStatus === 'ok' || rawStatus === 'published') status = 'ok';
  else if (PLATFORM_STATUSES.has(rawStatus)) status = rawStatus;

  const remoteId =
    typeof entry?.remoteId === 'string' && entry.remoteId.trim()
      ? entry.remoteId.trim()
      : null;

  const rawError = entry?.error ?? entry?.reason ?? null;
  const error =
    rawError !== null && rawError !== undefined && String(rawError).trim()
      ? String(redact(String(rawError))).slice(0, 160)
      : null;

  const attempts =
    Number.isInteger(entry?.attempts) && entry.attempts >= 0 ? entry.attempts : 0;

  const lastAttemptAt =
    typeof entry?.lastAttemptAt === 'string' && entry.lastAttemptAt
      ? entry.lastAttemptAt
      : null;

  const extra = sanitizeExtra(entry?.extra);
  const url = sanitizeHttpsUrl(entry?.url ?? extra?.url);
  if (url) {
    extra.url = url;
  } else {
    delete extra.url;
  }

  return {
    status,
    remoteId,
    url,
    extra,
    error,
    attempts,
    lastAttemptAt,
  };
}

function sanitizePlatformMap(platforms = {}) {
  const out = {};
  for (const key of PLATFORM_KEYS) {
    const legacyEntry =
      key === 'whatsapp' && platforms.whatsapp === undefined && platforms.whatsapp_channel !== undefined
        ? platforms.whatsapp_channel
        : platforms[key];
    out[key] = normalizePlatformEntry(legacyEntry);
  }
  return out;
}

function deriveLifecycleStatus(explicitStatus, platforms = {}) {
  if (
    explicitStatus === 'awaiting_confirmation' ||
    explicitStatus === 'scheduled' ||
    explicitStatus === 'publishing' ||
    explicitStatus === 'cancelled' ||
    explicitStatus === 'deleted'
  ) {
    return explicitStatus;
  }

  const entries = Object.values(platforms);
  if (entries.length === 0) return 'failed';
  const statuses = entries.map((e) => e.status);

  if (statuses.every((s) => s === 'deleted')) return 'deleted';
  if (statuses.every((s) => s === 'ok' || s === 'skipped') && statuses.some((s) => s === 'ok')) {
    return 'completed';
  }
  if (statuses.some((s) => s === 'ok') && statuses.some((s) => s === 'failed')) {
    return 'partial';
  }
  if (statuses.some((s) => s === 'failed')) return 'failed';
  if (statuses.some((s) => s === 'ok')) return 'partial';
  if (POST_LIFECYCLE_STATUSES.has(explicitStatus)) return explicitStatus;
  return 'failed';
}

function resolveContainedFile(baseDir, filename) {
  const resolvedBase = path.resolve(baseDir);
  const safeName = path.basename(String(filename || ''));
  if (!safeName || safeName === '.' || safeName === '..') {
    return null;
  }
  const target = path.resolve(resolvedBase, safeName);
  if (!target.startsWith(`${resolvedBase}${path.sep}`)) {
    return null;
  }
  return target;
}

/**
 * Bounded JSON post history store (max 100 latest posts) using atomic writes.
 * Keeps metadata needed for partial retry, cancel, edit, and delete while
 * never storing tokens, auth headers, raw phone numbers, or raw error objects.
 */
export function createPostStore(filePath, { maxPosts = MAX_POST_HISTORY } = {}) {
  let posts = [];
  let nextSeq = 1;
  let loaded = false;
  let writeChain = Promise.resolve();
  let cleanupTask = null;

  async function ensureLoaded() {
    if (loaded) return;
    const raw = await readJsonFile(filePath, { nextSeq: 1, posts: [] });

    // Backwards-compatible load for legacy array-format data/posts.json
    if (Array.isArray(raw)) {
      posts = raw.slice(0, maxPosts);
      const maxExisting = posts.reduce((acc, p) => Math.max(acc, parseCodeSeq(p?.code)), 0);
      nextSeq = Math.max(posts.length + 1, maxExisting + 1);
      // Backfill short codes for legacy entries lacking one
      for (let i = posts.length - 1; i >= 0; i -= 1) {
        if (!posts[i].code) {
          posts[i].code = formatPostCode(posts.length - i);
        }
      }
    } else if (raw && typeof raw === 'object' && Array.isArray(raw.posts)) {
      posts = raw.posts.slice(0, maxPosts);
      const maxExisting = posts.reduce((acc, p) => Math.max(acc, parseCodeSeq(p?.code)), 0);
      nextSeq = Math.max(
        Number.isInteger(raw.nextSeq) && raw.nextSeq > 0 ? raw.nextSeq : 1,
        maxExisting + 1
      );
    } else {
      posts = [];
      nextSeq = 1;
    }

    loaded = true;
  }

  function enqueueWrite() {
    const snapshot = {
      nextSeq,
      posts: posts.slice(0, maxPosts),
    };
    writeChain = writeChain
      .then(() => atomicWriteJson(filePath, snapshot))
      .catch((err) => {
        logger.error('Failed to persist post history store', {
          error: err instanceof Error ? err.message : 'write error',
        });
      });
    return writeChain;
  }

  function cloneRecord(rec) {
    const platforms = sanitizePlatformMap(rec.platforms);
    const status = deriveLifecycleStatus(rec.status, platforms);
    return {
      id: rec.id,
      code: rec.code || null,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt || rec.createdAt,
      scheduledFor: rec.scheduledFor || null,
      status,
      captionPreview: rec.captionPreview || '',
      triggerMsgKey: sanitizeTriggerMsgKey(rec.triggerMsgKey),
      senderHash: typeof rec.senderHash === 'string' && rec.senderHash ? rec.senderHash : null,
      imageHash:
        typeof rec.imageHash === 'string' && SHA256_HEX_RE.test(rec.imageHash)
          ? rec.imageHash.toLowerCase()
          : null,
      pendingFile:
        typeof rec.pendingFile === 'string' && rec.pendingFile
          ? path.basename(rec.pendingFile)
          : null,
      pendingMimeType:
        typeof rec.pendingMimeType === 'string' && rec.pendingMimeType
          ? rec.pendingMimeType
          : null,
      platforms,
      cloudinaryCleaned: Boolean(rec.cloudinaryCleaned),
    };
  }

  async function runRetryCacheCleanup({ pendingDir, retryCacheHours = 24, nowMs = Date.now() }) {
    await ensureLoaded();
    const maxAgeMs = retryCacheHours * 60 * 60 * 1000;
    let removedCount = 0;
    let storeDirty = false;
    const activeFiles = new Set();

    // 1. Clean expired pendingFile references on non-protected posts
    for (let i = 0; i < posts.length; i += 1) {
      const rec = posts[i];
      if (!rec.pendingFile) continue;

      const safeFile = path.basename(rec.pendingFile);
      const isProtected = PROTECTED_CACHE_STATUSES.has(rec.status);
      if (isProtected) {
        activeFiles.add(safeFile);
        continue;
      }

      const refTime = new Date(rec.updatedAt || rec.createdAt).getTime();
      const isExpired = Number.isFinite(refTime) && nowMs - refTime > maxAgeMs;
      const shouldPurge = isExpired || rec.status === 'cancelled' || rec.status === 'deleted';

      if (shouldPurge) {
        const target = resolveContainedFile(pendingDir, safeFile);
        if (target) {
          await fs.unlink(target).catch((err) => {
            if (err.code !== 'ENOENT') {
              logger.warn('Failed to remove expired pending flyer', { file: safeFile });
            }
          });
          removedCount += 1;
        }
        posts[i] = {
          ...rec,
          pendingFile: null,
          pendingMimeType: null,
          updatedAt: new Date(nowMs).toISOString(),
        };
        storeDirty = true;
      } else {
        activeFiles.add(safeFile);
      }
    }

    if (storeDirty) {
      await enqueueWrite();
    }

    // 2. Remove stale orphan files in data/pending/ not referenced by any active/retryable post
    try {
      const entries = await fs.readdir(pendingDir);
      for (const entry of entries) {
        const safeName = path.basename(entry);
        if (activeFiles.has(safeName)) continue;
        const target = resolveContainedFile(pendingDir, safeName);
        if (!target) continue;
        const stat = await fs.stat(target).catch(() => null);
        if (!stat || !stat.isFile()) continue;
        if (nowMs - stat.mtimeMs > maxAgeMs) {
          await fs.unlink(target).catch(() => {});
          removedCount += 1;
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        logger.warn('Pending cache directory scan failed during cleanup');
      }
    }

    if (removedCount > 0) {
      logger.info('Retry cache cleanup completed', { removedCount, retryCacheHours });
    }
    return removedCount;
  }

  return {
    async init() {
      await ensureLoaded();
      return posts.length;
    },

    async list() {
      await ensureLoaded();
      return posts.map(cloneRecord);
    },

    async getById(id) {
      await ensureLoaded();
      const found = posts.find((p) => p.id === id);
      return found ? cloneRecord(found) : null;
    },

    async findByIdOrCode(idOrCode) {
      await ensureLoaded();
      if (!idOrCode || typeof idOrCode !== 'string') return null;
      const needle = idOrCode.trim();
      const stripped = needle.replace(/^#/, '');
      const needleSeq = parseCodeSeq(stripped);
      const found = posts.find((p) => {
        if (p.id === needle) return true;
        if (typeof p.code !== 'string') return false;
        if (p.code.toLowerCase() === stripped.toLowerCase()) return true;
        // Match plain numbers against legacy "P-01" codes and vice versa
        if (needleSeq > 0 && parseCodeSeq(p.code) === needleSeq) return true;
        return false;
      });
      return found ? cloneRecord(found) : null;
    },

    async findRecentByImageHash(imageHash, windowHours = 24, nowMs = Date.now()) {
      await ensureLoaded();
      if (!windowHours || windowHours <= 0) return null;
      if (typeof imageHash !== 'string' || !SHA256_HEX_RE.test(imageHash)) return null;
      const normalized = imageHash.toLowerCase();
      const cutoffMs = nowMs - windowHours * 60 * 60 * 1000;

      for (const rec of posts) {
        if (!rec.imageHash || rec.imageHash.toLowerCase() !== normalized) continue;
        const cloned = cloneRecord(rec);
        if (!DUPLICATE_ELIGIBLE_STATUSES.has(cloned.status)) continue;
        const ts = new Date(cloned.createdAt).getTime();
        if (Number.isFinite(ts) && ts >= cutoffMs) {
          return cloned;
        }
      }
      return null;
    },

    async create({
      id = crypto.randomUUID(),
      code = null,
      caption = '',
      scheduledFor = null,
      status = 'publishing',
      triggerMsgKey = null,
      senderJid = null,
      senderHash = null,
      imageHash = null,
      pendingFile = null,
      pendingMimeType = null,
      platforms = {},
      cloudinaryCleaned = false,
    }) {
      await ensureLoaded();
      const assignedCode = code || formatPostCode(nextSeq);
      nextSeq += 1;

      const cleanPlatforms = sanitizePlatformMap(platforms);
      const now = new Date().toISOString();
      const finalStatus = deriveLifecycleStatus(status, cleanPlatforms);

      const record = {
        id,
        code: assignedCode,
        createdAt: now,
        updatedAt: now,
        scheduledFor: scheduledFor || null,
        status: finalStatus,
        captionPreview: sanitizePreview(caption),
        triggerMsgKey: sanitizeTriggerMsgKey(triggerMsgKey),
        senderHash: senderHash || hashSenderJid(senderJid),
        imageHash:
          typeof imageHash === 'string' && SHA256_HEX_RE.test(imageHash)
            ? imageHash.toLowerCase()
            : null,
        pendingFile: pendingFile ? path.basename(String(pendingFile)) : null,
        pendingMimeType: pendingMimeType ? String(pendingMimeType) : null,
        platforms: cleanPlatforms,
        cloudinaryCleaned: Boolean(cloudinaryCleaned),
      };

      posts.unshift(record);
      if (posts.length > maxPosts) {
        posts = posts.slice(0, maxPosts);
      }

      await enqueueWrite();
      return cloneRecord(record);
    },

    async update(id, patch = {}) {
      await ensureLoaded();
      const idx = posts.findIndex((p) => p.id === id);
      if (idx === -1) return null;

      const current = posts[idx];
      const mergedPlatformInput = {};
      if (patch.platforms && typeof patch.platforms === 'object') {
        const currentSanitized = sanitizePlatformMap(current.platforms);
        for (const key of PLATFORM_KEYS) {
          const incoming =
            key === 'whatsapp' && patch.platforms.whatsapp === undefined
              ? patch.platforms.whatsapp_channel
              : patch.platforms[key];
          if (incoming && typeof incoming === 'object') {
            mergedPlatformInput[key] = {
              ...currentSanitized[key],
              ...incoming,
              extra:
                incoming.extra && typeof incoming.extra === 'object'
                  ? { ...currentSanitized[key].extra, ...incoming.extra }
                  : currentSanitized[key].extra,
            };
          } else {
            mergedPlatformInput[key] = currentSanitized[key];
          }
        }
      } else {
        Object.assign(mergedPlatformInput, sanitizePlatformMap(current.platforms));
      }

      const mergedPlatforms = sanitizePlatformMap(mergedPlatformInput);
      const nextStatus = deriveLifecycleStatus(
        patch.status !== undefined ? patch.status : current.status,
        mergedPlatforms
      );

      const next = {
        id: current.id,
        code: current.code,
        createdAt: current.createdAt,
        updatedAt: new Date().toISOString(),
        scheduledFor:
          patch.scheduledFor !== undefined ? patch.scheduledFor || null : current.scheduledFor,
        status: nextStatus,
        captionPreview:
          patch.caption !== undefined
            ? sanitizePreview(patch.caption)
            : patch.captionPreview !== undefined
              ? sanitizePreview(patch.captionPreview)
              : current.captionPreview,
        triggerMsgKey:
          patch.triggerMsgKey !== undefined
            ? sanitizeTriggerMsgKey(patch.triggerMsgKey)
            : sanitizeTriggerMsgKey(current.triggerMsgKey),
        senderHash:
          patch.senderHash !== undefined
            ? patch.senderHash
            : patch.senderJid !== undefined
              ? hashSenderJid(patch.senderJid)
              : current.senderHash || null,
        imageHash:
          patch.imageHash !== undefined
            ? typeof patch.imageHash === 'string' && SHA256_HEX_RE.test(patch.imageHash)
              ? patch.imageHash.toLowerCase()
              : null
            : current.imageHash || null,
        pendingFile:
          patch.pendingFile !== undefined
            ? patch.pendingFile
              ? path.basename(String(patch.pendingFile))
              : null
            : current.pendingFile || null,
        pendingMimeType:
          patch.pendingMimeType !== undefined
            ? patch.pendingMimeType
              ? String(patch.pendingMimeType)
              : null
            : current.pendingMimeType || null,
        platforms: mergedPlatforms,
        cloudinaryCleaned:
          patch.cloudinaryCleaned !== undefined
            ? Boolean(patch.cloudinaryCleaned)
            : Boolean(current.cloudinaryCleaned),
      };

      posts[idx] = next;
      await enqueueWrite();
      return cloneRecord(next);
    },

    runRetryCacheCleanup,

    async reset() {
      await ensureLoaded();
      const clearedPosts = posts.length;
      posts = [];
      nextSeq = 1;
      await enqueueWrite();
      return { clearedPosts };
    },

    startCleanupJob({ pendingDir, retryCacheHours = 24, timezone = 'Asia/Colombo' }) {
      if (cleanupTask) return;
      cleanupTask = cron.schedule(
        '0 * * * *',
        () => {
          runRetryCacheCleanup({ pendingDir, retryCacheHours }).catch((err) => {
            logger.warn('Hourly retry cache cleanup failed', {
              error: err instanceof Error ? err.message : 'cleanup error',
            });
          });
        },
        { timezone }
      );
      logger.info('Retry cache cleanup job scheduled (hourly)', { retryCacheHours });
    },

    stopCleanupJob() {
      if (cleanupTask) {
        cleanupTask.stop();
        cleanupTask = null;
      }
    },
  };
}
