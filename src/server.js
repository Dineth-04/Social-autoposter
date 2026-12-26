import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { config } from './config.js';
import { logger, safeErrorMessage } from './logger.js';
import { verifyBasicAuthHeader } from './security.js';
import { configureCloudinary } from './cloudinary.js';
import { createPostStore } from './store.js';
import { createScheduler } from './scheduler.js';
import { createWhatsAppClient } from './whatsapp.js';
import { createPipeline } from './pipeline.js';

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

function sanitizePostForApi(post) {
  return {
    id: post.id,
    createdAt: post.createdAt,
    scheduledFor: post.scheduledFor || null,
    captionPreview: post.captionPreview || '',
    status: post.status || 'pending',
    cloudinaryCleaned: Boolean(post.cloudinaryCleaned),
    platforms: {
      facebook: {
        status: post.platforms?.facebook?.status || 'pending',
        reason: post.platforms?.facebook?.reason || null,
      },
      instagram: {
        status: post.platforms?.instagram?.status || 'pending',
        reason: post.platforms?.instagram?.reason || null,
      },
      linkedin: {
        status: post.platforms?.linkedin?.status || 'pending',
        reason: post.platforms?.linkedin?.reason || null,
      },
      whatsapp_channel: {
        status: post.platforms?.whatsapp_channel?.status || 'pending',
        reason: post.platforms?.whatsapp_channel?.reason || null,
      },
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
      const succeededPosts = posts.filter((p) => p.status === 'ok').length;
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

  app.post('/api/posts/:id/retry', retryLimiter, async (req, res, next) => {
    try {
      const postId = String(req.params.id || '').trim();
      if (!UUID_RE.test(postId)) {
        res.status(400).json({ error: 'Invalid post ID format (expected UUID).' });
        return;
      }

      const rawPlatform = req.body?.platform;
      const platform =
        typeof rawPlatform === 'string' && rawPlatform.trim()
          ? rawPlatform.trim()
          : null;

      const updated = await pipeline.retryPost(postId, platform);
      res.json({ post: sanitizePostForApi(updated) });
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
      if (pipeline) {
        await pipeline.runScheduledJob(job);
      }
    },
    onMissed: async (job) => {
      if (pipeline) {
        await pipeline.markScheduledJobMissed(job);
      }
    },
  });
  await scheduler.init();

  const whatsapp = createWhatsAppClient({
    whatsappConfig: config.whatsapp,
    maxImageBytes: config.maxImageBytes,
    onApprovedPost: async (payload) => {
      if (pipeline) {
        await pipeline.handleApprovedPost(payload);
      }
    },
  });

  pipeline = createPipeline({ config, store, scheduler, whatsapp });
  const app = createApp({ store, scheduler, whatsapp, pipeline });

  const bindHost = config.dashboard.host || '127.0.0.1';
  const server = app.listen(config.dashboard.port, bindHost, () => {
    logger.info('Dashboard server listening', {
      host: bindHost,
      port: config.dashboard.port,
      timezone: config.timezone,
    });
  });

  scheduler.start();
  whatsapp.connect().catch((err) => {
    logger.error('Initial WhatsApp connection failed', { error: safeErrorMessage(err) });
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down gracefully', { signal });
    scheduler.stop();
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
