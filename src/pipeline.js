import fs from 'node:fs/promises';
import path from 'node:path';
import { logger, redact, safeErrorMessage } from './logger.js';
import { validateImageBuffer, sanitizeCaption } from './security.js';
import { uploadTempFlyer, deleteTempFlyer } from './cloudinary.js';
import { publishToFacebook } from './publishers/facebook.js';
import { publishToInstagram } from './publishers/instagram.js';
import { publishToLinkedIn } from './publishers/linkedin.js';
import {
  parseScheduleDirective,
  savePendingFlyer,
  deletePendingFlyer,
  resolveSafePendingPath,
} from './scheduler.js';

const ALL_PLATFORMS = ['facebook', 'instagram', 'linkedin', 'whatsapp_channel'];
const PLATFORM_LABELS = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  linkedin: 'LinkedIn',
  whatsapp_channel: 'WhatsApp Channel',
};

function shortReason(rawErr) {
  if (!rawErr) return 'Unknown error';
  const msg = safeErrorMessage(redact(rawErr));
  if (/\b401\b|\b403\b|unauthorized|expired|permission|token/i.test(msg)) {
    return 'Token expired or unauthorized';
  }
  if (/timeout|timed out|abort/i.test(msg)) {
    return 'Request timed out';
  }
  return msg.replace(/https?:\/\/\S+/g, '[url]').slice(0, 90);
}

/**
 * Formats the concise WhatsApp group confirmation reply:
 * Post Results:
 * ✅ Facebook
 * ✅ Instagram
 * ❌ LinkedIn (Token expired or unauthorized)
 * ✅ WhatsApp Channel
 */
export function formatPostResultsMessage(platformResults = {}) {
  const lines = ['Post Results:'];
  for (const key of ALL_PLATFORMS) {
    const label = PLATFORM_LABELS[key];
    const info = platformResults[key];
    if (info?.status === 'ok') {
      lines.push(`✅ ${label}`);
    } else if (info?.status === 'failed') {
      const reason = info.reason ? ` (${info.reason})` : '';
      lines.push(`❌ ${label}${reason}`);
    } else {
      lines.push(`⏳ ${label}`);
    }
  }
  return lines.join('\n');
}

/**
 * Orchestrates publishing across Facebook, Instagram, LinkedIn, and WhatsApp Channel:
 * - Uses Promise.allSettled() so one failure never stops the other three.
 * - Uploads to Cloudinary ONLY ONCE per post (shared by FB & IG), waits until
 *   both FB & IG finish, and calls deleteTempFlyer(publicId) inside finally.
 * - Replies concisely in the WhatsApp group with redacted status lines.
 * - Supports retrying only failed platforms from the dashboard while a local
 *   temp file still exists in data/pending/; returns a clear privacy message
 *   once purged.
 */
export function createPipeline({ config, store, scheduler, whatsapp }) {
  const pendingDir =
    config?.paths?.pendingDir || path.resolve(process.cwd(), 'data', 'pending');

  // Maps postId -> { filename, mimeType } ONLY for failed/partial posts that can be retried
  const retryFiles = new Map();
  const MAX_RETRY_FILES = 20;

  async function purgeRetryFile(postId) {
    const entry = retryFiles.get(postId);
    if (!entry) return;
    retryFiles.delete(postId);
    await deletePendingFlyer(pendingDir, entry.filename);
  }

  async function keepRetryFile(postId, imageBuffer, mimeType) {
    if (retryFiles.has(postId)) return;
    while (retryFiles.size >= MAX_RETRY_FILES) {
      const oldestKey = retryFiles.keys().next().value;
      if (oldestKey === undefined) break;
      await purgeRetryFile(oldestKey);
    }
    try {
      const saved = await savePendingFlyer(pendingDir, imageBuffer, mimeType);
      retryFiles.set(postId, { filename: saved.filename, mimeType });
    } catch (err) {
      logger.warn('Could not retain retry flyer buffer', {
        error: safeErrorMessage(redact(err)),
      });
    }
  }

  async function executePublish({
    postId,
    imageBuffer,
    mimeType = 'image/jpeg',
    caption,
    platformsToRun = ALL_PLATFORMS,
  }) {
    const needFacebook = platformsToRun.includes('facebook');
    const needInstagram = platformsToRun.includes('instagram');
    const needLinkedIn = platformsToRun.includes('linkedin');
    const needWhatsApp = platformsToRun.includes('whatsapp_channel');
    const needCloudinary = needFacebook || needInstagram;

    let uploaded = null;
    let cloudinaryCleaned = !needCloudinary;
    const platformResults = {};

    // Wrap Meta calls inside a helper so we guarantee deleteTempFlyer runs after BOTH finish
    const metaPromise = (async () => {
      if (!needCloudinary) return [];
      try {
        uploaded = await uploadTempFlyer(imageBuffer, mimeType);
      } catch (err) {
        const reason = shortReason(err);
        const failed = [];
        if (needFacebook) failed.push({ platform: 'facebook', ok: false, reason });
        if (needInstagram) failed.push({ platform: 'instagram', ok: false, reason });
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
              reason: res?.ok ? null : shortReason(res?.error),
            }),
            (err) => ({ platform: 'facebook', ok: false, reason: shortReason(err) })
          )
        );
      }
      if (needInstagram) {
        metaCalls.push(
          publishToInstagram({
            imageUrl: uploaded.secureUrl,
            caption,
            metaConfig: config.meta,
          }).then(
            (res) => ({
              platform: 'instagram',
              ok: Boolean(res?.ok),
              reason: res?.ok ? null : shortReason(res?.error),
            }),
            (err) => ({ platform: 'instagram', ok: false, reason: shortReason(err) })
          )
        );
      }

      try {
        const settledMeta = await Promise.allSettled(metaCalls);
        return settledMeta.map((s) =>
          s.status === 'fulfilled'
            ? s.value
            : { platform: 'unknown', ok: false, reason: shortReason(s.reason) }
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
            reason: res?.ok ? null : shortReason(res?.error),
          }),
          (err) => ({ platform: 'linkedin', ok: false, reason: shortReason(err) })
        )
      : Promise.resolve(null);

    const whatsappPromise = needWhatsApp
      ? whatsapp
          .publishToChannel(imageBuffer, mimeType, caption)
          .then(
            () => ({ platform: 'whatsapp_channel', ok: true, reason: null }),
            (err) => ({ platform: 'whatsapp_channel', ok: false, reason: shortReason(err) })
          )
      : Promise.resolve(null);

    const [metaSettled, linkedinSettled, waSettled] = await Promise.allSettled([
      metaPromise,
      linkedinPromise,
      whatsappPromise,
    ]);

    if (metaSettled.status === 'fulfilled' && Array.isArray(metaSettled.value)) {
      for (const item of metaSettled.value) {
        if (ALL_PLATFORMS.includes(item.platform)) {
          platformResults[item.platform] = {
            status: item.ok ? 'ok' : 'failed',
            reason: item.ok ? null : item.reason,
          };
        }
      }
    } else if (needCloudinary) {
      const reason = shortReason(metaSettled.reason);
      if (needFacebook) platformResults.facebook = { status: 'failed', reason };
      if (needInstagram) platformResults.instagram = { status: 'failed', reason };
    }

    if (needLinkedIn) {
      const item =
        linkedinSettled.status === 'fulfilled' && linkedinSettled.value
          ? linkedinSettled.value
          : { ok: false, reason: shortReason(linkedinSettled.reason) };
      platformResults.linkedin = {
        status: item.ok ? 'ok' : 'failed',
        reason: item.ok ? null : item.reason,
      };
    }

    if (needWhatsApp) {
      const item =
        waSettled.status === 'fulfilled' && waSettled.value
          ? waSettled.value
          : { ok: false, reason: shortReason(waSettled.reason) };
      platformResults.whatsapp_channel = {
        status: item.ok ? 'ok' : 'failed',
        reason: item.ok ? null : item.reason,
      };
    }

    // Extra safety: ensure Cloudinary cleanup flag is recorded even if outer branch threw
    if (uploaded?.publicId && !cloudinaryCleaned) {
      cloudinaryCleaned = await deleteTempFlyer(uploaded.publicId);
    }

    const existing = await store.getById(postId);
    const mergedPlatforms = {
      ...(existing?.platforms || {}),
      ...platformResults,
    };

    const anyFailed = ALL_PLATFORMS.some((p) => mergedPlatforms[p]?.status === 'failed');
    if (anyFailed) {
      await keepRetryFile(postId, imageBuffer, mimeType);
    } else {
      await purgeRetryFile(postId);
    }

    const updated = await store.update(postId, {
      platforms: mergedPlatforms,
      cloudinaryCleaned,
    });

    return updated;
  }

  async function handleApprovedPost({
    rawMessage,
    imageBuffer,
    mimeType = 'image/jpeg',
    scheduleToken = null,
    caption: rawCaption = '',
  }) {
    const cleanInputCaption = sanitizeCaption(rawCaption);

    let mediaMeta;
    try {
      mediaMeta = await validateImageBuffer(imageBuffer, config.maxImageBytes);
    } catch (err) {
      await whatsapp.replyStatus(rawMessage, `Rejected: ${shortReason(err)}`);
      return null;
    }

    const scheduleResult = parseScheduleDirective({
      scheduleToken,
      caption: cleanInputCaption,
    });
    if (!scheduleResult.ok) {
      await whatsapp.replyStatus(rawMessage, scheduleResult.error);
      return null;
    }

    const finalCaption = sanitizeCaption(scheduleResult.caption);
    const isScheduled = Boolean(scheduleResult.scheduledForIso);

    const initialPlatforms = Object.fromEntries(
      ALL_PLATFORMS.map((p) => [
        p,
        { status: isScheduled ? 'scheduled' : 'pending', reason: null },
      ])
    );

    const record = await store.create({
      caption: finalCaption,
      scheduledFor: scheduleResult.scheduledForIso,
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
          mimeType: mediaMeta.mime || mimeType,
        });
        await whatsapp.replyStatus(
          rawMessage,
          `Scheduled for ${scheduleResult.displayTime}.`
        );
      } catch (err) {
        await store.update(record.id, {
          platforms: Object.fromEntries(
            ALL_PLATFORMS.map((p) => [p, { status: 'failed', reason: shortReason(err) }])
          ),
        });
        await whatsapp.replyStatus(rawMessage, `Could not schedule post: ${shortReason(err)}`);
      }
      return record;
    }

    const result = await executePublish({
      postId: record.id,
      imageBuffer,
      mimeType: mediaMeta.mime || mimeType,
      caption: finalCaption,
    });

    await whatsapp.replyStatus(rawMessage, formatPostResultsMessage(result?.platforms));
    return result;
  }

  async function retryPost(postId, requestedPlatform = null) {
    const post = await store.getById(postId);
    if (!post) {
      const err = new Error('Post not found.');
      err.statusCode = 404;
      throw err;
    }

    let platformsToRun;
    if (requestedPlatform) {
      if (!ALL_PLATFORMS.includes(requestedPlatform)) {
        const err = new Error(`Unsupported platform: ${requestedPlatform}`);
        err.statusCode = 400;
        throw err;
      }
      platformsToRun = [requestedPlatform];
    } else {
      platformsToRun = ALL_PLATFORMS.filter(
        (p) => post.platforms?.[p]?.status !== 'ok'
      );
    }

    if (platformsToRun.length === 0) {
      return post;
    }

    const entry = retryFiles.get(postId);
    if (!entry?.filename) {
      const err = new Error(
        'The image was already purged for privacy and cannot be retried automatically. Please re-submit from WhatsApp.'
      );
      err.statusCode = 409;
      throw err;
    }

    let imageBuffer;
    try {
      const fullPath = resolveSafePendingPath(pendingDir, entry.filename);
      imageBuffer = await fs.readFile(fullPath);
    } catch {
      retryFiles.delete(postId);
      const err = new Error(
        'The image was already purged for privacy and cannot be retried automatically. Please re-submit from WhatsApp.'
      );
      err.statusCode = 409;
      throw err;
    }

    return executePublish({
      postId,
      imageBuffer,
      mimeType: entry.mimeType || 'image/jpeg',
      caption: post.captionPreview || '',
      platformsToRun,
    });
  }

  async function runScheduledJob(job) {
    if (!job?.imageBuffer) {
      throw new Error('Scheduled job is missing its flyer image buffer.');
    }
    await executePublish({
      postId: job.postId,
      imageBuffer: job.imageBuffer,
      mimeType: job.mimeType || 'image/jpeg',
      caption: job.caption || '',
    });
  }

  async function markScheduledJobMissed(job) {
    if (!job?.postId) return;
    await store.update(job.postId, {
      platforms: Object.fromEntries(
        ALL_PLATFORMS.map((p) => [p, { status: 'missed', reason: 'Expired while offline (>15 min).' }])
      ),
    });
  }

  return {
    handleApprovedPost,
    retryPost,
    runScheduledJob,
    markScheduledJobMissed,
    executePublish,
  };
}
