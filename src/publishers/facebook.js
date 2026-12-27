import { redact, safeErrorMessage } from '../logger.js';

const REQUEST_TIMEOUT_MS = 25_000;
const PUBLISH_TIMEOUT_MS = 60_000;
const PERMALINK_TIMEOUT_MS = 10_000;
const FB_MAX_CAPTION_LENGTH = 63_206;

/** Soft-fail lookup for the published post permalink; never flips a succeeded post to failed. */
async function fetchFacebookPermalink(postId, apiVersion, pageAccessToken) {
  try {
    const url =
      `https://graph.facebook.com/${encodeURIComponent(apiVersion)}` +
      `/${encodeURIComponent(postId)}?fields=permalink_url`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${pageAccessToken}` },
      signal: AbortSignal.timeout(PERMALINK_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const link = typeof data?.permalink_url === 'string' ? data.permalink_url.trim() : '';
    return link.startsWith('https://') ? link : null;
  } catch {
    return null;
  }
}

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
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    });

    const data = await response.json().catch(() => null);

    if (!response.ok) {
      const detail = data?.error?.message || `HTTP ${response.status}`;
      return {
        ok: false,
        error: `Facebook publish failed: ${safeErrorMessage(redact(detail))}`,
      };
    }

    const photoId = typeof data?.id === 'string' && data.id ? data.id : null;
    const postId = typeof data?.post_id === 'string' && data.post_id ? data.post_id : null;
    const remoteId = postId || photoId;

    if (!remoteId) {
      return {
        ok: false,
        error: 'Facebook API returned an unexpected response shape (missing post id).',
      };
    }

    const permalink = await fetchFacebookPermalink(remoteId, apiVersion, pageAccessToken);
    const extra = {
      ...(photoId ? { photoId } : {}),
      ...(permalink ? { url: permalink } : {}),
    };

    return {
      ok: true,
      id: remoteId,
      remoteId,
      url: permalink,
      extra,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Facebook publish error: ${safeErrorMessage(redact(err))}`,
    };
  }
}

/**
 * Deletes a Facebook Page post by its page_post_id (or photo ID fallback).
 * Treats { success: true } as ok.
 */
export async function deleteFacebookPost(pagePostId, metaConfig) {
  try {
    const pageAccessToken = metaConfig?.pageAccessToken || process.env.META_PAGE_ACCESS_TOKEN;
    const apiVersion = metaConfig?.apiVersion || process.env.META_API_VERSION || 'v27.0';

    if (!pageAccessToken) {
      return { ok: false, error: 'Missing META_PAGE_ACCESS_TOKEN.' };
    }
    if (!pagePostId || typeof pagePostId !== 'string') {
      return { ok: false, error: 'Missing Facebook post ID (remoteId).' };
    }

    const endpoint =
      `https://graph.facebook.com/${encodeURIComponent(apiVersion)}` +
      `/${encodeURIComponent(pagePostId.trim())}`;

    const response = await fetch(endpoint, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = data?.error?.message || `HTTP ${response.status}`;
      return {
        ok: false,
        error: `Facebook delete failed: ${safeErrorMessage(redact(detail))}`,
      };
    }

    if (data?.success === true) {
      return { ok: true };
    }

    return {
      ok: false,
      error: 'Facebook delete did not return { success: true }.',
    };
  } catch (err) {
    return {
      ok: false,
      error: `Facebook delete error: ${safeErrorMessage(redact(err))}`,
    };
  }
}

/**
 * Edits the caption/message of an existing Facebook Page post.
 */
export async function editFacebookPostCaption(pagePostId, newCaption, metaConfig) {
  try {
    const pageAccessToken = metaConfig?.pageAccessToken || process.env.META_PAGE_ACCESS_TOKEN;
    const apiVersion = metaConfig?.apiVersion || process.env.META_API_VERSION || 'v27.0';

    if (!pageAccessToken) {
      return { ok: false, error: 'Missing META_PAGE_ACCESS_TOKEN.' };
    }
    if (!pagePostId || typeof pagePostId !== 'string') {
      return { ok: false, error: 'Missing Facebook post ID (remoteId).' };
    }

    const endpoint =
      `https://graph.facebook.com/${encodeURIComponent(apiVersion)}` +
      `/${encodeURIComponent(pagePostId.trim())}`;

    const body = new URLSearchParams({
      message: truncateCaption(String(newCaption || ''), FB_MAX_CAPTION_LENGTH),
    });

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pageAccessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    });

    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = data?.error?.message || `HTTP ${response.status}`;
      return {
        ok: false,
        error: `Facebook edit failed: ${safeErrorMessage(redact(detail))}`,
      };
    }

    if (data?.success === true) {
      return { ok: true };
    }

    return {
      ok: false,
      error: 'Facebook edit did not return { success: true } (note: photo posts may restrict edits).',
    };
  } catch (err) {
    return {
      ok: false,
      error: `Facebook edit error: ${safeErrorMessage(redact(err))}`,
    };
  }
}
