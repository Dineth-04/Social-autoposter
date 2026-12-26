import { redact, safeErrorMessage } from '../logger.js';

const REQUEST_TIMEOUT_MS = 25_000;
const IG_MAX_CAPTION_LENGTH = 2_200;
const POLL_INTERVAL_MS = 2_000;
const POLL_MAX_DURATION_MS = 40_000;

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

    return { ok: true, id: publishData.id };
  } catch (err) {
    return {
      ok: false,
      error: `Instagram publish error: ${safeErrorMessage(redact(err))}`,
    };
  }
}
