import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { uploadTempFlyer, deleteTempFlyer } from '../src/cloudinary.js';
import { validateImageBuffer, DEFAULT_MAX_IMAGE_BYTES } from '../src/security.js';
import { redact, safeErrorMessage } from '../src/logger.js';

const imageArg = process.argv[2] || '8385-galaxy-3279274.jpg';
const imagePath = path.resolve(process.cwd(), imageArg);

async function main() {
  const imageBuffer = await fs.readFile(imagePath);
  const meta = await validateImageBuffer(imageBuffer, DEFAULT_MAX_IMAGE_BYTES);

  console.log('Uploading temp flyer to Cloudinary...');
  const uploaded = await uploadTempFlyer(imageBuffer, meta.mime);
  console.log('Upload succeeded:', JSON.stringify(redact(uploaded), null, 2));

  console.log('Deleting temp flyer from Cloudinary...');
  const deleted = await deleteTempFlyer(uploaded.publicId);
  console.log('Delete confirmed:', deleted);

  if (!deleted) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Cloudinary test failed: ${safeErrorMessage(redact(err))}`);
  process.exit(1);
});
