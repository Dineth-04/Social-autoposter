import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { logger, redact } from './logger.js';

export const MAX_POST_HISTORY = 100;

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

function sanitizePreview(text, maxLen = 200) {
  if (typeof text !== 'string') return '';
  const safe = String(redact(text)).replace(/\s+/g, ' ').trim();
  const codePoints = Array.from(safe);
  if (codePoints.length <= maxLen) return safe;
  return `${codePoints.slice(0, Math.max(0, maxLen - 3)).join('').trimEnd()}...`;
}

function normalizePlatformEntry(entry) {
  const rawStatus = entry?.status || 'pending';
  let status = 'pending';
  if (rawStatus === 'ok' || rawStatus === 'published') status = 'ok';
  else if (rawStatus === 'failed') status = 'failed';
  else if (rawStatus === 'scheduled') status = 'scheduled';
  else if (rawStatus === 'missed') status = 'missed';

  const reason = entry?.reason
    ? String(redact(entry.reason)).slice(0, 160)
    : null;

  return { status, reason };
}

function sanitizePlatformMap(platforms = {}) {
  const out = {};
  for (const key of ['facebook', 'instagram', 'linkedin', 'whatsapp_channel']) {
    if (platforms[key] !== undefined) {
      out[key] = normalizePlatformEntry(platforms[key]);
    } else {
      out[key] = { status: 'pending', reason: null };
    }
  }
  return out;
}

function summarizePostStatus(platforms = {}) {
  const entries = Object.values(platforms);
  if (entries.length === 0) return 'pending';
  const statuses = entries.map((e) => e.status);
  if (statuses.every((s) => s === 'ok')) return 'ok';
  if (statuses.every((s) => s === 'scheduled')) return 'scheduled';
  if (statuses.every((s) => s === 'missed')) return 'missed';
  if (statuses.some((s) => s === 'ok') && statuses.some((s) => s === 'failed')) return 'partial';
  if (statuses.some((s) => s === 'failed')) return 'failed';
  if (statuses.some((s) => s === 'ok')) return 'partial';
  return 'pending';
}

/**
 * Bounded JSON post history store (max 100 latest posts) using atomic writes.
 * Stores ONLY: id (UUID), createdAt, scheduledFor, sanitized captionPreview,
 * per-platform status (pending/ok/failed + short redacted reason), and
 * cloudinaryCleaned boolean. Never stores tokens, headers, phone numbers, or
 * raw error objects.
 */
export function createPostStore(filePath, { maxPosts = MAX_POST_HISTORY } = {}) {
  let posts = [];
  let loaded = false;
  let writeChain = Promise.resolve();

  async function ensureLoaded() {
    if (loaded) return;
    const data = await readJsonFile(filePath, []);
    posts = Array.isArray(data) ? data.slice(0, maxPosts) : [];
    loaded = true;
  }

  function enqueueWrite() {
    const snapshot = posts.slice(0, maxPosts);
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
    return {
      id: rec.id,
      createdAt: rec.createdAt,
      scheduledFor: rec.scheduledFor || null,
      captionPreview: rec.captionPreview || '',
      status: summarizePostStatus(platforms),
      platforms,
      cloudinaryCleaned: Boolean(rec.cloudinaryCleaned),
    };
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

    async create({
      id = crypto.randomUUID(),
      caption = '',
      scheduledFor = null,
      platforms = {},
      cloudinaryCleaned = false,
    }) {
      await ensureLoaded();
      const cleanPlatforms = sanitizePlatformMap(platforms);
      const record = {
        id,
        createdAt: new Date().toISOString(),
        scheduledFor: scheduledFor || null,
        captionPreview: sanitizePreview(caption),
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
      const mergedPlatforms = patch.platforms
        ? sanitizePlatformMap({ ...current.platforms, ...patch.platforms })
        : sanitizePlatformMap(current.platforms);

      const next = {
        id: current.id,
        createdAt: current.createdAt,
        scheduledFor: patch.scheduledFor !== undefined ? patch.scheduledFor || null : current.scheduledFor,
        captionPreview:
          patch.caption !== undefined
            ? sanitizePreview(patch.caption)
            : patch.captionPreview !== undefined
              ? sanitizePreview(patch.captionPreview)
              : current.captionPreview,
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
  };
}
