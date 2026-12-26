import { redact, safeErrorMessage } from '../logger.js';

const REQUEST_TIMEOUT_MS = 25_000;
const FB_MAX_CAPTION_LENGTH = 63_206;

function truncateCaption(text, maxLen) {
  if (typeof text !== 'string') return '';
  const codePoints = Array.from(text);
  if (codePoints.length <= maxLen) return text;
  return `${codePoints.slice(0, Math.max(0, maxLen - 3)).join('').trimEnd()}...`;
}

/**
 * Publishes a photo post to a Facebook Page via the Meta Graph API.
 * Uses the Page Access Token strictly in the Authorization Bearer header.
 *
 * Returns { ok: true, id } or redacted { ok: false, error }.
 */
export async function publishToFacebook({ imageUrl, caption = '', metaConfig }) {
  try {
    const fbPageId = metaConfig?.fbPageId || process.env.FB_PAGE_ID;
    const pageAccessToken = metaConfig?.pageAccessToken || process.env.META_PAGE_ACCESS_TOKEN;
    const apiVersion = metaConfig?.apiVersion || process.env.META_API_VERSION || 'v27.0';

    if (!fbPageId || !pageAccessToken) {
      return { ok: false, error: 'Missing FB_PAGE_ID or META_PAGE_ACCESS_TOKEN.' };
    }
    if (typeof imageUrl !== 'string' || !imageUrl.startsWith('https://')) {
      return { ok: false, error: 'Facebook publish requires a valid HTTPS imageUrl.' };
    }

    const endpoint =
      `https://graph.facebook.com/${encodeURIComponent(apiVersion)}` +
      `/${encodeURIComponent(fbPageId)}/photos`;

    const safeCaption = truncateCaption(caption, FB_MAX_CAPTION_LENGTH);
    const body = new URLSearchParams({
      url: imageUrl,
      caption: safeCaption,
      published: 'true',
    });

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const data = await response.json().catch(() => null);

    if (!response.ok) {
      const detail = data?.error?.message || `HTTP ${response.status}`;
      return {
        ok: false,
        error: `Facebook publish failed: ${safeErrorMessage(redact(detail))}`,
      };
    }

    const publishedId =
      typeof data?.post_id === 'string' && data.post_id
        ? data.post_id
        : typeof data?.id === 'string' && data.id
          ? data.id
          : null;

    if (!publishedId) {
      return {
        ok: false,
        error: 'Facebook API returned an unexpected response shape (missing post id).',
      };
    }

    return { ok: true, id: publishedId };
  } catch (err) {
    return {
      ok: false,
      error: `Facebook publish error: ${safeErrorMessage(redact(err))}`,
    };
  }
}
