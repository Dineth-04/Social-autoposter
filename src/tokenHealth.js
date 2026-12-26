import cron from 'node-cron';
import { logger, redact, safeErrorMessage } from './logger.js';

const REQUEST_TIMEOUT_MS = 25_000;
const LINKEDIN_TOKEN_LIFETIME_DAYS = 60;
const ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function computeDaysRemaining(expiresMs, nowMs) {
  if (!Number.isFinite(expiresMs)) return null;
  return Math.ceil((expiresMs - nowMs) / MS_PER_DAY);
}

/**
 * Checks Meta Graph API token health via /debug_token when META_APP_ID and
 * META_APP_SECRET are configured. Never returns or logs token values or secrets.
 */
export async function checkMetaTokenHealth({ metaConfig, tokenWarnDays = 7, nowMs = Date.now() }) {
  const appId = metaConfig?.appId || '';
  const appSecret = metaConfig?.appSecret || '';
  const pageAccessToken = metaConfig?.pageAccessToken || '';
  const apiVersion = metaConfig?.apiVersion || 'v27.0';

  if (!appId || !appSecret) {
    return {
      configured: false,
      status: 'unknown',
      isValid: null,
      expiresAt: null,
      neverExpires: false,
      dataAccessExpiresAt: null,
      daysRemaining: null,
      scopes: [],
      igDeleteSupported: null,
      note: 'Set META_APP_ID and META_APP_SECRET to enable Meta /debug_token checks.',
      error: null,
    };
  }

  if (!pageAccessToken) {
    return {
      configured: true,
      status: 'invalid',
      isValid: false,
      expiresAt: null,
      neverExpires: false,
      dataAccessExpiresAt: null,
      daysRemaining: null,
      scopes: [],
      igDeleteSupported: false,
      note: null,
      error: 'META_PAGE_ACCESS_TOKEN is missing.',
    };
  }

  const endpoint =
    `https://graph.facebook.com/${encodeURIComponent(apiVersion)}/debug_token` +
    `?input_token=${encodeURIComponent(pageAccessToken)}`;

  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${appId}|${appSecret}`,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.data) {
      const detail = json?.error?.message || `HTTP ${res.status}`;
      return {
        configured: true,
        status: 'invalid',
        isValid: false,
        expiresAt: null,
        neverExpires: false,
        dataAccessExpiresAt: null,
        daysRemaining: null,
        scopes: [],
        igDeleteSupported: false,
        note: null,
        error: `Meta debug_token check failed: ${safeErrorMessage(redact(detail))}`,
      };
    }

    const d = json.data;
    const isValid = Boolean(d.is_valid);
    const expiresAtSec = Number(d.expires_at || 0);
    const neverExpires = expiresAtSec === 0;
    const expiresAtIso = neverExpires ? null : new Date(expiresAtSec * 1000).toISOString();

    const dataAccessSec = Number(d.data_access_expires_at || 0);
    const dataAccessIso = dataAccessSec > 0 ? new Date(dataAccessSec * 1000).toISOString() : null;

    const scopes = Array.isArray(d.scopes)
      ? d.scopes.filter((s) => typeof s === 'string').slice(0, 50)
      : [];
    const igDeleteSupported = scopes.includes('instagram_manage_contents');

    const expDays = neverExpires ? null : computeDaysRemaining(expiresAtSec * 1000, nowMs);
    const dataDays = dataAccessSec > 0 ? computeDaysRemaining(dataAccessSec * 1000, nowMs) : null;
    const effectiveDays =
      expDays !== null && dataDays !== null
        ? Math.min(expDays, dataDays)
        : expDays !== null
          ? expDays
          : dataDays;

    let status = 'healthy';
    if (!isValid || (effectiveDays !== null && effectiveDays <= 0)) {
      status = 'invalid';
    } else if (effectiveDays !== null && effectiveDays <= tokenWarnDays) {
      status = 'warning';
    }

    const note = !igDeleteSupported
      ? 'Scope "instagram_manage_contents" is missing (needed only for Instagram deletion).'
      : null;

    return {
      configured: true,
      status,
      isValid,
      expiresAt: neverExpires ? 'Never' : expiresAtIso,
      neverExpires,
      dataAccessExpiresAt: dataAccessIso,
      daysRemaining: effectiveDays,
      scopes,
      igDeleteSupported,
      note,
      error: null,
    };
  } catch (err) {
    return {
      configured: true,
      status: 'warning',
      isValid: null,
      expiresAt: null,
      neverExpires: false,
      dataAccessExpiresAt: null,
      daysRemaining: null,
      scopes: [],
      igDeleteSupported: null,
      note: null,
      error: `Meta token check error: ${safeErrorMessage(redact(err))}`,
    };
  }
}

/**
 * Calculates remaining days out of a 60-day LinkedIn token lifetime when
 * LINKEDIN_TOKEN_ISSUED_AT (YYYY-MM-DD) is provided.
 */
export function checkLinkedInTokenHealth({
  linkedinConfig,
  tokenWarnDays = 7,
  nowMs = Date.now(),
}) {
  const issuedAt = linkedinConfig?.tokenIssuedAt || null;
  if (!issuedAt || !/^\d{4}-\d{2}-\d{2}$/.test(issuedAt)) {
    return {
      configured: false,
      status: 'unknown',
      issuedAt: null,
      expiresAt: null,
      daysRemaining: null,
      note: 'Set LINKEDIN_TOKEN_ISSUED_AT (YYYY-MM-DD) to track 60-day LinkedIn token expiry.',
      error: null,
    };
  }

  const issuedMs = Date.parse(`${issuedAt}T00:00:00.000Z`);
  if (Number.isNaN(issuedMs)) {
    return {
      configured: false,
      status: 'warning',
      issuedAt: null,
      expiresAt: null,
      daysRemaining: null,
      note: null,
      error: 'LINKEDIN_TOKEN_ISSUED_AT is not a valid date.',
    };
  }

  const expiresMs = issuedMs + LINKEDIN_TOKEN_LIFETIME_DAYS * MS_PER_DAY;
  const daysRemaining = computeDaysRemaining(expiresMs, nowMs);

  let status = 'healthy';
  if (daysRemaining <= 0) status = 'invalid';
  else if (daysRemaining <= tokenWarnDays) status = 'warning';

  return {
    configured: true,
    status,
    issuedAt,
    expiresAt: new Date(expiresMs).toISOString().slice(0, 10),
    daysRemaining,
    note: null,
    error: null,
  };
}

function summarizeOverallStatus(meta, linkedin) {
  const statuses = [meta.status, linkedin.status];
  if (statuses.includes('invalid')) return 'invalid';
  if (statuses.includes('warning')) return 'warning';
  if (statuses.includes('healthy')) return 'healthy';
  return 'unknown';
}

/**
 * Formats a concise, secret-free alert message for logs and private admin DM.
 */
export function formatTokenAlertMessage(health) {
  const lines = ['⚠️ Token Health Alert:'];
  if (health.meta.status === 'invalid' || health.meta.status === 'warning') {
    const detail = health.meta.error
      ? health.meta.error
      : health.meta.daysRemaining !== null
        ? `${health.meta.daysRemaining} day(s) remaining`
        : 'token invalid';
    lines.push(`• Meta: ${health.meta.status} — ${safeErrorMessage(redact(detail))}`);
  }
  if (health.linkedin.status === 'invalid' || health.linkedin.status === 'warning') {
    const detail = health.linkedin.error
      ? health.linkedin.error
      : `${health.linkedin.daysRemaining} day(s) remaining (expires ${health.linkedin.expiresAt})`;
    lines.push(`• LinkedIn: ${health.linkedin.status} — ${safeErrorMessage(redact(detail))}`);
  }
  return redact(lines.join('\n'));
}

/**
 * Creates a proactive token health monitor that runs once at startup and once
 * daily via node-cron, throttling admin WhatsApp alerts to at most once per 24h.
 */
export function createTokenHealthMonitor({ config, whatsapp }) {
  const tokenWarnDays = config?.workflow?.tokenWarnDays ?? 7;
  const timezone = config?.timezone || 'Asia/Colombo';
  let cronTask = null;
  let lastAlertAtMs = 0;

  let latestHealth = {
    overallStatus: 'unknown',
    checkedAt: null,
    warnDays: tokenWarnDays,
    meta: checkMetaTokenHealthPlaceholder(),
    linkedin: checkLinkedInTokenHealth({
      linkedinConfig: config?.linkedin,
      tokenWarnDays,
    }),
  };

  function checkMetaTokenHealthPlaceholder() {
    return {
      configured: Boolean(config?.meta?.appId && config?.meta?.appSecret),
      status: 'unknown',
      isValid: null,
      expiresAt: null,
      neverExpires: false,
      dataAccessExpiresAt: null,
      daysRemaining: null,
      scopes: [],
      igDeleteSupported: null,
      note: 'Health check has not run yet.',
      error: null,
    };
  }

  async function runCheck({ nowMs = Date.now(), sendAlerts = true } = {}) {
    const [meta, linkedin] = await Promise.all([
      checkMetaTokenHealth({ metaConfig: config?.meta, tokenWarnDays, nowMs }),
      Promise.resolve(
        checkLinkedInTokenHealth({ linkedinConfig: config?.linkedin, tokenWarnDays, nowMs })
      ),
    ]);

    const overallStatus = summarizeOverallStatus(meta, linkedin);
    latestHealth = {
      overallStatus,
      checkedAt: new Date(nowMs).toISOString(),
      warnDays: tokenWarnDays,
      meta,
      linkedin,
    };

    if (overallStatus === 'invalid' || overallStatus === 'warning') {
      const alertText = formatTokenAlertMessage(latestHealth);
      logger.warn('Proactive token health warning', {
        overallStatus,
        metaStatus: meta.status,
        metaDaysRemaining: meta.daysRemaining,
        linkedinStatus: linkedin.status,
        linkedinDaysRemaining: linkedin.daysRemaining,
      });

      const firstAdmin = config?.whatsapp?.adminSenders?.[0];
      const canAlert =
        sendAlerts &&
        firstAdmin &&
        typeof whatsapp?.sendDirectText === 'function' &&
        nowMs - lastAlertAtMs >= ALERT_COOLDOWN_MS;

      if (canAlert) {
        const sent = await whatsapp.sendDirectText(firstAdmin, alertText).catch(() => false);
        if (sent) {
          lastAlertAtMs = nowMs;
        }
      }
    } else if (meta.note) {
      logger.info('Meta token health info', { note: meta.note });
    }

    return latestHealth;
  }

  return {
    runCheck,
    getHealth() {
      return {
        overallStatus: latestHealth.overallStatus,
        checkedAt: latestHealth.checkedAt,
        warnDays: latestHealth.warnDays,
        meta: { ...latestHealth.meta, scopes: [...(latestHealth.meta.scopes || [])] },
        linkedin: { ...latestHealth.linkedin },
      };
    },
    start() {
      // Run once at startup (non-blocking)
      runCheck().catch((err) => {
        logger.warn('Initial token health check failed', { error: safeErrorMessage(redact(err)) });
      });

      if (!cronTask) {
        cronTask = cron.schedule(
          '0 9 * * *',
          () => {
            runCheck().catch((err) => {
              logger.warn('Scheduled token health check failed', {
                error: safeErrorMessage(redact(err)),
              });
            });
          },
          { timezone }
        );
      }
    },
    stop() {
      if (cronTask) {
        cronTask.stop();
        cronTask = null;
      }
    },
  };
}
