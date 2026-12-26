import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { publishToLinkedIn } from '../src/publishers/linkedin.js';
import { validateImageBuffer, DEFAULT_MAX_IMAGE_BYTES } from '../src/security.js';
import { redact, safeErrorMessage } from '../src/logger.js';

const imageArg = process.argv[2] || '8385-galaxy-3279274.jpg';
const caption = process.argv[3] || 'Test post from CSESS Auto-Poster (LinkedIn)';
const imagePath = path.resolve(process.cwd(), imageArg);

async function main() {
  const imageBuffer = await fs.readFile(imagePath);
  const meta = await validateImageBuffer(imageBuffer, DEFAULT_MAX_IMAGE_BYTES);

  const result = await publishToLinkedIn({
    imageBuffer,
    mimeType: meta.mime,
    caption,
  });
  console.log('LinkedIn test result:', JSON.stringify(redact(result), null, 2));
  if (!result.ok) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`LinkedIn test failed: ${safeErrorMessage(redact(err))}`);
  process.exit(1);
});
