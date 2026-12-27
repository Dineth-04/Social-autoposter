import fs from 'node:fs/promises';
import path from 'node:path';
import { logger, redact, safeErrorMessage } from './logger.js';
import {
  validateImageBuffer,
  sanitizeCaption,
  getImageDimensions,
  analyzeInstagramAspectRatio,
  computeImageSha256,
  isSafeHttpsUrl,
  createCooldownLimiter,
} from './security.js';
import { uploadTempFlyer, deleteTempFlyer } from './cloudinary.js';
import {
  publishToFacebook,
  deleteFacebookPost,
  editFacebookPostCaption,
} from './publishers/facebook.js';
import {
  publishToInstagram,
  deleteInstagramMedia,
} from './publishers/instagram.js';
import {
  publishToLinkedIn,
  deleteLinkedInPost,
} from './publishers/linkedin.js';
import {
  parseScheduleDirective,
  formatColomboDateTime,
  savePendingFlyer,
  deletePendingFlyer,
  resolveSafePendingPath,
} from './scheduler.js';
import { PLATFORM_KEYS } from './store.js';

const PLATFORM_LABELS = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  linkedin: 'LinkedIn',
  whatsapp: 'WhatsApp Channel',
};

const PLATFORM_SHORT_LABELS = {
  facebook: 'FB',
  instagram: 'IG',
  linkedin: 'LI',
  whatsapp: 'WA',
};

const HELP_MESSAGE = [
  'Auto-Poster Help',
  '',
  'Publish (reply to a flyer):',
  '#post: Post now',
  '#post @5pm: Schedule time',
  '#preview: Test without posting',
  'Options: skip:fb,ig | only:fb,wa | now | force',
  '',
  'Manage:',
  '#queue: Upcoming posts',
  '#status: Bot health',
  '#reschedule p1 @8pm: Change time',
  '#cancel p1: Stop queued post',
  '#retry p1: Retry failed platforms',
  '#edit p1 <text>: Update FB caption',
  '#delete p1: Remove live post (admin)',
].join('\n');

function isPostRefToken(token) {
  if (!token || typeof token !== 'string') return false;
  return /^(?:#?\d+|p-?\d+|[0-9a-f-]{36})$/i.test(token.trim());
}

function formatUptimeHuman(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  if (mins > 0 || days > 0 || hours > 0) parts.push(`${mins}m`);
  if (parts.length === 0) parts.push(`${s}s`);
  return parts.join(' ');
}

function formatRelativeAgo(isoTimestamp, nowMs = Date.now()) {
  const ts = new Date(isoTimestamp).getTime();
  if (!Number.isFinite(ts)) return 'recently';
  const diffMin = Math.max(0, Math.round((nowMs - ts) / 60_000));
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `about ${diffMin} min${diffMin === 1 ? '' : 's'} ago`;
  const diffHours = Math.round(diffMin / 60);
  return `about ${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;
}

function normalizePlatformKey(name) {
  if (!name || typeof name !== 'string') return null;
  const lower = name.trim().toLowerCase();
  if (lower === 'whatsapp_channel') return 'whatsapp';
  return PLATFORM_KEYS.includes(lower) ? lower : null;
}

function normalizeTargetPlatforms(targetPlatforms) {
  if (!Array.isArray(targetPlatforms) || targetPlatforms.length === 0) {
    return [...PLATFORM_KEYS];
  }
  const normalized = [...new Set(targetPlatforms.map(normalizePlatformKey).filter(Boolean))];
  return normalized.length > 0 ? normalized : [...PLATFORM_KEYS];
}

function shortReason(rawErr) {
  if (!rawErr) return 'Unknown error';
  const msg = safeErrorMessage(redact(rawErr));
  if (/share limit|ugc action was blocked/i.test(msg)) {
    return 'LinkedIn daily share limit reached. Try again in ~24h';
  }
  if (/\b429\b|rate[\s-]?limit|too many requests/i.test(msg)) {
    return 'Rate limited (HTTP 429). Wait before retrying';
  }
  if (/\b401\b|\b403\b|unauthorized|expired|permission|token/i.test(msg)) {
    return 'Token expired or unauthorized';
  }
  if (/timeout|timed out|abort/i.test(msg)) {
    return 'Request timed out';
  }
  return msg.replace(/https?:\/\/\S+/g, '[url]').slice(0, 120);
}

function formatPlatformList(platforms) {
  return platforms.map((p) => PLATFORM_LABELS[p] || p).join(', ');
}

function resultReactionForStatus(status) {
  if (status === 'completed') return '✅';
  if (status === 'partial') return '⚠️';
  return '❌';
}

/**
 * Formats the concise WhatsApp group confirmation reply:
 * Post Results (p1):
 * ✅ Facebook
 * ✅ Instagram
 * ❌ LinkedIn (Token expired or unauthorized)
 * ✅ WhatsApp Channel
 */
export function formatPostResultsMessage(platformResults = {}, postCode = null) {
  const header = postCode ? `Post Results (${postCode}):` : 'Post Results:';
  const lines = [header];
  for (const key of PLATFORM_KEYS) {
    const label = PLATFORM_LABELS[key];
    const info =
      key === 'whatsapp' && platformResults.whatsapp === undefined
        ? platformResults.whatsapp_channel
        : platformResults[key];
    if (info?.status === 'ok') {
      const liveUrl = info.url ?? info.extra?.url ?? null;
      lines.push(isSafeHttpsUrl(liveUrl) ? `✅ ${label}: ${liveUrl}` : `✅ ${label}`);
    } else if (info?.status === 'failed') {
      const detail = info.error || info.reason;
      lines.push(`❌ ${label}${detail ? ` (${detail})` : ''}`);
    } else if (info?.status === 'skipped') {
      lines.push(`⏭️ ${label} (skipped)`);
    } else if (info?.status === 'deleted') {
      lines.push(`🗑️ ${label} (deleted)`);
    } else {
      lines.push(`⏳ ${label}`);
    }
  }
  return lines.join('\n');
}

/**
 * Formats the dry-run #preview reply without uploading or publishing anything.
 */
export function formatDryRunPreview({
  caption,
  targetPlatforms,
  displayTime,
  mimeType,
  bytes,
  dimensions,
  aspectInfo,
}) {
  const sizeKb = Math.max(1, Math.round((bytes || 0) / 1024));
  const dimStr = dimensions ? `${dimensions.width}×${dimensions.height}` : 'unknown';
  const lines = [
    'Dry-Run Preview (nothing uploaded or posted):',
    `• Platforms: ${formatPlatformList(targetPlatforms)}`,
    `• Schedule: ${displayTime || 'Immediate'}`,
    `• Image: ${mimeType} (${sizeKb} KB, ${dimStr})`,
    `• Instagram Fit: ${aspectInfo.paddingNote}`,
    `• Caption: ${caption || '(no caption)'}`,
  ];
  return lines.join('\n');
}

/**
 * Orchestrates publishing across Facebook, Instagram, LinkedIn, and WhatsApp Channel:
 * - Reaction status feedback (⏳, 👀, ✅, ⚠️, ❌)
 * - Two-step confirmation flow when REQUIRE_CONFIRMATION=true (unless "#post now")
 * - Dry-run #preview command (no Cloudinary upload, no platform posts)
 * - Promise.allSettled() parallel publishing + Cloudinary cleanup in finally
 * - Preserves remoteId, extra, attempts, lastAttemptAt, and error per platform
 * - Local temp copy inside data/pending/ (UUID, chmod 0700) only while needed
 */
export function createPipeline({ config, store, scheduler, whatsapp, tokenHealth = null }) {
  const pendingDir =
    config?.paths?.pendingDir || path.resolve(process.cwd(), 'data', 'pending');
  const requireConfirmation = Boolean(config?.workflow?.requireConfirmation);
  const confirmTimeoutMin = Number.isFinite(config?.workflow?.confirmTimeoutMin)
    ? config.workflow.confirmTimeoutMin
    : 5;
  const duplicateWindowHours = Number.isFinite(config?.workflow?.duplicateWindowHours)
    ? config.workflow.duplicateWindowHours
    : 24;
  // 10s cooldown on #status so it cannot spam the group
  const statusLimiter = createCooldownLimiter(10_000, 10, 60);

  // Active awaiting_confirmation entries keyed by postId
  const pendingConfirmations = new Map();
  // Active two-step #delete confirmations keyed by postId (2-minute TTL)
  const pendingDeletes = new Map();
  const DELETE_CONFIRM_MS = 2 * 60_000;
  // Queued notifications for scheduled posts that expired while the server was offline
  const missedAlertsQueue = [];
  // Concurrency lock preventing simultaneous retries of the same postId
  const retryLocks = new Set();
  // Maps bot result reply msgId -> postId (bounded FIFO) so replying "#retry" to results works
  const resultMsgToPostId = new Map();
  const MAX_RESULT_MSG_MAP = 100;
  const RATE_LIMIT_COOLDOWN_MS = 60_000;

  function trackResultMessage(msgId, postId) {
    if (!msgId || !postId) return;
    if (resultMsgToPostId.size >= MAX_RESULT_MSG_MAP) {
      const oldest = resultMsgToPostId.keys().next().value;
      if (oldest !== undefined) resultMsgToPostId.delete(oldest);
    }
    resultMsgToPostId.set(String(msgId), postId);
  }

  function isAdminAuthorized(senderJid) {
    const admins = config?.whatsapp?.adminSenders;
    if (!Array.isArray(admins) || admins.length === 0) return true;
    return Boolean(senderJid) && admins.includes(senderJid);
  }

  async function safeReact(targetKey, emoji) {
    if (!targetKey || typeof whatsapp?.reactStatus !== 'function') return;
    await whatsapp.reactStatus(targetKey, emoji).catch(() => {});
  }

  async function safeReplyWithKey(target, text) {
    if (typeof whatsapp?.replyWithKey === 'function') {
      return whatsapp.replyWithKey(target, text);
    }
    if (typeof whatsapp?.replyStatus === 'function') {
      const id = await whatsapp.replyStatus(target, text);
      return id ? { id, key: null } : null;
    }
    return null;
  }

  async function unlinkPostPendingFile(post) {
    if (!post?.pendingFile) return;
    await deletePendingFlyer(pendingDir, post.pendingFile);
  }

  async function ensurePostPendingFile(existingPost, imageBuffer, mimeType) {
    if (existingPost?.pendingFile) {
      try {
        const fullPath = resolveSafePendingPath(pendingDir, existingPost.pendingFile);
        await fs.access(fullPath);
        return {
          pendingFile: existingPost.pendingFile,
          pendingMimeType: existingPost.pendingMimeType || mimeType,
        };
      } catch {
        // Recreate below
      }
    }
    const saved = await savePendingFlyer(pendingDir, imageBuffer, mimeType);
    return {
      pendingFile: saved.filename,
      pendingMimeType: mimeType,
    };
  }

  function findConfirmationByMsgId(msgId) {
    if (!msgId) return null;
    for (const entry of pendingConfirmations.values()) {
      if (entry.done) continue;
      if (
        entry.triggerMsgKey?.id === msgId ||
        entry.previewMsgId === msgId ||
        entry.flyerMsgId === msgId
      ) {
        return entry;
      }
    }
    return null;
  }

  async function expireConfirmation(postId) {
    const entry = pendingConfirmations.get(postId);
    if (!entry || entry.done || entry.confirming) return;

    // Claim synchronously to avoid race with concurrent confirmation
    entry.done = true;
    clearTimeout(entry.timeoutTimer);
    pendingConfirmations.delete(postId);

    const post = await store.getById(postId);
    await unlinkPostPendingFile(post);
    await store.update(postId, {
      status: 'cancelled',
      pendingFile: null,
      pendingMimeType: null,
    });

    await safeReact(entry.triggerMsgKey, '❌');
    await whatsapp.replyStatus(
      entry.triggerMsgKey,
      `Post ${entry.code} cancelled: confirmation expired after ${confirmTimeoutMin} min.`
    );
  }

  async function executePublish({
    postId,
    imageBuffer,
    mimeType = 'image/jpeg',
    caption,
    platformsToRun = PLATFORM_KEYS,
  }) {
    if (typeof caption !== 'string' || !caption.trim()) {
      const err = new Error('Caption is required. Posts without a caption cannot be published.');
      err.statusCode = 400;
      throw err;
    }
    const existingBefore = await store.getById(postId);
    const attemptAt = new Date().toISOString();

    const normalizedTargets = normalizeTargetPlatforms(platformsToRun);
    const needFacebook = normalizedTargets.includes('facebook');
    const needInstagram = normalizedTargets.includes('instagram');
    const needLinkedIn = normalizedTargets.includes('linkedin');
    const needWhatsApp = normalizedTargets.includes('whatsapp');
    const needCloudinary = needFacebook || needInstagram;

    await store.update(postId, { status: 'publishing' });

    let uploaded = null;
    let cloudinaryCleaned = !needCloudinary;
    const platformUpdates = {};

    function prevAttempts(platformKey) {
      const prev = existingBefore?.platforms?.[platformKey]?.attempts;
      return Number.isInteger(prev) && prev >= 0 ? prev : 0;
    }

    const metaPromise = (async () => {
      if (!needCloudinary) return [];
      try {
        uploaded = await uploadTempFlyer(imageBuffer, mimeType);
      } catch (err) {
        const error = shortReason(err);
        const failed = [];
        if (needFacebook) failed.push({ platform: 'facebook', ok: false, error });
        if (needInstagram) failed.push({ platform: 'instagram', ok: false, error });
        return failed;
      }

      const metaCalls = [];
      if (needFacebook) {
        metaCalls.push(
          publishToFacebook({
            imageUrl: uploaded.secureUrl,
            caption,
            metaConfig: config.meta,
          }).then(
            (res) => ({
              platform: 'facebook',
              ok: Boolean(res?.ok),
              remoteId: res?.ok ? (res.remoteId ?? res.id ?? null) : null,
              url: res?.ok && isSafeHttpsUrl(res.url) ? res.url : null,
              extra: res?.ok && res.extra ? res.extra : {},
              error: res?.ok ? null : shortReason(res?.error),
            }),
            (err) => ({ platform: 'facebook', ok: false, remoteId: null, url: null, extra: {}, error: shortReason(err) })
          )
        );
      }

      if (needInstagram) {
        metaCalls.push(
          publishToInstagram({
            imageUrl: uploaded.instagramUrl || uploaded.secureUrl,
            caption,
            metaConfig: config.meta,
          }).then(
            (res) => ({
              platform: 'instagram',
              ok: Boolean(res?.ok),
              remoteId: res?.ok ? (res.remoteId ?? res.id ?? null) : null,
              url: res?.ok && isSafeHttpsUrl(res.url) ? res.url : null,
              extra: res?.ok && res.extra ? res.extra : {},
              error: res?.ok ? null : shortReason(res?.error),
            }),
            (err) => ({ platform: 'instagram', ok: false, remoteId: null, url: null, extra: {}, error: shortReason(err) })
          )
        );
      }

      try {
        const settledMeta = await Promise.allSettled(metaCalls);
        return settledMeta.map((s) =>
          s.status === 'fulfilled'
            ? s.value
            : { platform: 'unknown', ok: false, remoteId: null, url: null, extra: {}, error: shortReason(s.reason) }
        );
      } finally {
        if (uploaded?.publicId) {
          cloudinaryCleaned = await deleteTempFlyer(uploaded.publicId);
        }
      }
    })();

    const linkedinPromise = needLinkedIn
      ? publishToLinkedIn({
          imageBuffer,
          mimeType,
          caption,
          linkedinConfig: config.linkedin,
        }).then(
          (res) => ({
            platform: 'linkedin',
            ok: Boolean(res?.ok),
            remoteId: res?.ok ? (res.remoteId ?? res.id ?? null) : null,
            url: res?.ok && isSafeHttpsUrl(res.url) ? res.url : null,
            extra: res?.ok && res.extra ? res.extra : {},
            error: res?.ok ? null : shortReason(res?.error),
          }),
          (err) => ({ platform: 'linkedin', ok: false, remoteId: null, url: null, extra: {}, error: shortReason(err) })
        )
      : Promise.resolve(null);

    const whatsappPromise = needWhatsApp
      ? whatsapp
          .publishToChannel(imageBuffer, mimeType, caption)
          .then(
            (res) => ({
              platform: 'whatsapp',
              ok: true,
              remoteId: res?.remoteId ?? res?.id ?? null,
              url: isSafeHttpsUrl(res?.url) ? res.url : null,
              extra: res?.extra && typeof res.extra === 'object' ? res.extra : {},
              error: null,
            }),
            (err) => ({ platform: 'whatsapp', ok: false, remoteId: null, url: null, extra: {}, error: shortReason(err) })
          )
      : Promise.resolve(null);

    const [metaSettled, linkedinSettled, waSettled] = await Promise.allSettled([
      metaPromise,
      linkedinPromise,
      whatsappPromise,
    ]);

    if (metaSettled.status === 'fulfilled' && Array.isArray(metaSettled.value)) {
      for (const item of metaSettled.value) {
        if (PLATFORM_KEYS.includes(item.platform)) {
          platformUpdates[item.platform] = {
            status: item.ok ? 'ok' : 'failed',
            remoteId: item.ok ? item.remoteId : existingBefore?.platforms?.[item.platform]?.remoteId || null,
            url: item.ok ? item.url : existingBefore?.platforms?.[item.platform]?.url || null,
            extra: item.ok ? item.extra : existingBefore?.platforms?.[item.platform]?.extra || {},
            error: item.ok ? null : item.error,
            attempts: prevAttempts(item.platform) + 1,
            lastAttemptAt: attemptAt,
          };
        }
      }
    } else if (needCloudinary) {
      const error = shortReason(metaSettled.reason);
      for (const p of ['facebook', 'instagram']) {
        if (normalizedTargets.includes(p)) {
          platformUpdates[p] = {
            status: 'failed',
            error,
            attempts: prevAttempts(p) + 1,
            lastAttemptAt: attemptAt,
          };
        }
      }
    }

    if (needLinkedIn) {
      const item =
        linkedinSettled.status === 'fulfilled' && linkedinSettled.value
          ? linkedinSettled.value
          : { ok: false, remoteId: null, url: null, extra: {}, error: shortReason(linkedinSettled.reason) };
      platformUpdates.linkedin = {
        status: item.ok ? 'ok' : 'failed',
        remoteId: item.ok ? item.remoteId : existingBefore?.platforms?.linkedin?.remoteId || null,
        url: item.ok ? item.url : existingBefore?.platforms?.linkedin?.url || null,
        extra: item.ok ? item.extra : existingBefore?.platforms?.linkedin?.extra || {},
        error: item.ok ? null : item.error,
        attempts: prevAttempts('linkedin') + 1,
        lastAttemptAt: attemptAt,
      };
    }

    if (needWhatsApp) {
      const item =
        waSettled.status === 'fulfilled' && waSettled.value
          ? waSettled.value
          : { ok: false, remoteId: null, url: null, extra: {}, error: shortReason(waSettled.reason) };
      platformUpdates.whatsapp = {
        status: item.ok ? 'ok' : 'failed',
        remoteId: item.ok ? item.remoteId : existingBefore?.platforms?.whatsapp?.remoteId || null,
        url: item.ok ? item.url : existingBefore?.platforms?.whatsapp?.url || null,
        extra: item.ok ? item.extra : existingBefore?.platforms?.whatsapp?.extra || {},
        error: item.ok ? null : item.error,
        attempts: prevAttempts('whatsapp') + 1,
        lastAttemptAt: attemptAt,
      };
    }

    if (uploaded?.publicId && !cloudinaryCleaned) {
      cloudinaryCleaned = await deleteTempFlyer(uploaded.publicId);
    }

    const existingNow = await store.getById(postId);
    const mergedPlatforms = {
      ...(existingNow?.platforms || {}),
      ...platformUpdates,
    };

    const anyFailed = PLATFORM_KEYS.some((p) => mergedPlatforms[p]?.status === 'failed');
    const anyOk = PLATFORM_KEYS.some((p) => mergedPlatforms[p]?.status === 'ok');
    const finalStatus = anyFailed
      ? anyOk
        ? 'partial'
        : 'failed'
      : 'completed';

    let nextPendingFile = null;
    let nextPendingMimeType = null;

    if (anyFailed) {
      try {
        const kept = await ensurePostPendingFile(existingNow, imageBuffer, mimeType);
        nextPendingFile = kept.pendingFile;
        nextPendingMimeType = kept.pendingMimeType;
      } catch (err) {
        logger.warn('Could not keep retry flyer in data/pending/', {
          error: safeErrorMessage(redact(err)),
        });
      }
    } else if (existingNow?.pendingFile) {
      await unlinkPostPendingFile(existingNow);
    }

    const updated = await store.update(postId, {
      status: finalStatus,
      platforms: mergedPlatforms,
      cloudinaryCleaned,
      pendingFile: nextPendingFile,
      pendingMimeType: nextPendingMimeType,
    });

    return updated;
  }

  async function finalizeConfirmedPost(entry) {
    // Race-condition guard: claim synchronously BEFORE any await
    if (!entry || entry.done || entry.confirming) return null;
    entry.confirming = true;
    entry.done = true;
    clearTimeout(entry.timeoutTimer);
    pendingConfirmations.delete(entry.postId);

    const post = await store.getById(entry.postId);
    if (!post || !post.pendingFile) {
      await safeReact(entry.triggerMsgKey, '❌');
      await whatsapp.replyStatus(
        entry.triggerMsgKey,
        `Post ${entry.code} could not proceed: cached flyer is no longer available.`
      );
      return null;
    }

    let imageBuffer;
    try {
      const fullPath = resolveSafePendingPath(pendingDir, post.pendingFile);
      imageBuffer = await fs.readFile(fullPath);
    } catch {
      await store.update(post.id, { status: 'cancelled', pendingFile: null, pendingMimeType: null });
      await safeReact(entry.triggerMsgKey, '❌');
      await whatsapp.replyStatus(
        entry.triggerMsgKey,
        `Post ${entry.code} could not proceed: cached flyer was already purged.`
      );
      return null;
    }

    if (entry.scheduledForIso) {
      try {
        await scheduler.addJob({
          postId: post.id,
          runAtIso: entry.scheduledForIso,
          caption: entry.caption,
          imageBuffer,
          mimeType: entry.mimeType,
          platformsToRun: entry.targetPlatforms,
        });
        await unlinkPostPendingFile(post);
        await store.update(post.id, {
          status: 'scheduled',
          pendingFile: null,
          pendingMimeType: null,
        });
        await safeReact(entry.triggerMsgKey, '✅');
        await whatsapp.replyStatus(
          entry.triggerMsgKey,
          `Confirmed! Scheduled (${entry.code}) for ${entry.displayTime}.`
        );
      } catch (err) {
        await unlinkPostPendingFile(post);
        await store.update(post.id, {
          status: 'failed',
          pendingFile: null,
          pendingMimeType: null,
          platforms: Object.fromEntries(
            entry.targetPlatforms.map((p) => [p, { status: 'failed', error: shortReason(err) }])
          ),
        });
        await safeReact(entry.triggerMsgKey, '❌');
        await whatsapp.replyStatus(
          entry.triggerMsgKey,
          `Could not schedule ${entry.code}: ${shortReason(err)}`
        );
      }
      return store.getById(post.id);
    }

    await safeReact(entry.triggerMsgKey, '⏳');
    const result = await executePublish({
      postId: post.id,
      imageBuffer,
      mimeType: entry.mimeType,
      caption: entry.caption,
      platformsToRun: entry.targetPlatforms,
    });
    await safeReact(entry.triggerMsgKey, resultReactionForStatus(result?.status));
    const sentResId = await whatsapp.replyStatus(
      entry.triggerMsgKey,
      formatPostResultsMessage(result?.platforms, result?.code)
    );
    trackResultMessage(sentResId, result?.id);
    return result;
  }

  async function cancelAwaitingConfirmation(entry) {
    if (!entry || entry.done || entry.confirming) return null;
    entry.done = true;
    clearTimeout(entry.timeoutTimer);
    pendingConfirmations.delete(entry.postId);

    const post = await store.getById(entry.postId);
    await unlinkPostPendingFile(post);
    const updated = await store.update(entry.postId, {
      status: 'cancelled',
      pendingFile: null,
      pendingMimeType: null,
    });

    await safeReact(entry.triggerMsgKey, '❌');
    await whatsapp.replyStatus(
      entry.triggerMsgKey,
      `Post ${entry.code} cancelled. Nothing was published.`
    );
    return updated;
  }

  async function findPostByQuotedMsgId(quotedMsgId) {
    if (!quotedMsgId) return null;
    const active = findConfirmationByMsgId(quotedMsgId);
    if (active) {
      return store.getById(active.postId);
    }
    const fromResult = resultMsgToPostId.get(quotedMsgId);
    if (fromResult) {
      return store.getById(fromResult);
    }
    const all = await store.list();
    return all.find((p) => p.triggerMsgKey?.id === quotedMsgId) || null;
  }

  async function formatQueueReply() {
    const all = await store.list();
    const queued = all
      .filter((p) => p.status === 'awaiting_confirmation' || p.status === 'scheduled')
      .sort((a, b) => {
        const ta = a.scheduledFor ? new Date(a.scheduledFor).getTime() : new Date(a.createdAt).getTime();
        const tb = b.scheduledFor ? new Date(b.scheduledFor).getTime() : new Date(b.createdAt).getTime();
        return ta - tb;
      });

    if (queued.length === 0) {
      return 'No posts in queue.';
    }

    const lines = queued.map((p, idx) => {
      const code = p.code || String(p.id).slice(0, 8);
      const when = p.scheduledFor
        ? formatColomboDateTime(p.scheduledFor)
        : 'Awaiting confirmation';
      const activePlatforms = PLATFORM_KEYS
        .filter((k) => p.platforms?.[k]?.status !== 'skipped')
        .map((k) => PLATFORM_SHORT_LABELS[k] || k)
        .join(', ');
      const cap = String(p.captionPreview || '(no caption)').replace(/\s+/g, ' ').trim();
      const shortCap = cap.length > 40 ? `${cap.slice(0, 37)}...` : cap;
      return `${idx + 1}. ${code} · ${when} · ${activePlatforms} · "${shortCap}"`;
    });

    return lines.join('\n');
  }

  async function cancelPost(postIdOrCode) {
    const post = await store.findByIdOrCode(postIdOrCode);
    if (!post) return null;

    const alreadyPublished =
      post.status === 'completed' ||
      post.status === 'partial' ||
      PLATFORM_KEYS.some((k) => post.platforms?.[k]?.status === 'ok');

    if (alreadyPublished) {
      const err = new Error(
        `Post ${post.code || post.id.slice(0, 8)} is already published. Use #delete ${post.code || post.id.slice(0, 8)} instead.`
      );
      err.statusCode = 409;
      throw err;
    }

    const entry = pendingConfirmations.get(post.id);
    if (entry) {
      return cancelAwaitingConfirmation(entry);
    }

    if (scheduler && typeof scheduler.cancelJobByPostId === 'function') {
      await scheduler.cancelJobByPostId(post.id);
    }
    await unlinkPostPendingFile(post);
    const updated = await store.update(post.id, {
      status: 'cancelled',
      pendingFile: null,
      pendingMimeType: null,
    });
    if (post.triggerMsgKey) {
      await safeReact(post.triggerMsgKey, '❌');
    }
    return updated;
  }

  async function reschedulePost(postIdOrCode, timeToken) {
    const post = await store.findByIdOrCode(postIdOrCode);
    if (!post) {
      const err = new Error(`Post "${postIdOrCode}" not found.`);
      err.statusCode = 404;
      throw err;
    }

    if (post.status !== 'scheduled' && post.status !== 'awaiting_confirmation') {
      const err = new Error(
        `Post ${post.code || post.id.slice(0, 8)} cannot be rescheduled (status: ${post.status}).`
      );
      err.statusCode = 409;
      throw err;
    }

    const parsed = parseScheduleDirective({ scheduleToken: timeToken, caption: '' });
    if (!parsed.ok || !parsed.scheduledForIso) {
      const err = new Error(
        'Invalid schedule time. Try #reschedule p1 @8:30pm or #reschedule p1 @20:30.'
      );
      err.statusCode = 400;
      throw err;
    }

    const activeEntry = pendingConfirmations.get(post.id);
    if (activeEntry) {
      activeEntry.scheduleToken = timeToken;
      activeEntry.scheduledForIso = parsed.scheduledForIso;
      activeEntry.displayTime = parsed.displayTime;
    } else if (scheduler && typeof scheduler.rescheduleJob === 'function') {
      const rescheduled = await scheduler.rescheduleJob(post.id, parsed.scheduledForIso);
      if (!rescheduled) {
        const err = new Error(`No active scheduled job found for ${post.code || post.id.slice(0, 8)}.`);
        err.statusCode = 409;
        throw err;
      }
    }

    const updated = await store.update(post.id, {
      scheduledFor: parsed.scheduledForIso,
    });

    return { post: updated, displayTime: parsed.displayTime };
  }

  async function formatStatusReply() {
    const allPosts = await store.list();
    const scheduledCount = allPosts.filter((p) => p.status === 'scheduled').length;
    const awaitingCount = allPosts.filter((p) => p.status === 'awaiting_confirmation').length;
    const waRawState =
      typeof whatsapp?.getState === 'function' ? whatsapp.getState() : 'disconnected';
    const waLabel = waRawState === 'connected' ? 'Connected' : 'Reconnecting';

    const health =
      tokenHealth && typeof tokenHealth.getHealth === 'function'
        ? tokenHealth.getHealth()
        : null;

    const describeToken = (entry, fallbackLabel) => {
      if (!entry || !entry.configured) return `${fallbackLabel}: Not configured`;
      if (entry.status === 'invalid') return `${fallbackLabel}: Invalid / expired`;
      if (entry.status === 'warning') {
        return entry.daysRemaining !== null
          ? `${fallbackLabel}: Warning (${entry.daysRemaining}d left)`
          : `${fallbackLabel}: Warning: expiring soon`;
      }
      if (entry.neverExpires) return `${fallbackLabel}: OK (never expires)`;
      if (entry.daysRemaining !== null) return `${fallbackLabel}: ${entry.daysRemaining}d left`;
      return `${fallbackLabel}: OK`;
    };

    const lines = [
      'Bot Status:',
      `• Uptime: ${formatUptimeHuman(process.uptime())}`,
      `• WhatsApp: ${waLabel}`,
      `• Queue: ${scheduledCount} scheduled, ${awaitingCount} awaiting confirmation`,
      `• ${describeToken(health?.meta, 'Meta')}`,
      `• ${describeToken(health?.linkedin, 'LinkedIn')}`,
    ];
    return redact(lines.join('\n'));
  }

  async function handleTextCommand({ command, args, quotedMsgId, senderJid, rawMessage }) {
    if (command === '#help') {
      await whatsapp.replyStatus(rawMessage, HELP_MESSAGE);
      return true;
    }

    if (command === '#status') {
      const rate = statusLimiter.checkAndMark(rawMessage?.key?.remoteJid || 'group');
      if (!rate.allowed) return false;
      const statusText = await formatStatusReply();
      await whatsapp.replyStatus(rawMessage, statusText);
      return true;
    }

    if (command === '#queue') {
      const queueText = await formatQueueReply();
      await whatsapp.replyStatus(rawMessage, queueText);
      return true;
    }

    if (command === '#retry') {
      if (!isAdminAuthorized(senderJid)) {
        await safeReact(rawMessage?.key, '❌');
        await whatsapp.replyStatus(
          rawMessage,
          'Only authorized admins (ADMIN_SENDERS) can run #retry.'
        );
        return false;
      }

      const tokens = (args || '').trim().split(/\s+/).filter(Boolean);
      let targetPost = null;
      let platformArg = null;

      if (tokens.length >= 1 && isPostRefToken(tokens[0])) {
        targetPost = await store.findByIdOrCode(tokens[0]);
        if (tokens.length >= 2) platformArg = tokens[1];
      } else if (quotedMsgId) {
        targetPost = await findPostByQuotedMsgId(quotedMsgId);
        if (tokens.length >= 1) platformArg = tokens[0];
      }

      if (!targetPost) {
        await whatsapp.replyStatus(
          rawMessage,
          'Usage: "#retry p1" (or reply "#retry" to the failed flyer or result message).'
        );
        return false;
      }

      const optionalPlatforms = platformArg
        ? platformArg.split(',').map((p) => p.trim()).filter(Boolean)
        : null;

      try {
        await safeReact(rawMessage?.key, '⏳');
        const updated = await retryPost(targetPost.id, optionalPlatforms);
        const meta = updated?._retrySummary;
        const retriedLabel = meta?.retried?.length
          ? formatPlatformList(meta.retried)
          : 'none';
        const untouchedLabel = meta?.untouched?.length
          ? formatPlatformList(meta.untouched)
          : 'none';

        const header = formatPostResultsMessage(updated?.platforms, updated?.code);
        const summary = `${header}\n\nRetried: ${retriedLabel}\nLeft untouched: ${untouchedLabel}`;
        await safeReact(rawMessage?.key, resultReactionForStatus(updated?.status));
        const sentId = await whatsapp.replyStatus(rawMessage, summary);
        trackResultMessage(sentId, updated?.id);
        return true;
      } catch (err) {
        await safeReact(rawMessage?.key, '❌');
        await whatsapp.replyStatus(rawMessage, safeErrorMessage(err));
        return false;
      }
    }

    if (command === '#delete') {
      if (!isAdminAuthorized(senderJid)) {
        await safeReact(rawMessage?.key, '❌');
        await whatsapp.replyStatus(
          rawMessage,
          'Only authorized admins (ADMIN_SENDERS) can run #delete.'
        );
        return false;
      }

      const tokens = (args || '').trim().split(/\s+/).filter(Boolean);

      // Step 2: "#delete confirm <shortCode> [platform]"
      if (tokens[0]?.toLowerCase() === 'confirm') {
        const codeArg = tokens[1];
        const scopeArg = tokens[2];
        if (!codeArg) {
          await whatsapp.replyStatus(rawMessage, 'Usage: #delete confirm p1 [platform]');
          return false;
        }

        const targetPost = await store.findByIdOrCode(codeArg);
        if (!targetPost) {
          await whatsapp.replyStatus(rawMessage, `Post "${codeArg}" not found.`);
          return false;
        }

        const pending = pendingDeletes.get(targetPost.id);
        if (!pending) {
          await whatsapp.replyStatus(
            rawMessage,
            `No active delete confirmation for ${targetPost.code || targetPost.id.slice(0, 8)} (expired or not started). Run "#delete ${targetPost.code || targetPost.id.slice(0, 8)}" first.`
          );
          return false;
        }

        clearTimeout(pending.timer);
        pendingDeletes.delete(targetPost.id);

        const optionalPlatforms = scopeArg
          ? scopeArg.split(',').map((p) => p.trim()).filter(Boolean)
          : pending.targetPlatforms;

        try {
          await safeReact(rawMessage?.key, '⏳');
          const { post, results } = await deletePost(targetPost.id, optionalPlatforms);
          const lines = [`Delete Results (${post.code || post.id.slice(0, 8)}):`];
          for (const r of results) {
            const label = PLATFORM_LABELS[r.platform] || r.platform;
            if (r.ok) {
              const suffix = r.note ? ` (${r.note})` : '';
              lines.push(`✅ ${label}: Deleted${suffix}`);
            } else {
              lines.push(`❌ ${label}: Failed (${r.error})`);
            }
          }
          const anyFailed = results.some((r) => !r.ok);
          await safeReact(rawMessage?.key, anyFailed ? '⚠️' : '✅');
          await whatsapp.replyStatus(rawMessage, lines.join('\n'));
          return true;
        } catch (err) {
          await safeReact(rawMessage?.key, '❌');
          await whatsapp.replyStatus(rawMessage, safeErrorMessage(err));
          return false;
        }
      }

      // Step 1: "#delete <id>" (or reply "#delete" to flyer / results)
      let targetPost = null;
      let scopeArg = null;
      if (tokens.length >= 1 && isPostRefToken(tokens[0])) {
        targetPost = await store.findByIdOrCode(tokens[0]);
        if (tokens.length >= 2) scopeArg = tokens[1];
      } else if (quotedMsgId) {
        targetPost = await findPostByQuotedMsgId(quotedMsgId);
        if (tokens.length >= 1) scopeArg = tokens[0];
      }

      if (!targetPost) {
        await whatsapp.replyStatus(
          rawMessage,
          'Usage: "#delete p1" (or reply "#delete" to the flyer or result message).'
        );
        return false;
      }

      const liveWithIds = PLATFORM_KEYS.filter(
        (k) => targetPost.platforms?.[k]?.status === 'ok'
      );
      if (liveWithIds.length === 0) {
        await whatsapp.replyStatus(
          rawMessage,
          `Post ${targetPost.code || targetPost.id.slice(0, 8)} has no live published platforms to delete.`
        );
        return false;
      }

      const scoped = scopeArg
        ? scopeArg.split(',').map(normalizePlatformKey).filter(Boolean)
        : null;
      const targets = scoped
        ? scoped.filter((k) => liveWithIds.includes(k))
        : liveWithIds;

      if (targets.length === 0) {
        await whatsapp.replyStatus(
          rawMessage,
          `No matching live platforms to delete on ${targetPost.code || targetPost.id.slice(0, 8)}.`
        );
        return false;
      }

      const existingDel = pendingDeletes.get(targetPost.id);
      if (existingDel) clearTimeout(existingDel.timer);
      const timer = setTimeout(() => {
        pendingDeletes.delete(targetPost.id);
      }, DELETE_CONFIRM_MS);
      if (typeof timer.unref === 'function') timer.unref();
      pendingDeletes.set(targetPost.id, { timer, targetPlatforms: targets });

      const desc = targets
        .map((k) => {
          const info = targetPost.platforms[k];
          const hasId = info?.remoteId || info?.extra?.key?.id;
          return `• ${PLATFORM_LABELS[k]}${hasId ? ' (saved ID)' : ' (no saved ID)'}`;
        })
        .join('\n');

      const code = targetPost.code || targetPost.id.slice(0, 8);
      await whatsapp.replyStatus(
        rawMessage,
        `Confirm delete for ${code}:\n${desc}\n\nReply "#delete confirm ${code}" (or "#delete confirm ${code} linkedin") within 2 minutes.`
      );
      return true;
    }

    if (command === '#edit') {
      const trimmedArgs = (args || '').trim();
      let targetPost = null;
      let newCaptionRaw = '';

      const firstSpaceMatch = trimmedArgs.match(/^(\S+)\s+([\s\S]+)$/);
      if (firstSpaceMatch && isPostRefToken(firstSpaceMatch[1])) {
        targetPost = await store.findByIdOrCode(firstSpaceMatch[1]);
        newCaptionRaw = firstSpaceMatch[2];
      } else if (quotedMsgId && trimmedArgs) {
        targetPost = await findPostByQuotedMsgId(quotedMsgId);
        newCaptionRaw = trimmedArgs;
      }

      if (!targetPost || !newCaptionRaw.trim()) {
        await whatsapp.replyStatus(
          rawMessage,
          'Usage: "#edit p1 <new caption>" (or reply "#edit <new caption>" to the flyer/result).'
        );
        return false;
      }

      try {
        await safeReact(rawMessage?.key, '⏳');
        const { post, results } = await editPostCaption(targetPost.id, newCaptionRaw);
        const lines = [`Caption Edit (Post ${post.code || post.id.slice(0, 8)}):`];
        for (const r of results) {
          const label = PLATFORM_LABELS[r.platform] || r.platform;
          if (r.ok) {
            lines.push(`✅ ${label}: Updated`);
          } else if (r.manual) {
            lines.push(`⚠️ ${label}: ${r.error}`);
          } else {
            lines.push(`❌ ${label}: ${r.error}`);
          }
        }
        const anyOk = results.some((r) => r.ok);
        await safeReact(rawMessage?.key, anyOk ? '✅' : '⚠️');
        await whatsapp.replyStatus(rawMessage, lines.join('\n'));
        return true;
      } catch (err) {
        await safeReact(rawMessage?.key, '❌');
        await whatsapp.replyStatus(rawMessage, safeErrorMessage(err));
        return false;
      }
    }

    if (command === '#cancel') {
      let targetPost = null;
      const codeArg = (args || '').split(/\s+/)[0]?.trim();
      if (codeArg) {
        targetPost = await store.findByIdOrCode(codeArg);
      } else if (quotedMsgId) {
        targetPost = await findPostByQuotedMsgId(quotedMsgId);
      }

      if (!targetPost) {
        await whatsapp.replyStatus(
          rawMessage,
          'Could not find that post. Use "#cancel p1" or reply "#cancel" to the flyer/preview.'
        );
        return false;
      }

      try {
        const wasAwaiting = pendingConfirmations.has(targetPost.id);
        await cancelPost(targetPost.id);
        if (!wasAwaiting) {
          await whatsapp.replyStatus(
            rawMessage,
            `Post ${targetPost.code || targetPost.id.slice(0, 8)} cancelled. Nothing was published.`
          );
        }
        return true;
      } catch (err) {
        await whatsapp.replyStatus(rawMessage, safeErrorMessage(err));
        return false;
      }
    }

    if (command === '#reschedule') {
      const tokens = (args || '').trim().split(/\s+/).filter(Boolean);
      let targetPost = null;
      let timeArg = null;

      if (tokens.length >= 2) {
        targetPost = await store.findByIdOrCode(tokens[0]);
        timeArg = tokens.slice(1).join(' ');
      } else if (tokens.length === 1 && quotedMsgId) {
        targetPost = await findPostByQuotedMsgId(quotedMsgId);
        timeArg = tokens[0];
      }

      if (!targetPost || !timeArg) {
        await whatsapp.replyStatus(
          rawMessage,
          'Usage: "#reschedule p1 @20:30" or reply "#reschedule @20:30" to the scheduled flyer.'
        );
        return false;
      }

      try {
        const { post, displayTime } = await reschedulePost(targetPost.id, timeArg);
        await safeReact(rawMessage?.key, '✅');
        await whatsapp.replyStatus(
          rawMessage,
          `Rescheduled ${post.code || post.id.slice(0, 8)} to ${displayTime}.`
        );
        return true;
      } catch (err) {
        await safeReact(rawMessage?.key, '❌');
        await whatsapp.replyStatus(rawMessage, safeErrorMessage(err));
        return false;
      }
    }

    // Ignore #post / #preview without an image (send short tip)
    if (command === '#post' || command === '#preview') {
      await whatsapp.replyStatus(
        rawMessage,
        `Please attach an image with "${command}". Type #help for all commands.`
      );
      return true;
    }

    return false;
  }

  async function handleConfirmationReply({ quotedMsgId, text }) {
    const entry = quotedMsgId
      ? findConfirmationByMsgId(quotedMsgId)
      : pendingConfirmations.size === 1
        ? pendingConfirmations.values().next().value
        : null;
    if (!entry) return null;

    if (text === 'yes' || text === 'confirm') {
      return finalizeConfirmedPost(entry);
    }
    if (text === '#cancel' || text === 'cancel') {
      return cancelAwaitingConfirmation(entry);
    }
    return null;
  }

  async function handleConfirmationReaction({ targetMsgId, emoji }) {
    if (emoji !== '👍') return null;
    const entry = findConfirmationByMsgId(targetMsgId);
    if (!entry) return null;
    return finalizeConfirmedPost(entry);
  }

  async function handleApprovedPost({
    senderJid,
    rawMessage,
    flyerMessageId = null,
    imageBuffer,
    mimeType = 'image/jpeg',
    command = 'post',
    skipConfirm = false,
    force = false,
    targetPlatforms = null,
    scheduleToken = null,
    caption: rawCaption = '',
  }) {
    const cleanInputCaption = sanitizeCaption(rawCaption);
    const selectedPlatforms = normalizeTargetPlatforms(targetPlatforms);

    let mediaMeta;
    try {
      mediaMeta = await validateImageBuffer(imageBuffer, config.maxImageBytes);
    } catch (err) {
      await safeReact(rawMessage?.key, '❌');
      await whatsapp.replyStatus(rawMessage, `Rejected: ${shortReason(err)}`);
      return null;
    }

    const scheduleResult = parseScheduleDirective({
      scheduleToken,
      caption: '',
    });
    if (!scheduleResult.ok) {
      await safeReact(rawMessage?.key, '❌');
      await whatsapp.replyStatus(rawMessage, scheduleResult.error);
      return null;
    }

    const finalCaption = cleanInputCaption;
    if (!finalCaption || !finalCaption.trim()) {
      await safeReact(rawMessage?.key, '❌');
      const cmdWord = command === 'preview' ? '#preview' : '#post';
      await whatsapp.replyStatus(
        rawMessage,
        `Caption is required. Add text after ${cmdWord} (e.g. ${cmdWord} Join us this Friday!).`
      );
      return null;
    }
    const isScheduled = Boolean(scheduleResult.scheduledForIso);
    const resolvedMime = mediaMeta.mime || mimeType;
    const imageHash = computeImageSha256(imageBuffer);

    // DRY-RUN PREVIEW (#preview): no Cloudinary upload, no disk write, no publishing
    if (command === 'preview') {
      const dimensions = getImageDimensions(imageBuffer, resolvedMime);
      const aspectInfo = analyzeInstagramAspectRatio(dimensions);
      const previewText = formatDryRunPreview({
        caption: finalCaption,
        targetPlatforms: selectedPlatforms,
        displayTime: scheduleResult.displayTime,
        mimeType: resolvedMime,
        bytes: mediaMeta.bytes,
        dimensions,
        aspectInfo,
      });
      await whatsapp.replyStatus(rawMessage, previewText);
      await safeReact(rawMessage?.key, '✅');
      return { preview: true, caption: finalCaption, targetPlatforms: selectedPlatforms };
    }

    const initialPlatforms = Object.fromEntries(
      PLATFORM_KEYS.map((p) => [
        p,
        {
          status: selectedPlatforms.includes(p) ? 'pending' : 'skipped',
          remoteId: null,
          url: null,
          extra: {},
          error: null,
          attempts: 0,
          lastAttemptAt: null,
        },
      ])
    );

    // Duplicate-flyer check (SHA-256) unless user explicitly wrote "#post force"
    const duplicatePost =
      !force && duplicateWindowHours > 0 && typeof store.findRecentByImageHash === 'function'
        ? await store.findRecentByImageHash(imageHash, duplicateWindowHours)
        : null;

    if (duplicatePost) {
      const saved = await savePendingFlyer(pendingDir, imageBuffer, resolvedMime);
      const record = await store.create({
        caption: finalCaption,
        scheduledFor: scheduleResult.scheduledForIso,
        status: 'awaiting_confirmation',
        triggerMsgKey: rawMessage?.key || null,
        senderJid: senderJid || rawMessage?.key?.participant || null,
        imageHash,
        pendingFile: saved.filename,
        pendingMimeType: resolvedMime,
        platforms: initialPlatforms,
        cloudinaryCleaned: false,
      });

      const prevCode = duplicatePost.code || String(duplicatePost.id).slice(0, 8);
      const relAgo = formatRelativeAgo(duplicatePost.createdAt);
      const warningText = `This exact flyer was already posted as ${prevCode} ${relAgo}. Reply yes to post it again, or #cancel to skip.`;

      await safeReact(rawMessage?.key, '👀');
      const sentPreview = await safeReplyWithKey(rawMessage, warningText);

      const timeoutTimer = setTimeout(() => {
        expireConfirmation(record.id).catch((err) => {
          logger.warn('Confirmation expiry error', { error: safeErrorMessage(redact(err)) });
        });
      }, confirmTimeoutMin * 60_000);
      if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

      pendingConfirmations.set(record.id, {
        postId: record.id,
        code: record.code,
        triggerMsgKey: rawMessage?.key || null,
        flyerMsgId: flyerMessageId || null,
        previewMsgId: sentPreview?.id || null,
        timeoutTimer,
        targetPlatforms: selectedPlatforms,
        scheduleToken,
        scheduledForIso: scheduleResult.scheduledForIso,
        displayTime: scheduleResult.displayTime,
        caption: finalCaption,
        mimeType: resolvedMime,
        confirming: false,
        done: false,
      });

      return record;
    }

    // TWO-STEP CONFIRMATION FLOW (when REQUIRE_CONFIRMATION=true and not "#post now")
    if (requireConfirmation && !skipConfirm) {
      const saved = await savePendingFlyer(pendingDir, imageBuffer, resolvedMime);
      const record = await store.create({
        caption: finalCaption,
        scheduledFor: scheduleResult.scheduledForIso,
        status: 'awaiting_confirmation',
        triggerMsgKey: rawMessage?.key || null,
        senderJid: senderJid || rawMessage?.key?.participant || null,
        imageHash,
        pendingFile: saved.filename,
        pendingMimeType: resolvedMime,
        platforms: initialPlatforms,
        cloudinaryCleaned: false,
      });

      const previewLines = [
        `Pending Confirmation (${record.code})`,
        `• Platforms: ${formatPlatformList(selectedPlatforms)}`,
        `• Schedule: ${scheduleResult.displayTime || 'Immediate'}`,
        `• Caption: ${finalCaption || '(no caption)'}`,
        '',
        `Reply yes / confirm (or react 👍) to publish, or #cancel to abort. Expires in ${confirmTimeoutMin} min.`,
      ];

      await safeReact(rawMessage?.key, '👀');
      const sentPreview = await safeReplyWithKey(rawMessage, previewLines.join('\n'));

      const timeoutTimer = setTimeout(() => {
        expireConfirmation(record.id).catch((err) => {
          logger.warn('Confirmation expiry error', { error: safeErrorMessage(redact(err)) });
        });
      }, confirmTimeoutMin * 60_000);
      if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

      pendingConfirmations.set(record.id, {
        postId: record.id,
        code: record.code,
        triggerMsgKey: rawMessage?.key || null,
        flyerMsgId: flyerMessageId || null,
        previewMsgId: sentPreview?.id || null,
        timeoutTimer,
        targetPlatforms: selectedPlatforms,
        scheduleToken,
        scheduledForIso: scheduleResult.scheduledForIso,
        displayTime: scheduleResult.displayTime,
        caption: finalCaption,
        mimeType: resolvedMime,
        confirming: false,
        done: false,
      });

      return record;
    }

    // IMMEDIATE / ONE-MESSAGE WORKFLOW (REQUIRE_CONFIRMATION=false or "#post now")
    const record = await store.create({
      caption: finalCaption,
      scheduledFor: scheduleResult.scheduledForIso,
      status: isScheduled ? 'scheduled' : 'publishing',
      triggerMsgKey: rawMessage?.key || null,
      senderJid: senderJid || rawMessage?.key?.participant || null,
      imageHash,
      platforms: initialPlatforms,
      cloudinaryCleaned: false,
    });

    if (isScheduled) {
      try {
        await scheduler.addJob({
          postId: record.id,
          runAtIso: scheduleResult.scheduledForIso,
          caption: finalCaption,
          imageBuffer,
          mimeType: resolvedMime,
          platformsToRun: selectedPlatforms,
        });
        await safeReact(rawMessage?.key, '✅');
        await whatsapp.replyStatus(
          rawMessage,
          `Scheduled (${record.code}) for ${scheduleResult.displayTime}.`
        );
      } catch (err) {
        await store.update(record.id, {
          status: 'failed',
          platforms: Object.fromEntries(
            selectedPlatforms.map((p) => [p, { status: 'failed', error: shortReason(err) }])
          ),
        });
        await safeReact(rawMessage?.key, '❌');
        await whatsapp.replyStatus(rawMessage, `Could not schedule post: ${shortReason(err)}`);
      }
      return record;
    }

    await safeReact(rawMessage?.key, '⏳');
    const result = await executePublish({
      postId: record.id,
      imageBuffer,
      mimeType: resolvedMime,
      caption: finalCaption,
      platformsToRun: selectedPlatforms,
    });

    await safeReact(rawMessage?.key, resultReactionForStatus(result?.status));
    const sentResId = await whatsapp.replyStatus(
      rawMessage,
      formatPostResultsMessage(result?.platforms, result?.code)
    );
    trackResultMessage(sentResId, result?.id);
    return result;
  }

  async function retryPost(postIdOrCode, optionalPlatforms = null) {
    const post = await store.findByIdOrCode(postIdOrCode);
    if (!post) {
      const err = new Error('Post not found.');
      err.statusCode = 404;
      throw err;
    }

    // Concurrency guard: check AND acquire lock synchronously BEFORE any further await
    if (retryLocks.has(post.id)) {
      const err = new Error(`Retry already in progress for ${post.code || post.id.slice(0, 8)}.`);
      err.statusCode = 409;
      throw err;
    }
    retryLocks.add(post.id);

    try {
      let requestedList = null;
      if (optionalPlatforms !== null && optionalPlatforms !== undefined) {
        const rawList = Array.isArray(optionalPlatforms)
          ? optionalPlatforms
          : [optionalPlatforms];
        const normalized = [];
        for (const item of rawList) {
          const key = normalizePlatformKey(item);
          if (!key) {
            const err = new Error(`Unsupported platform: ${item}`);
            err.statusCode = 400;
            throw err;
          }
          if (!normalized.includes(key)) normalized.push(key);
        }
        if (normalized.length > 0) {
          requestedList = normalized;
        }
      }

      // Core safety rule: NEVER re-publish to "ok" or "skipped" platforms; retry ONLY "failed"
      const failedPlatforms = PLATFORM_KEYS.filter(
        (p) => post.platforms?.[p]?.status === 'failed'
      );
      const candidates = requestedList
        ? requestedList.filter((p) => post.platforms?.[p]?.status === 'failed')
        : failedPlatforms;

      if (candidates.length === 0) {
        const err = new Error(
          requestedList
            ? 'Selected platform(s) are not in failed state (already ok or skipped).'
            : 'No failed platforms left to retry for this post.'
        );
        err.statusCode = 409;
        throw err;
      }

      // Respect HTTP 429 rate-limit cooldown so admins cannot spam retries
      const nowMs = Date.now();
      const cooling = candidates.find((p) => {
        const info = post.platforms?.[p];
        if (!info?.error || !/429|rate[\s-]?limit/i.test(info.error)) return false;
        if (!info.lastAttemptAt) return false;
        return nowMs - new Date(info.lastAttemptAt).getTime() < RATE_LIMIT_COOLDOWN_MS;
      });
      if (cooling) {
        const info = post.platforms[cooling];
        const remainSec = Math.ceil(
          (RATE_LIMIT_COOLDOWN_MS - (nowMs - new Date(info.lastAttemptAt).getTime())) / 1000
        );
        const err = new Error(
          `${PLATFORM_LABELS[cooling]} was rate limited (HTTP 429). Please wait ${remainSec}s before retrying.`
        );
        err.statusCode = 429;
        throw err;
      }

      if (!post.pendingFile) {
        const err = new Error(
          'The flyer is no longer stored locally for privacy. Please repost it from WhatsApp.'
        );
        err.statusCode = 409;
        throw err;
      }

      let imageBuffer;
      try {
        const fullPath = resolveSafePendingPath(pendingDir, post.pendingFile);
        imageBuffer = await fs.readFile(fullPath);
      } catch {
        await store.update(post.id, { pendingFile: null, pendingMimeType: null });
        const err = new Error(
          'The flyer is no longer stored locally for privacy. Please repost it from WhatsApp.'
        );
        err.statusCode = 409;
        throw err;
      }

      const updated = await executePublish({
        postId: post.id,
        imageBuffer,
        mimeType: post.pendingMimeType || 'image/jpeg',
        caption: post.captionPreview || '',
        platformsToRun: candidates,
      });

      if (post.triggerMsgKey) {
        await safeReact(post.triggerMsgKey, resultReactionForStatus(updated?.status));
      }

      const untouched = PLATFORM_KEYS.filter((p) => !candidates.includes(p));
      return {
        ...updated,
        _retrySummary: {
          retried: candidates,
          untouched,
        },
      };
    } finally {
      retryLocks.delete(post.id);
    }
  }

  async function runScheduledJob(job) {
    if (!job?.imageBuffer) {
      throw new Error('Scheduled job is missing its flyer image buffer.');
    }
    const post = await store.getById(job.postId);
    const result = await executePublish({
      postId: job.postId,
      imageBuffer: job.imageBuffer,
      mimeType: job.mimeType || 'image/jpeg',
      caption: job.caption || '',
      platformsToRun: job.platformsToRun || PLATFORM_KEYS,
    });
    if (post?.triggerMsgKey) {
      await safeReact(post.triggerMsgKey, resultReactionForStatus(result?.status));
      const sentResId = await whatsapp.replyStatus(
        post.triggerMsgKey,
        formatPostResultsMessage(result?.platforms, result?.code)
      );
      trackResultMessage(sentResId, result?.id);
    }
  }

  async function markScheduledJobMissed(job) {
    if (!job?.postId) return;
    const existing = await store.getById(job.postId);
    const updated = await store.update(job.postId, {
      status: 'failed',
      pendingFile: null,
      pendingMimeType: null,
      platforms: Object.fromEntries(
        PLATFORM_KEYS.map((p) => [
          p,
          { status: 'failed', error: 'Expired while offline (>15 min).' },
        ])
      ),
    });

    const targetKey = updated?.triggerMsgKey || existing?.triggerMsgKey || null;
    if (targetKey) {
      missedAlertsQueue.push({
        code: updated?.code || existing?.code || String(job.postId).slice(0, 8),
        triggerMsgKey: targetKey,
      });
      await flushMissedAlerts();
    }
  }

  async function flushMissedAlerts() {
    if (missedAlertsQueue.length === 0) return 0;
    if (typeof whatsapp?.getState === 'function' && whatsapp.getState() !== 'connected') {
      return 0;
    }

    let sent = 0;
    while (missedAlertsQueue.length > 0) {
      const alert = missedAlertsQueue.shift();
      try {
        await safeReact(alert.triggerMsgKey, '❌');
        await whatsapp.replyStatus(
          alert.triggerMsgKey,
          `Post ${alert.code} was missed because the server was offline (>15 min overdue). Please reply #post to that flyer to send it again.`
        );
        sent += 1;
      } catch (err) {
        logger.warn('Failed to deliver missed-job WhatsApp alert', {
          error: safeErrorMessage(redact(err)),
        });
      }
    }
    return sent;
  }

  async function deletePost(postIdOrCode, optionalPlatforms = null) {
    const post = await store.findByIdOrCode(postIdOrCode);
    if (!post) {
      const err = new Error('Post not found.');
      err.statusCode = 404;
      throw err;
    }

    let requestedList = null;
    if (optionalPlatforms !== null && optionalPlatforms !== undefined) {
      const rawList = Array.isArray(optionalPlatforms)
        ? optionalPlatforms
        : [optionalPlatforms];
      const normalized = [];
      for (const item of rawList) {
        const key = normalizePlatformKey(item);
        if (!key) {
          const err = new Error(`Unsupported platform: ${item}`);
          err.statusCode = 400;
          throw err;
        }
        if (!normalized.includes(key)) normalized.push(key);
      }
      if (normalized.length > 0) requestedList = normalized;
    }

    const livePlatforms = PLATFORM_KEYS.filter(
      (p) => post.platforms?.[p]?.status === 'ok'
    );
    const targets = requestedList
      ? requestedList.filter((p) => livePlatforms.includes(p))
      : livePlatforms;

    if (targets.length === 0) {
      const err = new Error('No live platforms available to delete for this post.');
      err.statusCode = 409;
      throw err;
    }

    const deleteCalls = targets.map(async (platform) => {
      const info = post.platforms[platform];
      let res;
      if (platform === 'facebook') {
        res = await deleteFacebookPost(info.remoteId, config.meta);
      } else if (platform === 'instagram') {
        res = await deleteInstagramMedia(info.remoteId, config.meta);
      } else if (platform === 'linkedin') {
        res = await deleteLinkedInPost(info.remoteId, config.linkedin);
      } else if (platform === 'whatsapp') {
        if (typeof whatsapp?.deleteChannelPost === 'function') {
          res = await whatsapp.deleteChannelPost({
            ...(info.extra || {}),
            remoteId: info.remoteId,
          });
        } else {
          res = {
            ok: false,
            error: 'Unsupported by current Baileys version; remove manually in WhatsApp.',
          };
        }
      } else {
        res = { ok: false, error: 'Unsupported platform.' };
      }
      return {
        platform,
        ok: Boolean(res?.ok),
        note: res?.note || null,
        error: res?.ok ? null : shortReason(res?.error || 'Delete failed'),
      };
    });

    const settled = await Promise.allSettled(deleteCalls);
    const results = settled.map((s, idx) =>
      s.status === 'fulfilled'
        ? s.value
        : { platform: targets[idx], ok: false, note: null, error: shortReason(s.reason) }
    );

    const platformUpdates = {};
    const nowIso = new Date().toISOString();
    for (const r of results) {
      if (r.ok) {
        platformUpdates[r.platform] = {
          status: 'deleted',
          error: null,
          lastAttemptAt: nowIso,
        };
      } else {
        platformUpdates[r.platform] = {
          error: r.error,
          lastAttemptAt: nowIso,
        };
      }
    }

    const merged = { ...post.platforms, ...platformUpdates };
    const remainingLive = PLATFORM_KEYS.some((p) => merged[p]?.status === 'ok');
    const allDeleted = !remainingLive && PLATFORM_KEYS.some((p) => merged[p]?.status === 'deleted');
    let nextStatus = post.status;
    let nextPendingFile = post.pendingFile;
    let nextPendingMime = post.pendingMimeType;

    if (allDeleted) {
      nextStatus = 'deleted';
      await unlinkPostPendingFile(post);
      nextPendingFile = null;
      nextPendingMime = null;
    }

    const updated = await store.update(post.id, {
      status: nextStatus,
      platforms: platformUpdates,
      pendingFile: nextPendingFile,
      pendingMimeType: nextPendingMime,
    });

    return { post: updated, results };
  }

  async function editPostCaption(postIdOrCode, rawNewCaption) {
    const post = await store.findByIdOrCode(postIdOrCode);
    if (!post) {
      const err = new Error('Post not found.');
      err.statusCode = 404;
      throw err;
    }

    const cleanCaption = sanitizeCaption(rawNewCaption);
    if (!cleanCaption) {
      const err = new Error('New caption cannot be empty.');
      err.statusCode = 400;
      throw err;
    }

    const livePlatforms = PLATFORM_KEYS.filter(
      (p) => post.platforms?.[p]?.status === 'ok'
    );
    if (livePlatforms.length === 0) {
      const err = new Error('No live published platforms found to edit.');
      err.statusCode = 409;
      throw err;
    }

    const results = [];
    for (const platform of livePlatforms) {
      const info = post.platforms[platform];
      if (platform === 'facebook') {
        const res = await editFacebookPostCaption(info.remoteId, cleanCaption, config.meta);
        results.push({
          platform,
          ok: Boolean(res?.ok),
          manual: false,
          error: res?.ok ? null : 'Could not update (edit manually on Facebook)',
        });
      } else if (platform === 'whatsapp') {
        results.push({
          platform,
          ok: false,
          manual: true,
          error: 'Edit manually in WhatsApp',
        });
      } else if (platform === 'instagram') {
        results.push({
          platform,
          ok: false,
          manual: true,
          error: 'Edit manually in the Instagram app',
        });
      } else if (platform === 'linkedin') {
        results.push({
          platform,
          ok: false,
          manual: true,
          error: 'Edit manually in the LinkedIn app',
        });
      }
    }

    // Update captionPreview in store ONLY if at least one platform edit actually succeeded
    const anyOk = results.some((r) => r.ok);
    const updated = anyOk
      ? await store.update(post.id, { caption: cleanCaption })
      : post;

    return { post: updated, results };
  }

  async function resetState() {
    for (const entry of pendingConfirmations.values()) {
      entry.done = true;
      clearTimeout(entry.timeoutTimer);
    }
    const clearedConfirmations = pendingConfirmations.size;
    pendingConfirmations.clear();

    for (const del of pendingDeletes.values()) {
      clearTimeout(del.timer);
    }
    const clearedDeletes = pendingDeletes.size;
    pendingDeletes.clear();

    missedAlertsQueue.length = 0;
    resultMsgToPostId.clear();
    retryLocks.clear();

    const schedRes =
      scheduler && typeof scheduler.reset === 'function'
        ? await scheduler.reset()
        : { clearedJobs: 0, removedFiles: 0 };
    const storeRes =
      store && typeof store.reset === 'function'
        ? await store.reset()
        : { clearedPosts: 0 };
    const clearedSeen =
      whatsapp && typeof whatsapp.clearSeenMessages === 'function'
        ? await whatsapp.clearSeenMessages()
        : 0;

    return {
      clearedPosts: storeRes?.clearedPosts || 0,
      clearedJobs: schedRes?.clearedJobs || 0,
      removedFiles: schedRes?.removedFiles || 0,
      clearedConfirmations,
      clearedDeletes,
      clearedSeen,
    };
  }

  return {
    handleApprovedPost,
    handleConfirmationReply,
    handleConfirmationReaction,
    handleTextCommand,
    retryPost,
    deletePost,
    editPostCaption,
    cancelPost,
    reschedulePost,
    resetState,
    formatQueueReply,
    formatStatusReply,
    runScheduledJob,
    markScheduledJobMissed,
    flushMissedAlerts,
    executePublish,
    _pendingConfirmations: pendingConfirmations,
    _pendingDeletes: pendingDeletes,
  };
}
