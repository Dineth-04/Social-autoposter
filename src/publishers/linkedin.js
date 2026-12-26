import { redact, safeErrorMessage } from '../logger.js';

const REQUEST_TIMEOUT_MS = 25_000;
const LINKEDIN_MAX_CAPTION_LENGTH = 3_000;
const RETRY_BACKOFF_MS = 2_000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncateCaption(text, maxLen) {
  if (typeof text !== 'string') return '';
  const codePoints = Array.from(text);
  if (codePoints.length <= maxLen) return text;
  return `${codePoints.slice(0, Math.max(0, maxLen - 3)).join('').trimEnd()}...`;
}

function isTransientNetworkError(err) {
  if (!err) return false;
  const name = err.name || '';
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    name === 'TypeError' ||
    err.code === 'ECONNRESET' ||
    err.code === 'ETIMEDOUT' ||
    err.code === 'EAI_AGAIN'
  );
}

/**
 * Executes fetch with a 25s timeout and at most 1 retry (2s backoff) ONLY for
 * transient 5xx responses or network/timeout errors. Never retries 4xx errors.
 */
async function fetchWithTransientRetry(url, options) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (res.status >= 500 && res.status <= 599 && attempt === 0) {
        await delay(RETRY_BACKOFF_MS);
        continue;
      }

      return res;
    } catch (err) {
      if (attempt === 0 && isTransientNetworkError(err)) {
        await delay(RETRY_BACKOFF_MS);
        continue;
      }
      throw err;
    }
  }
  throw new Error('LinkedIn request failed after retry.');
}

function linkedinHeaders(accessToken, apiVersion, contentType = 'application/json') {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'X-Restli-Protocol-Version': '2.0.0',
    'LinkedIn-Version': apiVersion,
  };
  if (contentType) {
    headers['Content-Type'] = contentType;
  }
  return headers;
}

/**
 * Publishes an image post to a LinkedIn profile using the versioned REST Images
 * and REST Posts APIs.
 *
 * Returns { ok: true, id } or redacted { ok: false, error }.
 */
export async function publishToLinkedIn({
  imageBuffer,
  mimeType = 'image/jpeg',
  caption = '',
  linkedinConfig,
}) {
  try {
    const accessToken = linkedinConfig?.accessToken || process.env.LINKEDIN_ACCESS_TOKEN;
    const personUrn = linkedinConfig?.personUrn || process.env.LINKEDIN_PERSON_URN;
    const apiVersion = linkedinConfig?.apiVersion || process.env.LINKEDIN_API_VERSION || '202611';

    if (!accessToken || !personUrn) {
      return { ok: false, error: 'Missing LINKEDIN_ACCESS_TOKEN or LINKEDIN_PERSON_URN.' };
    }
    if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
      return { ok: false, error: 'LinkedIn publish requires a valid non-empty image buffer.' };
    }

    const allowedMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);
    const normalizedMime = String(mimeType || 'image/jpeg').toLowerCase();
    const uploadContentType = allowedMimes.has(normalizedMime) ? normalizedMime : 'image/jpeg';

    // Step 1: Initialize image upload
    const initRes = await fetchWithTransientRetry(
      'https://api.linkedin.com/rest/images?action=initializeUpload',
      {
        method: 'POST',
        headers: linkedinHeaders(accessToken, apiVersion),
        body: JSON.stringify({
          initializeUploadRequest: {
            owner: personUrn,
          },
        }),
      }
    );

    const initData = await initRes.json().catch(() => null);
    const uploadUrl = initData?.value?.uploadUrl;
    const imageUrn = initData?.value?.image;

    if (!initRes.ok || typeof uploadUrl !== 'string' || typeof imageUrn !== 'string') {
      const detail = initData?.message || `HTTP ${initRes.status}`;
      return {
        ok: false,
        error: `LinkedIn upload init failed: ${safeErrorMessage(redact(detail))}`,
      };
    }

    // Step 2: PUT raw image bytes with matching Content-Type
    const uploadRes = await fetchWithTransientRetry(uploadUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': uploadContentType,
      },
      body: imageBuffer,
    });

    if (!uploadRes.ok) {
      return {
        ok: false,
        error: `LinkedIn image upload failed: HTTP ${uploadRes.status}`,
      };
    }

    // Step 3: Create the post referencing the uploaded image URN
    const postPayload = {
      author: personUrn,
      commentary: truncateCaption(caption, LINKEDIN_MAX_CAPTION_LENGTH),
      visibility: 'PUBLIC',
      distribution: {
        feedDistribution: 'MAIN_FEED',
        targetEntities: [],
        thirdPartyDistributionChannels: [],
      },
      content: {
        media: {
          id: imageUrn,
        },
      },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    };

    const postRes = await fetchWithTransientRetry('https://api.linkedin.com/rest/posts', {
      method: 'POST',
      headers: linkedinHeaders(accessToken, apiVersion),
      body: JSON.stringify(postPayload),
    });

    if (!postRes.ok) {
      const errData = await postRes.json().catch(() => null);
      const detail = errData?.message || `HTTP ${postRes.status}`;
      return {
        ok: false,
        error: `LinkedIn post failed: ${safeErrorMessage(redact(detail))}`,
      };
    }

    const postId = postRes.headers.get('x-restli-id') || imageUrn;
    return { ok: true, id: postId };
  } catch (err) {
    return {
      ok: false,
      error: `LinkedIn publish error: ${safeErrorMessage(redact(err))}`,
    };
  }
}
