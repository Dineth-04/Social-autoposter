import crypto from 'node:crypto';
import { v2 as cloudinary } from 'cloudinary';
import { logger, redact, safeErrorMessage } from './logger.js';

const TEMP_FOLDER = 'csess-temp-flyers';
const PAD_BACKGROUND = '#1e2024'; // Subtle neutral dark-gray background for padded aspect ratios
const UPLOAD_TIMEOUT_MS = 25_000;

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
 * Uploads an approved image buffer strictly in memory (never writes temp files to disk)
 * to Cloudinary folder "csess-temp-flyers" with a random UUID public_id.
 *
 * Transformation rules:
 * - Force HTTPS delivery & sRGB-compatible JPEG format
 * - Ensure aspect ratio is within Instagram's accepted range [4:5 (0.8), 1.91:1]
 *   using pad mode with a subtle neutral background so tall 9:16 or 3:4 flyers
 *   never fail Instagram's API or lose text.
 *
 * Returns { secureUrl, publicId }.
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
      format: 'jpg',
      overwrite: true,
      unique_filename: false,
      timeout: UPLOAD_TIMEOUT_MS,
      transformation: [
        // Tall flyers (e.g. 9:16, 3:4) -> pad cleanly to 4:5 (0.8)
        { if: 'ar_lt_0.8' },
        { aspect_ratio: '4:5', crop: 'pad', background: PAD_BACKGROUND },
        { if: 'end' },
        // Very wide banners -> pad cleanly to 1.91:1 (Cloudinary expects decimal "1.91" or integer ratio "191:100")
        { if: 'ar_gt_1.91' },
        { aspect_ratio: '191:100', crop: 'pad', background: PAD_BACKGROUND },
        { if: 'end' },
        // Bound max width & deliver as sRGB JPEG over HTTPS
        { width: 1440, crop: 'limit' },
        { quality: 'auto:good', fetch_format: 'jpg', color_space: 'srgb' },
      ],
    };

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Cloudinary upload timed out after 25s.'));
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

      resolve({
        secureUrl: result.secure_url,
        publicId: result.public_id,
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
      timeout: UPLOAD_TIMEOUT_MS,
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
