import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { config } from './config.js';
import { logger, safeErrorMessage } from './logger.js';
import { verifyBasicAuthHeader, isSafeHttpsUrl } from './security.js';
import { configureCloudinary } from './cloudinary.js';
import { createPostStore } from './store.js';
import { createScheduler, formatColomboDateTime } from './scheduler.js';
import { createWhatsAppClient } from './whatsapp.js';
import { createPipeline } from './pipeline.js';
import { createTokenHealthMonitor } from './tokenHealth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.resolve(__dirname, '..', 'public');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertDashboardCredentials(dashboardConfig) {
  if (
    !dashboardConfig?.user ||
    !String(dashboardConfig.user).trim() ||
    !dashboardConfig?.password ||
    !String(dashboardConfig.password).trim()
  ) {
    throw new Error(
      'DASHBOARD_USER and DASHBOARD_PASSWORD must be non-empty so the dashboard cannot run unprotected.'
    );
  }
}

function makeBasicAuthMiddleware(dashboardConfig) {
  return (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (
      verifyBasicAuthHeader(
        authHeader,
        dashboardConfig.user,
        dashboardConfig.password
      )
    ) {
      next();
      return;
    }

    res.setHeader('WWW-Authenticate', 'Basic realm="CSESS Auto-Poster Dashboard"');
    res.status(401).json({ error: 'Authentication required.' });
  };
}

const CSV_FORMULA_PREFIX_RE = /^[\t\r=+\-@]/;

/**
 * Neutralizes CSV formula injection (prefixing cells starting with =,+,-,@,tab,CR with ')
 * before applying RFC 4180 double-quote escaping.
 */
export function escapeCsvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  const trimmedStart = str.replace(/^ +/, '');
  if (str.length > 0 && (CSV_FORMULA_PREFIX_RE.test(str) || CSV_FORMULA_PREFIX_RE.test(trimmedStart))) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function sanitizePlatformForApi(entry) {
  const rawUrl = entry?.url ?? entry?.extra?.url ?? null;
  const safeUrl = isSafeHttpsUrl(rawUrl) ? rawUrl.trim() : null;
  return {
    status: entry?.status || 'pending',
    remoteId: entry?.remoteId || null,
    url: safeUrl,
    extra: entry?.extra && typeof entry.extra === 'object' ? entry.extra : {},
    error: entry?.error ?? entry?.reason ?? null,
    attempts: Number.isInteger(entry?.attempts) ? entry.attempts : 0,
    lastAttemptAt: entry?.lastAttemptAt || null,
  };
}

const ALLOWED_RETRY_PLATFORMS = new Set([
  'facebook',
  'instagram',
  'linkedin',
  'whatsapp',
  'whatsapp_channel',
]);

function sanitizePostForApi(post) {
  const waEntry = post.platforms?.whatsapp ?? post.platforms?.whatsapp_channel;
  const hasCached = Boolean(post.pendingFile);
  return {
    id: post.id,
    code: post.code || null,
    createdAt: post.createdAt,
    updatedAt: post.updatedAt || post.createdAt,
    scheduledFor: post.scheduledFor || null,
    captionPreview: post.captionPreview || '',
    status: post.status || 'pending',
    cloudinaryCleaned: Boolean(post.cloudinaryCleaned),
    hasCachedImage: hasCached,
    hasRetryImage: hasCached,
    senderHash: post.senderHash || null,
    platforms: {
      facebook: sanitizePlatformForApi(post.platforms?.facebook),
      instagram: sanitizePlatformForApi(post.platforms?.instagram),
      linkedin: sanitizePlatformForApi(post.platforms?.linkedin),
      whatsapp: sanitizePlatformForApi(waEntry),
    },
  };
}

function sanitizeJobForApi(job) {
  return {
    id: job.id,
    postId: job.postId || null,
    runAt: job.runAt,
    captionPreview: String(job.caption || '').slice(0, 140),
    status: job.status || 'scheduled',
    reason: job.reason ? safeErrorMessage(job.reason).slice(0, 120) : null,
  };
}

export function createApp({
  store,
  scheduler,
  whatsapp,
  pipeline,
  tokenHealth = null,
  dashboardConfig = config.dashboard,
  timezone = config.timezone,
}) {
  assertDashboardCredentials(dashboardConfig);

  const app = express();
  app.disable('x-powered-by');

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );

  app.use(express.json({ limit: '32kb' }));

  // Minimal liveness endpoint (no version numbers, chat IDs, or uptime leaks)
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many requests. Please slow down.' },
  });

  const retryLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Retry rate limit exceeded (max 10 per minute).' },
  });

  // Protect dashboard HTML, static files, and all /api/* routes with timing-safe Basic Auth
  app.use(makeBasicAuthMiddleware(dashboardConfig));
  app.use('/api', apiLimiter);

  app.get('/api/status', async (_req, res, next) => {
    try {
      const [posts, jobs] = await Promise.all([
        store.list(),
        scheduler.listJobs(),
      ]);

      const totalPosts = posts.length;
      const succeededPosts = posts.filter(
        (p) => p.status === 'completed' || p.status === 'ok'
      ).length;
      const failedPosts = posts.filter(
        (p) => p.status === 'failed' || p.status === 'partial' || p.status === 'missed'
      ).length;
      const scheduledJobs = jobs.filter((j) => j.status === 'scheduled');

      res.json({
        whatsappState: whatsapp.getState(),
        timezone,
        totalPosts,
        succeededPosts,
        failedPosts,
        scheduledCount: scheduledJobs.length,
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/posts', async (_req, res, next) => {
    try {
      const posts = await store.list();
      res.json({ posts: posts.map(sanitizePostForApi) });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/posts/export.csv', async (_req, res, next) => {
    try {
      const posts = await store.list();
      const headers = [
        'Date (Asia/Colombo)',
        'Short Code',
        'Status',
        'Scheduled For',
        'Caption Snippet',
        'Facebook',
        'Instagram',
        'LinkedIn',
        'WhatsApp Channel',
        'Links',
      ];
      const rows = [headers.map(escapeCsvCell).join(',')];
      for (const raw of posts) {
        const post = sanitizePostForApi(raw);
        const colomboDate = post.createdAt ? formatColomboDateTime(post.createdAt) : '';
        const scheduledStr = post.scheduledFor ? formatColomboDateTime(post.scheduledFor) : '';
        const links = [
          post.platforms.facebook.url,
          post.platforms.instagram.url,
          post.platforms.linkedin.url,
          post.platforms.whatsapp.url,
        ].filter(Boolean).join(' | ');
        rows.push(
          [
            colomboDate,
            post.code || post.id.slice(0, 8),
            post.status,
            scheduledStr,
            String(post.captionPreview || '').slice(0, 140),
            post.platforms.facebook.status,
            post.platforms.instagram.status,
            post.platforms.linkedin.status,
            post.platforms.whatsapp.status,
            links,
          ]
            .map(escapeCsvCell)
            .join(',')
        );
      }

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="csess-posts.csv"');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(rows.join('\r\n'));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/schedules', async (_req, res, next) => {
    try {
      const jobs = await scheduler.listJobs();
      res.json({
        schedules: jobs.map(sanitizeJobForApi),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/health-tokens', (_req, res) => {
    if (!tokenHealth || typeof tokenHealth.getHealth !== 'function') {
      res.json({
        overallStatus: 'unknown',
        checkedAt: null,
        warnDays: 7,
        meta: { configured: false, status: 'unknown', scopes: [] },
        linkedin: { configured: false, status: 'unknown' },
      });
      return;
    }
    res.json(tokenHealth.getHealth());
  });

  app.post('/api/posts/:id/retry', retryLimiter, async (req, res, next) => {
    try {
      const postId = String(req.params.id || '').trim();
      if (!UUID_RE.test(postId)) {
        res.status(400).json({ error: 'Invalid post ID format (expected UUID).' });
        return;
      }

      let optionalPlatforms = null;
      if (req.body?.platforms !== undefined) {
        if (!Array.isArray(req.body.platforms)) {
          res.status(400).json({ error: '"platforms" must be an array of platform names.' });
          return;
        }
        const validated = [];
        for (const item of req.body.platforms) {
          if (typeof item !== 'string' || !ALLOWED_RETRY_PLATFORMS.has(item.trim().toLowerCase())) {
            res.status(400).json({ error: `Unsupported platform in "platforms": ${String(item)}` });
            return;
          }
          validated.push(item.trim().toLowerCase());
        }
        optionalPlatforms = validated.length > 0 ? validated : null;
      } else if (typeof req.body?.platform === 'string' && req.body.platform.trim()) {
        const single = req.body.platform.trim().toLowerCase();
        if (!ALLOWED_RETRY_PLATFORMS.has(single)) {
          res.status(400).json({ error: `Unsupported platform: ${single}` });
          return;
        }
        optionalPlatforms = [single];
      }

      const updated = await pipeline.retryPost(postId, optionalPlatforms);
      res.json({
        post: sanitizePostForApi(updated),
        ...(updated?._retrySummary ? { retried: updated._retrySummary.retried, untouched: updated._retrySummary.untouched } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/posts/:id/delete', retryLimiter, async (req, res, next) => {
    try {
      const postId = String(req.params.id || '').trim();
      if (!UUID_RE.test(postId)) {
        res.status(400).json({ error: 'Invalid post ID format (expected UUID).' });
        return;
      }

      let optionalPlatforms = null;
      if (req.body?.platforms !== undefined) {
        if (!Array.isArray(req.body.platforms)) {
          res.status(400).json({ error: '"platforms" must be an array of platform names.' });
          return;
        }
        const validated = [];
        for (const item of req.body.platforms) {
          if (typeof item !== 'string' || !ALLOWED_RETRY_PLATFORMS.has(item.trim().toLowerCase())) {
            res.status(400).json({ error: `Unsupported platform in "platforms": ${String(item)}` });
            return;
          }
          validated.push(item.trim().toLowerCase());
        }
        optionalPlatforms = validated.length > 0 ? validated : null;
      }

      const { post, results } = await pipeline.deletePost(postId, optionalPlatforms);
      res.json({ post: sanitizePostForApi(post), results });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/posts/:id/cancel', retryLimiter, async (req, res, next) => {
    try {
      const postId = String(req.params.id || '').trim();
      if (!UUID_RE.test(postId)) {
        res.status(400).json({ error: 'Invalid post ID format (expected UUID).' });
        return;
      }

      const cancelled = await pipeline.cancelPost(postId);
      if (!cancelled) {
        res.status(404).json({ error: 'Post not found.' });
        return;
      }
      res.json({ post: sanitizePostForApi(cancelled) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/reset', retryLimiter, async (req, res, next) => {
    try {
      if (req.body?.confirm !== true) {
        res.status(400).json({ error: 'Confirmation required to reset state.' });
        return;
      }
      const summary = await pipeline.resetState();
      logger.info('Dashboard state reset completed', summary);
      res.json({ ok: true, ...summary });
    } catch (err) {
      next(err);
    }
  });

  app.use(express.static(publicDir, { index: 'index.html' }));

  app.use((err, _req, res, _next) => {
    const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    const message =
      statusCode >= 500
        ? 'Internal server error.'
        : safeErrorMessage(err);

    if (statusCode >= 500) {
      logger.error('Unhandled API error', { error: safeErrorMessage(err) });
    }
    res.status(statusCode).json({ error: message });
  });

  return app;
}

async function main() {
  assertDashboardCredentials(config.dashboard);
  configureCloudinary(config.cloudinary);

  const store = createPostStore(config.paths.historyFile);
  await store.init();

  let pipeline;
  const scheduler = createScheduler({
    filePath: config.paths.schedulesFile,
    pendingDir: config.paths.pendingDir,
    timezone: config.timezone,
    onDue: async (job) => {
      await pipeline.runScheduledJob(job);
    },
    onMissed: async (job) => {
      await pipeline.markScheduledJobMissed(job);
    },
  });
  await scheduler.init({ deferRecovery: true });

  const whatsapp = createWhatsAppClient({
    whatsappConfig: config.whatsapp,
    maxImageBytes: config.maxImageBytes,
    onApprovedPost: async (payload) => {
      if (pipeline) {
        await pipeline.handleApprovedPost(payload);
      }
    },
    onConfirmationReply: async (payload) => {
      if (pipeline) {
        await pipeline.handleConfirmationReply(payload);
      }
    },
    onConfirmationReaction: async (payload) => {
      if (pipeline) {
        await pipeline.handleConfirmationReaction(payload);
      }
    },
    onTextCommand: async (payload) => {
      if (pipeline) {
        await pipeline.handleTextCommand(payload);
      }
    },
    onConnected: async () => {
      // Recover overdue jobs only AFTER pipeline exists and WhatsApp is connected
      await scheduler.recoverOverdueJobs();
      await pipeline.flushMissedAlerts();
    },
  });

  const tokenHealth = createTokenHealthMonitor({ config, whatsapp });
  pipeline = createPipeline({ config, store, scheduler, whatsapp, tokenHealth });
  const app = createApp({ store, scheduler, whatsapp, pipeline, tokenHealth });

  const bindHost = config.dashboard.host || '127.0.0.1';
  const server = app.listen(config.dashboard.port, bindHost, () => {
    logger.info('Dashboard server listening', {
      host: bindHost,
      port: config.dashboard.port,
      timezone: config.timezone,
    });
  });

  scheduler.start();
  // Fallback in case WhatsApp takes >20s to connect on boot so overdue FB/IG/LI jobs still run
  setTimeout(() => {
    scheduler.recoverOverdueJobs().catch((err) => {
      logger.error('Fallback overdue recovery failed', { error: safeErrorMessage(err) });
    });
  }, 20_000).unref();
  store.startCleanupJob({
    pendingDir: config.paths.pendingDir,
    retryCacheHours: config.workflow.retryCacheHours,
    timezone: config.timezone,
  });
  tokenHealth.start();
  whatsapp.connect().catch((err) => {
    logger.error('Initial WhatsApp connection failed', { error: safeErrorMessage(err) });
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down gracefully', { signal });
    scheduler.stop();
    store.stopCleanupJob();
    tokenHealth.stop();
    await whatsapp.disconnect().catch(() => {});
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    logger.error('Fatal startup error', { error: safeErrorMessage(err) });
    process.exit(1);
  });
}
