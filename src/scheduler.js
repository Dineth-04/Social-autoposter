import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import cron from 'node-cron';
import { atomicWriteJson, readJsonFile } from './store.js';
import { logger, safeErrorMessage } from './logger.js';

export const MAX_PENDING_JOBS = 20;
export const MISSED_JOB_GRACE_MS = 15 * 60 * 1000; // 15 minutes
const COLOMBO_OFFSET_MS = 5.5 * 60 * 60 * 1000; // Asia/Colombo is UTC+05:30 with no DST
const PAST_GRACE_MS = 2 * 60 * 1000; // 2 minutes

const VALID_12H_RE = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i;
const VALID_24H_RE = /^(\d{1,2}):(\d{2})$/;
const INVALID_NUMERIC_TIME_RE = /^(?:\d{1,3}(?::\d{1,3})?\s*(?:am|pm)|\d{1,3}:\d{1,3})$/i;
const AMBIGUOUS_TIME_WORDS = new Set([
  'soon',
  'later',
  'tomorrow',
  'tonight',
  'today',
  'asap',
  'now',
  'midnight',
  'noon',
  'morning',
  'afternoon',
  'evening',
  'night',
]);

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

/**
 * Ensures the pending temp directory exists with strict chmod 0700 permissions.
 */
export async function ensurePendingDir(pendingDir) {
  await fs.mkdir(pendingDir, { recursive: true, mode: 0o700 });
  await fs.chmod(pendingDir, 0o700).catch(() => {});
}

/**
 * Resolves a filename inside pendingDir and verifies it cannot escape via path traversal.
 */
export function resolveSafePendingPath(pendingDir, filename) {
  const baseDir = path.resolve(pendingDir);
  const target = path.resolve(baseDir, path.basename(String(filename || '')));
  if (!target.startsWith(`${baseDir}${path.sep}`)) {
    throw new Error('Unsafe pending file path rejected.');
  }
  return target;
}

/**
 * Saves a scheduled/retry flyer buffer to data/pending/<uuid>.<ext> (chmod 0700 dir, 0600 file).
 */
export async function savePendingFlyer(pendingDir, imageBuffer, mimeType = 'image/jpeg') {
  await ensurePendingDir(pendingDir);
  const ext = MIME_TO_EXT[String(mimeType || '').toLowerCase()] || '.jpg';
  const filename = `${crypto.randomUUID()}${ext}`;
  const fullPath = resolveSafePendingPath(pendingDir, filename);
  await fs.writeFile(fullPath, imageBuffer, { mode: 0o600 });
  return { filename, fullPath };
}

/**
 * Unlinks a pending flyer file safely if it exists.
 */
export async function deletePendingFlyer(pendingDir, filename) {
  if (!filename) return false;
  try {
    const fullPath = resolveSafePendingPath(pendingDir, filename);
    await fs.unlink(fullPath);
    return true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn('Failed to unlink pending temp flyer', { file: path.basename(String(filename)) });
    }
    return false;
  }
}

/**
 * Formats a UTC Date into "YYYY-MM-DD HH:MM (Asia/Colombo)" for WhatsApp replies.
 */
export function formatColomboDateTime(dateOrIso) {
  const d = dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso);
  const colombo = new Date(d.getTime() + COLOMBO_OFFSET_MS);
  const yyyy = colombo.getUTCFullYear();
  const mm = String(colombo.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(colombo.getUTCDate()).padStart(2, '0');
  const hh = String(colombo.getUTCHours()).padStart(2, '0');
  const min = String(colombo.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min} (Asia/Colombo)`;
}

function parseSingleTimeToken(token) {
  const trimmed = String(token || '')
    .trim()
    .replace(/^(?:@|at\s+)/i, '')
    .trim();
  if (!trimmed) return { kind: 'none' };

  const m12 = trimmed.match(VALID_12H_RE);
  if (m12) {
    const hour12 = Number.parseInt(m12[1], 10);
    const minute = m12[2] !== undefined ? Number.parseInt(m12[2], 10) : 0;
    const meridiem = m12[3].toLowerCase();
    if (hour12 < 1 || hour12 > 12 || minute < 0 || minute > 59) {
      return { kind: 'invalid' };
    }
    let hour24 = hour12 % 12;
    if (meridiem === 'pm') hour24 += 12;
    return { kind: 'valid', hour24, minute };
  }

  const m24 = trimmed.match(VALID_24H_RE);
  if (m24) {
    const hour24 = Number.parseInt(m24[1], 10);
    const minute = Number.parseInt(m24[2], 10);
    if (hour24 < 0 || hour24 > 23 || minute < 0 || minute > 59) {
      return { kind: 'invalid' };
    }
    return { kind: 'valid', hour24, minute };
  }

  if (INVALID_NUMERIC_TIME_RE.test(trimmed)) {
    return { kind: 'invalid' };
  }

  if (AMBIGUOUS_TIME_WORDS.has(trimmed.toLowerCase())) {
    return { kind: 'invalid' };
  }

  return { kind: 'none' };
}

/**
 * Strictly parses an optional schedule directive after "#post" in Asia/Colombo.
 * Accepts either a pre-extracted scheduleToken or inspects the leading word of caption.
 *
 * - Valid time (e.g. "8pm", "8:30pm", "20:30", "08:00"):
 *   Computes target UTC ISO in Asia/Colombo. If today's time passed by >2 minutes,
 *   rolls over to tomorrow in Asia/Colombo.
 * - Invalid/ambiguous time (e.g. "25pm", "soon"):
 *   Returns { ok: false, error: 'Use #post or #post 8pm (supported: 8pm, 8:30pm, 20:30, 08:00).' }
 * - No time token:
 *   Returns { ok: true, scheduledForIso: null, displayTime: null, caption }.
 */
export function parseScheduleDirective({
  scheduleToken = null,
  caption = '',
  nowMs = Date.now(),
} = {}) {
  let candidate = scheduleToken ? String(scheduleToken).trim() : null;
  let remainingCaption = String(caption || '').trim();

  if (!candidate && remainingCaption) {
    const firstWordMatch = remainingCaption.match(/^(\S+)([\s\S]*)$/);
    if (firstWordMatch) {
      const probe = parseSingleTimeToken(firstWordMatch[1]);
      if (probe.kind !== 'none') {
        candidate = firstWordMatch[1];
        remainingCaption = firstWordMatch[2].trim();
      }
    }
  }

  if (!candidate) {
    return {
      ok: true,
      scheduledForIso: null,
      displayTime: null,
      caption: remainingCaption,
    };
  }

  const parsed = parseSingleTimeToken(candidate);
  if (parsed.kind !== 'valid') {
    return {
      ok: false,
      error: `Invalid time '${candidate}'. Try @8pm or @20:30.`,
    };
  }

  // Compute today's date in Asia/Colombo (UTC+05:30)
  const colomboNow = new Date(nowMs + COLOMBO_OFFSET_MS);
  const targetUtcMs =
    Date.UTC(
      colomboNow.getUTCFullYear(),
      colomboNow.getUTCMonth(),
      colomboNow.getUTCDate(),
      parsed.hour24,
      parsed.minute,
      0,
      0
    ) - COLOMBO_OFFSET_MS;

  // If today's time has already passed by more than 2 minutes, schedule for tomorrow
  const finalUtcMs =
    targetUtcMs < nowMs - PAST_GRACE_MS
      ? targetUtcMs + 24 * 60 * 60 * 1000
      : targetUtcMs;

  const scheduledForIso = new Date(finalUtcMs).toISOString();
  return {
    ok: true,
    scheduledForIso,
    displayTime: formatColomboDateTime(finalUtcMs),
    caption: remainingCaption,
  };
}

/**
 * Legacy helper kept for compatibility with existing callers/tests.
 */
export function parseScheduleFromCaption(caption = '', _timezone = 'Asia/Colombo') {
  const res = parseScheduleDirective({ caption });
  if (!res.ok) {
    throw new Error(res.error);
  }
  return {
    scheduledForIso: res.scheduledForIso,
    cleanedCaption: res.caption,
  };
}

/**
 * Persistent scheduler backed by atomic writes to data/jobs.json and temporary
 * flyer files in data/pending/ (chmod 0700). Limits pending jobs to 20.
 * On startup, runs jobs missed by <15 min and marks older expired jobs as "missed".
 */
export function createScheduler({
  filePath,
  pendingDir = path.resolve(path.dirname(filePath), 'pending'),
  timezone = 'Asia/Colombo',
  maxPendingJobs = MAX_PENDING_JOBS,
  onDue,
  onMissed,
}) {
  let jobs = [];
  let loaded = false;
  let recovered = false;
  let cronTask = null;
  let ticking = false;
  let writeChain = Promise.resolve();

  async function ensureLoaded() {
    if (loaded) return;
    await ensurePendingDir(pendingDir);
    const data = await readJsonFile(filePath, []);
    jobs = Array.isArray(data) ? data : [];
    loaded = true;
  }

  function persist() {
    const snapshot = jobs.slice();
    writeChain = writeChain
      .then(() => atomicWriteJson(filePath, snapshot))
      .catch((err) => {
        logger.error('Failed to persist jobs file', {
          error: err instanceof Error ? err.message : 'write error',
        });
      });
    return writeChain;
  }

  async function runJob(job) {
    job.status = 'running';
    job.updatedAt = new Date().toISOString();
    await persist();

    try {
      if (!job.pendingFile) {
        throw new Error('Scheduled job is missing its temporary flyer file.');
      }
      const fullPath = resolveSafePendingPath(pendingDir, job.pendingFile);
      const imageBuffer = await fs.readFile(fullPath);

      if (typeof onDue === 'function') {
        await onDue({ ...job, imageBuffer });
      }
      job.status = 'completed';
      job.completedAt = new Date().toISOString();
    } catch (err) {
      job.status = 'failed';
      job.reason = safeErrorMessage(err);
      logger.error('Scheduled job failed', { jobId: job.id, error: job.reason });
    } finally {
      if (job.pendingFile) {
        await deletePendingFlyer(pendingDir, job.pendingFile);
        job.pendingFile = null;
      }
      job.updatedAt = new Date().toISOString();
      await persist();
    }
  }

  async function processDueJobs({ isStartupRecovery = false } = {}) {
    if (ticking) return;
    if (!isStartupRecovery && !recovered) return;
    ticking = true;
    try {
      await ensureLoaded();
      const now = Date.now();
      const due = jobs.filter(
        (job) => job.status === 'scheduled' && new Date(job.runAt).getTime() <= now
      );

      for (const job of due) {
        const overdueMs = now - new Date(job.runAt).getTime();
        if (isStartupRecovery && overdueMs > MISSED_JOB_GRACE_MS) {
          job.status = 'missed';
          job.reason = 'Expired while server was offline (>15 min overdue).';
          job.updatedAt = new Date().toISOString();
          if (job.pendingFile) {
            await deletePendingFlyer(pendingDir, job.pendingFile);
            job.pendingFile = null;
          }
          await persist();
          if (typeof onMissed === 'function') {
            await Promise.resolve(onMissed(job)).catch(() => {});
          }
          continue;
        }

        await runJob(job);
      }
    } finally {
      ticking = false;
    }
  }

  return {
    async init({ deferRecovery = false } = {}) {
      await ensureLoaded();
      if (!deferRecovery) {
        recovered = true;
        await processDueJobs({ isStartupRecovery: true });
      }
      return jobs.length;
    },

    async recoverOverdueJobs() {
      if (recovered) return;
      recovered = true;
      await processDueJobs({ isStartupRecovery: true });
    },

    async addJob({ postId, runAtIso, caption, imageBuffer, mimeType = 'image/jpeg', platformsToRun = null }) {
      await ensureLoaded();
      const pendingCount = jobs.filter((j) => j.status === 'scheduled').length;
      if (pendingCount >= maxPendingJobs) {
        throw new Error(`Maximum pending scheduled jobs reached (${maxPendingJobs}).`);
      }

      const { filename } = await savePendingFlyer(pendingDir, imageBuffer, mimeType);
      const job = {
        id: crypto.randomUUID(),
        postId,
        runAt: runAtIso,
        caption,
        pendingFile: filename,
        mimeType,
        platformsToRun: Array.isArray(platformsToRun) ? platformsToRun : null,
        status: 'scheduled',
        reason: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      jobs.push(job);
      await persist();
      return { ...job, pendingFile: undefined };
    },

    async listJobs() {
      await ensureLoaded();
      return jobs.map(({ pendingFile: _omit, ...safeJob }) => safeJob);
    },

    async rescheduleJob(postId, newRunAtIso) {
      await ensureLoaded();
      const job = jobs.find((j) => j.postId === postId && j.status === 'scheduled');
      if (!job) return null;
      job.runAt = newRunAtIso;
      job.updatedAt = new Date().toISOString();
      await persist();
      const { pendingFile: _omit, ...safeJob } = job;
      return safeJob;
    },

    async cancelJobByPostId(postId) {
      await ensureLoaded();
      const job = jobs.find((j) => j.postId === postId && j.status === 'scheduled');
      if (!job) return null;
      job.status = 'cancelled';
      job.updatedAt = new Date().toISOString();
      if (job.pendingFile) {
        await deletePendingFlyer(pendingDir, job.pendingFile);
        job.pendingFile = null;
      }
      await persist();
      const { pendingFile: _omit, ...safeJob } = job;
      return safeJob;
    },

    async reset() {
      await ensureLoaded();
      const clearedJobs = jobs.length;
      jobs = [];
      let removedFiles = 0;
      try {
        await ensurePendingDir(pendingDir);
        const entries = await fs.readdir(pendingDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const deleted = await deletePendingFlyer(pendingDir, entry.name);
          if (deleted) removedFiles += 1;
        }
      } catch (err) {
        if (err.code !== 'ENOENT') {
          logger.warn('Pending directory cleanup failed during reset', {
            error: safeErrorMessage(err),
          });
        }
      }
      await persist();
      return { clearedJobs, removedFiles };
    },

    start() {
      if (cronTask) return;
      cronTask = cron.schedule(
        '* * * * *',
        () => {
          processDueJobs({ isStartupRecovery: false }).catch((err) => {
            logger.error('Scheduler tick error', { error: safeErrorMessage(err) });
          });
        },
        { timezone }
      );
      logger.info('Scheduler started', { timezone });
    },

    stop() {
      if (cronTask) {
        cronTask.stop();
        cronTask = null;
      }
    },

    processDueJobs,
  };
}
