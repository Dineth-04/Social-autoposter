import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { uploadTempFlyer, deleteTempFlyer } from '../src/cloudinary.js';
import { publishToInstagram } from '../src/publishers/instagram.js';
import { validateImageBuffer, DEFAULT_MAX_IMAGE_BYTES } from '../src/security.js';
import { redact, safeErrorMessage } from '../src/logger.js';

const imageArg = process.argv[2] || '8385-galaxy-3279274.jpg';
const caption = process.argv[3] || 'Test post from CSESS Auto-Poster (Instagram)';
const imagePath = path.resolve(process.cwd(), imageArg);

async function main() {
  const imageBuffer = await fs.readFile(imagePath);
  const meta = await validateImageBuffer(imageBuffer, DEFAULT_MAX_IMAGE_BYTES);

  let uploaded = null;
  try {
    uploaded = await uploadTempFlyer(imageBuffer, meta.mime);
    const result = await publishToInstagram({
      imageUrl: uploaded.instagramUrl || uploaded.secureUrl,
      caption,
    });
    console.log('Instagram test result:', JSON.stringify(redact(result), null, 2));
    if (!result.ok) process.exitCode = 1;
  } finally {
    if (uploaded?.publicId) {
      await deleteTempFlyer(uploaded.publicId);
    }
  }
}

main().catch((err) => {
  console.error(`Instagram test failed: ${safeErrorMessage(redact(err))}`);
  process.exit(1);
});
