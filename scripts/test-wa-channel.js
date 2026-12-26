import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createWhatsAppClient } from '../src/whatsapp.js';
import { validateImageBuffer, DEFAULT_MAX_IMAGE_BYTES } from '../src/security.js';
import { redact, safeErrorMessage } from '../src/logger.js';

const channelId = (process.env.TARGET_CHANNEL_ID || '').trim();
if (!channelId.endsWith('@newsletter')) {
  console.error('TARGET_CHANNEL_ID must be set in .env and end with "@newsletter".');
  process.exit(1);
}

const maxImageMb = Number.parseInt(process.env.MAX_IMAGE_MB || '8', 10);
const maxImageBytes = Number.isFinite(maxImageMb) && maxImageMb > 0
  ? maxImageMb * 1024 * 1024
  : DEFAULT_MAX_IMAGE_BYTES;

const imageArg = process.argv[2] || '8385-galaxy-3279274.jpg';
const imagePath = path.resolve(process.cwd(), imageArg);
const caption = process.argv[3] || 'Test flyer from CSESS Auto-Poster';

const client = createWhatsAppClient({
  whatsappConfig: {
    targetGroupId: (process.env.TARGET_GROUP_ID || '').trim(),
    targetChannelId: channelId,
    allowedSenders: [],
    postCooldownMs: 0,
    authDir: path.resolve(process.cwd(), 'auth_info_baileys'),
  },
  maxImageBytes,
});

async function shutdown(code = 0) {
  await client.disconnect().catch(() => {});
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

async function waitForConnected(timeoutMs = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (client.getState() === 'connected') return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Timed out waiting for WhatsApp connection.');
}

async function main() {
  const imageBuffer = await fs.readFile(imagePath);
  const meta = await validateImageBuffer(imageBuffer, maxImageBytes);

  await client.connect();
  await waitForConnected();

  const result = await client.publishToChannel(imageBuffer, meta.mime, caption);
  console.log('Channel test result:', JSON.stringify(redact(result), null, 2));
  // Allow brief time for server ACK frame to flush before closing the socket
  await new Promise((resolve) => setTimeout(resolve, 2500));
  await shutdown(0);
}

main().catch(async (err) => {
  console.error(`Channel test failed: ${safeErrorMessage(err)}`);
  await shutdown(1);
});
