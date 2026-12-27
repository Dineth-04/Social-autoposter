import crypto from 'node:crypto';
import { v2 as cloudinary } from 'cloudinary';
import { logger, redact, safeErrorMessage } from './logger.js';

const TEMP_FOLDER = 'csess-temp-flyers';
const UPLOAD_TIMEOUT_MS = 60_000;
const DELETE_TIMEOUT_MS = 25_000;

let configured = false;

/**
 * Configures the Cloudinary SDK from an explicit config object or environment variables.
 */
export function configureCloudinary(cloudinaryConfig) {
  const cloudName = cloudinaryConfig?.cloudName || process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = cloudinaryConfig?.apiKey || process.env.CLOUDINARY_API_KEY;
  const apiSecret = cloudinaryConfig?.apiSecret || process.env.CLOUDINARY_API_SECRET;

  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error(
      'Missing Cloudinary configuration (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET).'
    );
  }

  cloudinary.config({
    cloud_name: String(cloudName).trim(),
    api_key: String(apiKey).trim(),
    api_secret: String(apiSecret).trim(),
    secure: true,
    timeout: UPLOAD_TIMEOUT_MS,
  });
  configured = true;
}

function ensureConfigured() {
  if (!configured) {
    configureCloudinary();
  }
}

/**
 * Builds the Instagram-compatible HTTPS delivery URL from an uploaded publicId.
 * - If the flyer already fits [4:5, 1.91:1], delivers it UNMODIFIED (no borders, full res).
 * - If taller than 4:5 (e.g. 9:16 or 3:4) or wider than 1.91:1, pads using
 *   Cloudinary's seamless edge-matching background ("auto") instead of harsh gray bars.
 * - Keeps crisp sRGB JPEG at quality 100 (capped at 2048px wide for FB/IG).
 */
export function buildInstagramUrl(publicId, { width, height } = {}) {
  ensureConfigured();
  const hasDims = Number(width) > 0 && Number(height) > 0;
  const ar = hasDims ? Number(width) / Number(height) : null;

  const transformation = [];
  if (ar !== null && ar < 0.8) {
    // Softly blurred self-background eliminates harsh white/gray bars while keeping 100% of flyer text
    transformation.push({ aspect_ratio: '4:5', crop: 'pad', background: 'blurred:1000:100' });
  } else if (ar !== null && ar > 1.91) {
    transformation.push({ aspect_ratio: '191:100', crop: 'pad', background: 'blurred:1000:100' });
  } else if (ar === null) {
    transformation.push(
      { if: 'ar_lt_0.8' },
      { aspect_ratio: '4:5', crop: 'pad', background: 'blurred:1000:100' },
      { if: 'end' },
      { if: 'ar_gt_1.91' },
      { aspect_ratio: '191:100', crop: 'pad', background: 'blurred:1000:100' },
      { if: 'end' }
    );
  }

  // Send a crisp, un-recompressed sRGB JPEG (1440px max for IG; IG scales to 1080px internally)
  transformation.push({ width: 1440, crop: 'limit' });
  transformation.push({ quality: 100, fetch_format: 'jpg', color_space: 'srgb' });

  return cloudinary.url(publicId, {
    secure: true,
    resource_type: 'image',
    format: 'jpg',
    transformation,
  });
}

/**
 * Uploads an approved image buffer strictly in memory (never writes temp files to disk)
 * to Cloudinary folder "csess-temp-flyers" with a random UUID public_id.
 *
 * Keeps the ORIGINAL full-resolution upload untouched so:
 * - Facebook receives `secureUrl` (zero borders, full original quality!).
 * - Instagram receives `instagramUrl` (unpadded when within 4:5–1.91:1, or seamlessly
 *   edge-matched auto-pad ONLY when required by Instagram's aspect-ratio cap).
 *
 * Returns { secureUrl, instagramUrl, publicId, width, height }.
 */
export async function uploadTempFlyer(imageBuffer, mimeType = 'image/jpeg') {
  ensureConfigured();

  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new Error('Cannot upload empty or invalid image buffer to Cloudinary.');
  }

  const allowedMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);
  if (mimeType && !allowedMimes.has(String(mimeType).toLowerCase())) {
    throw new Error(`Unsupported image MIME type for Cloudinary upload: ${mimeType}`);
  }

  const randomId = crypto.randomUUID();

  return new Promise((resolve, reject) => {
    const options = {
      folder: TEMP_FOLDER,
      public_id: randomId,
      resource_type: 'image',
      overwrite: true,
      unique_filename: false,
      timeout: UPLOAD_TIMEOUT_MS,
      // Keep 100% original format & bytes (lossless PNG stays PNG for Facebook;
      // buildInstagramUrl() converts to q_100 sRGB JPEG only for Instagram).
    };

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Cloudinary upload timed out after 60s.'));
    }, UPLOAD_TIMEOUT_MS);

    const stream = cloudinary.uploader.upload_stream(options, (err, result) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;

      if (err) {
        reject(new Error(`Cloudinary upload failed: ${safeErrorMessage(redact(err))}`));
        return;
      }

      if (
        !result ||
        typeof result !== 'object' ||
        typeof result.secure_url !== 'string' ||
        !result.secure_url.startsWith('https://') ||
        typeof result.public_id !== 'string' ||
        !result.public_id
      ) {
        reject(new Error('Cloudinary upload returned an invalid or non-HTTPS response shape.'));
        return;
      }

      const instagramUrl = buildInstagramUrl(result.public_id, {
        width: result.width,
        height: result.height,
      });

      resolve({
        secureUrl: result.secure_url,
        instagramUrl,
        publicId: result.public_id,
        width: result.width,
        height: result.height,
      });
    });

    stream.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Error(`Cloudinary upload stream error: ${safeErrorMessage(redact(err))}`));
    });

    stream.end(imageBuffer);
  });
}

/**
 * Deletes a temporary flyer from Cloudinary with CDN invalidation.
 * Catches errors safely so cleanup failures never crash the application.
 */
export async function deleteTempFlyer(publicId) {
  if (!publicId || typeof publicId !== 'string') return false;

  try {
    ensureConfigured();
    const result = await cloudinary.uploader.destroy(publicId, {
      resource_type: 'image',
      invalidate: true,
      timeout: DELETE_TIMEOUT_MS,
    });

    const ok = result?.result === 'ok' || result?.result === 'not found';
    logger.info('Cloudinary temp flyer cleanup finished', {
      publicId,
      result: result?.result || 'unknown',
    });
    return ok;
  } catch (err) {
    logger.warn('Cloudinary temp flyer cleanup failed', {
      publicId,
      error: safeErrorMessage(redact(err)),
    });
    return false;
  }
}

// Backwards-compatible aliases
export const uploadApprovedFlyer = uploadTempFlyer;
export const deleteFlyer = deleteTempFlyer;
