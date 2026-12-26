import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { uploadTempFlyer, deleteTempFlyer } from '../src/cloudinary.js';
import { publishToFacebook } from '../src/publishers/facebook.js';
import { validateImageBuffer, DEFAULT_MAX_IMAGE_BYTES } from '../src/security.js';
import { redact, safeErrorMessage } from '../src/logger.js';

const imageArg = process.argv[2] || '8385-galaxy-3279274.jpg';
const caption = process.argv[3] || 'Test post from CSESS Auto-Poster (Facebook)';
const imagePath = path.resolve(process.cwd(), imageArg);

async function main() {
  const imageBuffer = await fs.readFile(imagePath);
  const meta = await validateImageBuffer(imageBuffer, DEFAULT_MAX_IMAGE_BYTES);

  let uploaded = null;
  try {
    uploaded = await uploadTempFlyer(imageBuffer, meta.mime);
    const result = await publishToFacebook({
      imageUrl: uploaded.secureUrl,
      caption,
    });
    console.log('Facebook test result:', JSON.stringify(redact(result), null, 2));
    if (!result.ok) process.exitCode = 1;
  } finally {
    if (uploaded?.publicId) {
      await deleteTempFlyer(uploaded.publicId);
    }
  }
}

main().catch((err) => {
  console.error(`Facebook test failed: ${safeErrorMessage(redact(err))}`);
  process.exit(1);
});
