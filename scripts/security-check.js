/**
 * Safe local security verification suite (no external API calls, no real .env reads).
 * Run with: node scripts/security-check.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { redact, safeErrorMessage } from '../src/logger.js';
import {
  validateImageBuffer,
  extractPostCommand,
  createPersistentDeduplicationStore,
} from '../src/security.js';
import { parseScheduleDirective } from '../src/scheduler.js';
import { formatPostResultsMessage } from '../src/pipeline.js';
import { createApp } from '../src/server.js';

const results = [];

async function runCheck(name, fn) {
  try {
    await fn();
    results.push({ name, status: 'PASS', detail: '' });
  } catch (err) {
    results.push({ name, status: 'FAIL', detail: err instanceof Error ? err.message : String(err) });
  }
}

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'csess-sec-check-'));

try {
  // 1. Redaction test (simulated 401/500 errors with fake tokens)
  await runCheck('Redaction strips Bearer & access_token in logs', () => {
    const err401 = new Error('HTTP 401 Authorization: Bearer SECRET_ABC on /v27.0/me?access_token=SECRET_XYZ');
    const redactedObj = redact(err401);
    const redactedLine = JSON.stringify(redactedObj);
    assert.ok(!redactedLine.includes('SECRET_ABC'), 'Bearer token leaked in redact()');
    assert.ok(!redactedLine.includes('SECRET_XYZ'), 'access_token leaked in redact()');

    const safeMsg = safeErrorMessage(err401);
    assert.ok(!safeMsg.includes('SECRET_ABC'), 'Bearer token leaked in safeErrorMessage()');
    assert.ok(!safeMsg.includes('SECRET_XYZ'), 'access_token leaked in safeErrorMessage()');
  });

  await runCheck('Redaction strips Bearer & access_token in WhatsApp replies', () => {
    const err500 = safeErrorMessage(
      'HTTP 500 failed calling https://graph.facebook.com/v27.0/123?access_token=SECRET_XYZ with Bearer SECRET_ABC'
    );
    const reply = formatPostResultsMessage({
      facebook: { status: 'failed', reason: err500 },
      instagram: { status: 'ok', reason: null },
      linkedin: { status: 'ok', reason: null },
      whatsapp_channel: { status: 'ok', reason: null },
    });
    assert.ok(!reply.includes('SECRET_ABC'), 'Bearer token leaked in WhatsApp reply');
    assert.ok(!reply.includes('SECRET_XYZ'), 'access_token leaked in WhatsApp reply');
  });

  // 2. Spoofed .jpg containing plain text rejected by magic bytes
  await runCheck('Spoofed .jpg (plain text) rejected by magic-byte check', async () => {
    let rejected = false;
    try {
      await validateImageBuffer(Buffer.from('not really a jpeg file'), 8 * 1024 * 1024);
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true, 'Expected spoofed JPEG to be rejected');
  });

  // 3. Oversized image > MAX_IMAGE_MB rejected
  await runCheck('Image larger than MAX_IMAGE_MB (8 MB) rejected', async () => {
    const oversized = Buffer.alloc(8 * 1024 * 1024 + 1024);
    // Add JPEG magic bytes so size check (not magic check) is clearly exercised
    oversized[0] = 0xff;
    oversized[1] = 0xd8;
    oversized[2] = 0xff;
    let rejected = false;
    let msg = '';
    try {
      await validateImageBuffer(oversized, 8 * 1024 * 1024);
    } catch (err) {
      rejected = true;
      msg = err.message;
    }
    assert.equal(rejected, true, 'Expected oversized image to be rejected');
    assert.ok(msg.toLowerCase().includes('maximum allowed size'), 'Expected size error message');
  });

  // 4. Invalid schedules rejected safely
  await runCheck('Invalid schedules ("#post 99pm", "#post soon") rejected', () => {
    const fixedNow = Date.parse('2026-12-26T10:00:00.000Z'); // 15:30 IST
    const cmd1 = extractPostCommand('#post 99pm Event flyer');
    const r1 = parseScheduleDirective({
      scheduleToken: cmd1.scheduleToken,
      caption: cmd1.caption,
      nowMs: fixedNow,
    });
    assert.equal(r1.ok, false, 'Expected #post 99pm to be rejected');

    const cmd2 = extractPostCommand('#post soon Event flyer');
    const r2 = parseScheduleDirective({
      scheduleToken: cmd2.scheduleToken,
      caption: cmd2.caption,
      nowMs: fixedNow,
    });
    assert.equal(r2.ok, false, 'Expected #post soon to be rejected');
  });

  // 5. Valid schedules parse accurately in Asia/Colombo (UTC+05:30)
  await runCheck('Valid schedules ("#post 8pm", "#post 20:30") parse in Asia/Colombo', () => {
    const fixedNow = Date.parse('2026-12-26T10:00:00.000Z'); // 15:30 IST
    const cmd1 = extractPostCommand('#post 8pm Workshop');
    const r1 = parseScheduleDirective({
      scheduleToken: cmd1.scheduleToken,
      caption: cmd1.caption,
      nowMs: fixedNow,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.scheduledForIso, '2026-12-26T14:30:00.000Z'); // 20:00 IST

    const cmd2 = extractPostCommand('#post 20:30 Workshop');
    const r2 = parseScheduleDirective({
      scheduleToken: cmd2.scheduleToken,
      caption: cmd2.caption,
      nowMs: fixedNow,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.scheduledForIso, '2026-12-26T15:00:00.000Z'); // 20:30 IST
  });

  // 6. XSS payload caption + no unsafe DOM sinks in public/app.js
  await runCheck('XSS caption handled as plain text with zero innerHTML sinks', async () => {
    const xssPayload = '#post <script>alert(1)</script><img src=x onerror=alert(2)>';
    const parsed = extractPostCommand(xssPayload);
    assert.equal(parsed.isCommand, true);
    assert.equal(parsed.caption, '<script>alert(1)</script><img src=x onerror=alert(2)>');

    const appJs = await fs.readFile(path.resolve(process.cwd(), 'public', 'app.js'), 'utf8');
    assert.ok(!/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(appJs), 'Unsafe DOM sink found');
    assert.ok(appJs.includes('textContent'), 'Expected safe textContent rendering');
  });

  // 7. Duplicate message ID blocked by persisted deduplication
  await runCheck('Duplicate message ID blocked by deduplication store', async () => {
    const seenFile = path.join(tmpDir, 'seen-messages.json');
    const store1 = createPersistentDeduplicationStore({ filePath: seenFile, maxEntries: 50 });
    await store1.init();
    assert.equal(await store1.add('MSG-DUP-001'), true);
    assert.equal(await store1.add('MSG-DUP-001'), false);

    // Reload fresh instance to confirm persistence across reconnects
    const store2 = createPersistentDeduplicationStore({ filePath: seenFile, maxEntries: 50 });
    await store2.init();
    assert.equal(store2.has('MSG-DUP-001'), true);
    assert.equal(await store2.add('MSG-DUP-001'), false);
  });

  // 8. Unauthenticated requests to / and /api/posts return 401
  await runCheck('Unauthenticated / and /api/posts return 401', async () => {
    const app = createApp({
      store: { list: async () => [] },
      scheduler: { listJobs: async () => [] },
      whatsapp: { getState: () => 'disconnected' },
      pipeline: { retryPost: async () => ({}) },
      dashboardConfig: { user: 'testuser', password: 'testpassword123' },
      timezone: 'Asia/Colombo',
    });

    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      const rootRes = await fetch(`${base}/`);
      assert.equal(rootRes.status, 401, 'Expected 401 on /');

      const postsRes = await fetch(`${base}/api/posts`);
      assert.equal(postsRes.status, 401, 'Expected 401 on /api/posts');

      const healthRes = await fetch(`${base}/healthz`);
      assert.equal(healthRes.status, 200, 'Expected 200 on /healthz');
      assert.deepEqual(await healthRes.json(), { status: 'ok' });
    } finally {
      server.close();
    }
  });
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}

let failed = 0;
console.log('\n=== Security Check Report ===');
for (const r of results) {
  const icon = r.status === 'PASS' ? 'PASS' : 'FAIL';
  if (r.status === 'FAIL') failed += 1;
  console.log(`[${icon}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
}
console.log(`\nSummary: ${results.length - failed}/${results.length} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
