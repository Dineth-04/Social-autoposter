import https from 'node:https';
import { redact, safeErrorMessage } from '../logger.js';

const REQUEST_TIMEOUT_MS = 25_000;
const PERMALINK_TIMEOUT_MS = 10_000;
const IG_MAX_CAPTION_LENGTH = 2_200;
const POLL_INTERVAL_MS = 2_000;
const POLL_MAX_DURATION_MS = 40_000;

/** Soft-fail lookup for the published Instagram media permalink; never fails an already-published post. */
async function fetchInstagramPermalink(mediaId, apiVersion, pageAccessToken) {
  try {
    const url =
      `https://graph.facebook.com/${encodeURIComponent(apiVersion)}` +
      `/${encodeURIComponent(mediaId)}?fields=permalink`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${pageAccessToken}` },
      signal: AbortSignal.timeout(PERMALINK_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const link = typeof data?.permalink === 'string' ? data.permalink.trim() : '';
    return link.startsWith('https://') ? link : null;
  } catch {
    return null;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncateCaption(text, maxLen) {
  if (typeof text !== 'string') return '';
  const codePoints = Array.from(text);
  if (codePoints.length <= maxLen) return text;
  return `${codePoints.slice(0, Math.max(0, maxLen - 3)).join('').trimEnd()}...`;
}

async function pollContainerReady({ creationId, apiVersion, pageAccessToken }) {
  const statusUrl =
    `https://graph.facebook.com/${encodeURIComponent(apiVersion)}` +
    `/${encodeURIComponent(creationId)}?fields=status_code`;

  const deadline = Date.now() + POLL_MAX_DURATION_MS;

  while (Date.now() <= deadline) {
    const res = await fetch(statusUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = data?.error?.message || `HTTP ${res.status}`;
      throw new Error(`Instagram container status check failed: ${safeErrorMessage(redact(detail))}`);
    }

    const statusCode = data?.status_code;
    if (statusCode === 'FINISHED') {
      return;
    }
    if (statusCode === 'ERROR' || statusCode === 'EXPIRED') {
      throw new Error(`Instagram media container failed with status_code=${statusCode}.`);
    }

    if (Date.now() + POLL_INTERVAL_MS > deadline) break;
    await delay(POLL_INTERVAL_MS);
  }

  throw new Error('Instagram media container did not finish processing within 40 seconds.');
}

/**
 * Publishes an image post to an Instagram Business/Creator account using the
 * 2-step Graph API flow (create container -> poll status_code -> media_publish).
 * Uses Authorization: Bearer header strictly (never token in query string).
 *
 * Returns { ok: true, id } or redacted { ok: false, error }.
 */
export async function publishToInstagram({ imageUrl, caption = '', metaConfig }) {
  try {
    const igUserId = metaConfig?.igUserId || process.env.IG_USER_ID;
    const pageAccessToken = metaConfig?.pageAccessToken || process.env.META_PAGE_ACCESS_TOKEN;
    const apiVersion = metaConfig?.apiVersion || process.env.META_API_VERSION || 'v27.0';

    if (!igUserId || !pageAccessToken) {
      return { ok: false, error: 'Missing IG_USER_ID or META_PAGE_ACCESS_TOKEN.' };
    }
    if (typeof imageUrl !== 'string' || !imageUrl.startsWith('https://')) {
      return { ok: false, error: 'Instagram publish requires a valid HTTPS imageUrl.' };
    }

    const baseUrl =
      `https://graph.facebook.com/${encodeURIComponent(apiVersion)}` +
      `/${encodeURIComponent(igUserId)}`;

    // Step A: Create media container
    const createBody = new URLSearchParams({
      image_url: imageUrl,
      caption: truncateCaption(caption, IG_MAX_CAPTION_LENGTH),
    });

    const createRes = await fetch(`${baseUrl}/media`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: createBody.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const createData = await createRes.json().catch(() => null);
    if (!createRes.ok || typeof createData?.id !== 'string' || !createData.id) {
      const detail = createData?.error?.message || `HTTP ${createRes.status}`;
      return {
        ok: false,
        error: `Instagram container creation failed: ${safeErrorMessage(redact(detail))}`,
      };
    }

    const creationId = createData.id;

    // Step B: Poll status_code every 2s up to 40s
    await pollContainerReady({ creationId, apiVersion, pageAccessToken });

    // Step C: Publish container
    const publishBody = new URLSearchParams({
      creation_id: creationId,
    });

    const publishRes = await fetch(`${baseUrl}/media_publish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: publishBody.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const publishData = await publishRes.json().catch(() => null);
    if (!publishRes.ok) {
      const detail = publishData?.error?.message || `HTTP ${publishRes.status}`;
      return {
        ok: false,
        error: `Instagram media_publish failed: ${safeErrorMessage(redact(detail))}`,
      };
    }

    if (typeof publishData?.id !== 'string' || !publishData.id) {
      return {
        ok: false,
        error: 'Instagram media_publish returned an unexpected response shape (missing id).',
      };
    }

    const permalink = await fetchInstagramPermalink(publishData.id, apiVersion, pageAccessToken);

    return {
      ok: true,
      id: publishData.id,
      remoteId: publishData.id,
      url: permalink,
      extra: permalink ? { url: permalink } : {},
    };
  } catch (err) {
    return {
      ok: false,
      error: `Instagram publish error: ${safeErrorMessage(redact(err))}`,
    };
  }
}

/**
 * Sends a DELETE request over IPv4 ONLY (family: 4) using Node.js https module
 * to avoid Meta's IPv6 routing subcode 2207085 error.
 */
function deleteJsonIPv4(urlString, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const req = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'DELETE',
        family: 4,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, data: json });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Request timed out after 25s.'));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Deletes an Instagram media object by igMediaId.
 * Forces IPv4 (family: 4) to avoid Meta error subcode 2207085 on IPv6 routes.
 */
export async function deleteInstagramMedia(igMediaId, metaConfig) {
  try {
    const pageAccessToken = metaConfig?.pageAccessToken || process.env.META_PAGE_ACCESS_TOKEN;
    const apiVersion = metaConfig?.apiVersion || process.env.META_API_VERSION || 'v27.0';

    if (!pageAccessToken) {
      return { ok: false, error: 'Missing META_PAGE_ACCESS_TOKEN.' };
    }
    if (!igMediaId || typeof igMediaId !== 'string') {
      return { ok: false, error: 'Missing Instagram media ID (remoteId).' };
    }

    const endpoint =
      `https://graph.facebook.com/${encodeURIComponent(apiVersion)}` +
      `/${encodeURIComponent(igMediaId.trim())}`;

    const { status, data } = await deleteJsonIPv4(
      endpoint,
      { Authorization: `Bearer ${pageAccessToken}` },
      REQUEST_TIMEOUT_MS
    );

    if (status < 200 || status >= 300) {
      const detail = data?.error?.message || `HTTP ${status}`;
      if (/instagram_manage_contents/i.test(detail)) {
        return {
          ok: false,
          error: 'Missing permission: enable "instagram_manage_contents" in Meta App settings and regenerate META_PAGE_ACCESS_TOKEN.',
        };
      }
      return {
        ok: false,
        error: `Instagram delete failed: ${safeErrorMessage(redact(detail))}`,
      };
    }

    if (data?.success === true) {
      return { ok: true };
    }

    return {
      ok: false,
      error: 'Instagram delete did not return { success: true }.',
    };
  } catch (err) {
    return {
      ok: false,
      error: `Instagram delete error: ${safeErrorMessage(redact(err))}`,
    };
  }
}
