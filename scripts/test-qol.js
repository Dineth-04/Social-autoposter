/**
 * Safe local verification suite for the 5 QoL & reliability upgrades (zero live API calls).
 * Run with: node scripts/test-qol.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { publishToFacebook } from '../src/publishers/facebook.js';
import { publishToInstagram } from '../src/publishers/instagram.js';
import { publishToLinkedIn } from '../src/publishers/linkedin.js';
import { isSafeHttpsUrl, extractPostCommand } from '../src/security.js';
import { createPostStore } from '../src/store.js';
import { createPipeline, formatPostResultsMessage } from '../src/pipeline.js';
import { createApp, escapeCsvCell } from '../src/server.js';
import { createWhatsAppClient } from '../src/whatsapp.js';

const results = [];
const origFetch = globalThis.fetch;

async function runTest(name, fn) {
  try {
    await fn();
    results.push({ name, status: 'PASS', detail: '' });
  } catch (err) {
    results.push({ name, status: 'FAIL', detail: err instanceof Error ? err.message : String(err) });
  } finally {
    globalThis.fetch = origFetch;
  }
}

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'csess-qol-'));
const sampleJpg = await fs.readFile(path.resolve(process.cwd(), '8385-galaxy-3279274.jpg'));

try {
  // 1. Live link fetch failures do not mark a published post as failed
  await runTest('Permalink timeout/failure never fails published FB/IG post', async () => {
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (opts.method === 'POST' && u.includes('/photos')) {
        return new Response(JSON.stringify({ id: 'PH1', post_id: 'PAGE_POST_1' }), { status: 200 });
      }
      if (u.includes('fields=permalink_url')) {
        throw new Error('permalink timed out');
      }
      if (opts.method === 'POST' && u.includes('/media_publish')) {
        return new Response(JSON.stringify({ id: 'IG_MEDIA_1' }), { status: 200 });
      }
      if (opts.method === 'POST' && u.includes('/media')) {
        return new Response(JSON.stringify({ id: 'CONT_1' }), { status: 200 });
      }
      if (u.includes('status_code')) {
        return new Response(JSON.stringify({ status_code: 'FINISHED' }), { status: 200 });
      }
      if (u.includes('fields=permalink')) {
        return new Response('server error', { status: 500 });
      }
      return new Response('{}', { status: 200 });
    };

    const fb = await publishToFacebook({
      imageUrl: 'https://example.com/flyer.jpg',
      caption: 'hi',
      metaConfig: { fbPageId: '1', pageAccessToken: 'tok', apiVersion: 'v27.0' },
    });
    assert.equal(fb.ok, true);
    assert.equal(fb.url, null);

    const ig = await publishToInstagram({
      imageUrl: 'https://example.com/flyer.jpg',
      caption: 'hi',
      metaConfig: { igUserId: '2', pageAccessToken: 'tok', apiVersion: 'v27.0' },
    });
    assert.equal(ig.ok, true);
    assert.equal(ig.url, null);

    // LinkedIn builds URL only for valid share/ugcPost URNs
    let liStep = 0;
    globalThis.fetch = async () => {
      liStep += 1;
      if (liStep === 1) return new Response(JSON.stringify({ value: { uploadUrl: 'https://u.example', image: 'urn:li:image:1' } }), { status: 200 });
      if (liStep === 2) return new Response(null, { status: 201 });
      return new Response(null, { status: 201, headers: { 'X-RestLi-Id': 'urn:li:ugcPost:777888' } });
    };
    const li = await publishToLinkedIn({
      imageBuffer: sampleJpg,
      mimeType: 'image/jpeg',
      caption: 'hi',
      linkedinConfig: { accessToken: 'tok', personUrn: 'urn:li:person:1', apiVersion: '202611' },
    });
    assert.equal(li.ok, true);
    assert.equal(li.url, 'https://www.linkedin.com/feed/update/urn:li:ugcPost:777888/');

    const msg = formatPostResultsMessage({
      facebook: { status: 'ok', url: 'https://facebook.com/post/1' },
      instagram: { status: 'ok', url: 'javascript:alert(1)' },
      linkedin: { status: 'ok', url: li.url },
      whatsapp: { status: 'ok', url: null },
    }, 'P-01');
    assert.ok(msg.includes('✅ Facebook: https://facebook.com/post/1'));
    assert.ok(!msg.includes('javascript:'));
  });

  // 2. Dashboard link validator rejects non-https URLs (javascript:, data:, http:)
  await runTest('Link validator rejects non-https URLs (javascript:, http:, data:)', async () => {
    assert.equal(isSafeHttpsUrl('https://instagram.com/p/abc123/'), true);
    assert.equal(isSafeHttpsUrl('javascript:alert(1)'), false);
    assert.equal(isSafeHttpsUrl('http://example.com/a'), false);
    assert.equal(isSafeHttpsUrl('data:text/html,<script>alert(1)</script>'), false);

    const appJs = await fs.readFile(path.resolve(process.cwd(), 'public', 'app.js'), 'utf8');
    assert.ok(appJs.includes("parsed.protocol === 'https:'"));
    assert.ok(appJs.includes('noopener noreferrer'));
    assert.ok(!/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(appJs));
  });

  // 3. Duplicate-flyer SHA-256 detection + "#post force" bypass
  await runTest('Duplicate image triggers warning; "#post force" bypasses it', async () => {
    const store = createPostStore(path.join(tmpDir, 'dup-posts.json'));
    await store.init();
    const pendingDir = path.join(tmpDir, 'dup-pending');
    const replies = [];
    const reactions = [];
    let waCount = 0;

    const mockWa = {
      async reactStatus(k, e) { reactions.push({ id: k?.id, emoji: e }); return true; },
      async replyStatus(_t, text) { replies.push(text); return 'R' + replies.length; },
      async replyWithKey(_t, text) { replies.push(text); return { id: 'K' + replies.length, key: { id: 'K' + replies.length, remoteJid: '1@g.us' } }; },
      async publishToChannel() { waCount += 1; return { id: 'W' + waCount, remoteId: 'W' + waCount, extra: {} }; },
      getState: () => 'connected',
    };

    const pipeline = createPipeline({
      config: {
        maxImageBytes: 8 * 1024 * 1024,
        workflow: { requireConfirmation: false, confirmTimeoutMin: 5, duplicateWindowHours: 24 },
        meta: {},
        linkedin: {},
        paths: { pendingDir },
      },
      store,
      scheduler: { addJob: async () => ({ id: 'j1' }) },
      whatsapp: mockWa,
    });

    // First post publishes immediately
    const first = await pipeline.handleApprovedPost({
      rawMessage: { key: { id: 'DUP1', remoteJid: '1@g.us', fromMe: false } },
      imageBuffer: sampleJpg,
      mimeType: 'image/jpeg',
      command: 'post',
      targetPlatforms: ['whatsapp'],
      caption: 'Original flyer',
    });
    assert.equal(first.status, 'completed');
    assert.equal(waCount, 1);

    // Re-send identical image buffer inside DUPLICATE_WINDOW_HOURS -> pauses awaiting_confirmation
    const dup = await pipeline.handleApprovedPost({
      rawMessage: { key: { id: 'DUP2', remoteJid: '1@g.us', fromMe: false } },
      imageBuffer: sampleJpg,
      mimeType: 'image/jpeg',
      command: 'post',
      targetPlatforms: ['whatsapp'],
      caption: 'Accidental repost',
    });
    assert.equal(dup.status, 'awaiting_confirmation');
    assert.equal(waCount, 1);
    assert.ok(reactions.some((r) => r.id === 'DUP2' && r.emoji === '👀'));
    assert.ok(replies.at(-1).includes(`already posted as ${first.code}`));

    // "#post force" bypasses duplicate check and publishes immediately
    const forcedCmd = extractPostCommand('#post force Intentional repost');
    assert.equal(forcedCmd.force, true);
    const forced = await pipeline.handleApprovedPost({
      rawMessage: { key: { id: 'DUP3', remoteJid: '1@g.us', fromMe: false } },
      imageBuffer: sampleJpg,
      mimeType: 'image/jpeg',
      command: forcedCmd.command,
      force: forcedCmd.force,
      targetPlatforms: ['whatsapp'],
      caption: forcedCmd.caption,
    });
    assert.equal(forced.status, 'completed');
    assert.equal(waCount, 2);

    // Cancelling dup removes its temp file
    await pipeline.cancelPost(dup.id);
    assert.equal((await fs.readdir(pendingDir)).length, 0);
  });

  // 4. "#status" excludes secrets, phone numbers, and paths
  await runTest('#status output excludes fake secrets, phone numbers, and paths', async () => {
    const store = createPostStore(path.join(tmpDir, 'status-posts.json'));
    await store.init();
    const replies = [];
    const fakeToken = 'SECRET_TOKEN_SHOULD_NOT_APPEAR';
    const pipeline = createPipeline({
      config: {
        maxImageBytes: 8 * 1024 * 1024,
        workflow: { requireConfirmation: false, confirmTimeoutMin: 5, duplicateWindowHours: 24 },
        meta: { pageAccessToken: fakeToken },
        linkedin: {},
        paths: { pendingDir: path.join(tmpDir, 'status-pending') },
      },
      store,
      scheduler: {},
      whatsapp: {
        getState: () => 'connected',
        replyStatus: async (_t, text) => { replies.push(text); return 'S1'; },
      },
      tokenHealth: {
        getHealth: () => ({
          meta: { configured: true, status: 'healthy', neverExpires: true, daysRemaining: null },
          linkedin: { configured: true, status: 'healthy', daysRemaining: 48 },
        }),
      },
    });

    await pipeline.handleTextCommand({
      command: '#status',
      args: '',
      rawMessage: { key: { id: 'ST1', remoteJid: '1@g.us' } },
    });
    const out = replies.at(-1);
    assert.ok(out.includes('Uptime:'));
    assert.ok(out.includes('WhatsApp: Connected'));
    assert.ok(out.includes('Meta: OK'));
    assert.ok(out.includes('LinkedIn: 48d left'));
    assert.ok(!out.includes(fakeToken));
    assert.ok(!out.includes('/home/'));
    assert.ok(!/\+?\d{9,15}/.test(out));
  });

  // 5. CSV export escapes quotes and neutralizes formula injection
  await runTest('CSV export neutralizes formula cells and escapes quotes', async () => {
    assert.equal(escapeCsvCell('=SUM(A1)'), `"'=SUM(A1)"`.slice(1, -1));
    assert.equal(escapeCsvCell('+cmd'), "'+cmd");
    assert.equal(escapeCsvCell('@test'), "'@test");
    assert.equal(escapeCsvCell('-1+2'), "'-1+2");
    assert.equal(escapeCsvCell('hello "world", ok'), '"hello ""world"", ok"');

    const store = createPostStore(path.join(tmpDir, 'csv-posts.json'));
    await store.init();
    await store.create({
      caption: '=SUM(A1) "quoted"',
      status: 'completed',
      platforms: { facebook: { status: 'ok', url: 'https://facebook.com/p/1' } },
    });

    const app = createApp({
      store,
      scheduler: { listJobs: async () => [] },
      whatsapp: { getState: () => 'connected' },
      pipeline: { retryPost: async () => ({}) },
      dashboardConfig: { user: 'u', password: 'p' },
      timezone: 'Asia/Colombo',
    });
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const auth = 'Basic ' + Buffer.from('u:p').toString('base64');
    try {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/posts/export.csv`, {
        headers: { Authorization: auth },
      });
      assert.equal(res.status, 200);
      assert.ok(res.headers.get('content-type').includes('text/csv'));
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = await res.text();
      assert.ok(body.includes('"\'=SUM(A1) ""quoted"""'), `Unexpected CSV body: ${body}`);
    } finally {
      srv.close();
    }
  });

  // 6. Plain text "#post" without image returns fix hint; ordinary chat stays ignored
  await runTest('Plain "#post" returns hint while ordinary chat stays ignored', async () => {
    const wa = createWhatsAppClient({
      whatsappConfig: {
        targetGroupId: '1@g.us',
        targetChannelId: '1@newsletter',
        allowedSenders: [],
        postCooldownMs: 10_000,
        authDir: path.join(tmpDir, 'auth'),
      },
      seenMessagesFile: path.join(tmpDir, 'seen.json'),
    });
    // Exercise hint text directly by reading src/whatsapp.js contract + command parsing
    const waSource = await fs.readFile(path.resolve(process.cwd(), 'src', 'whatsapp.js'), 'utf8');
    assert.ok(waSource.includes('Reply ${cmdWord} (or ${cmdWord} @5pm) to a flyer image already in the group.'));
    assert.ok(waSource.includes('Send the flyer with its normal caption first, then reply to it with ${cmdWord}'));
    assert.ok(waSource.includes('Only JPG, PNG, or WebP flyer images are supported right now.'));
    assert.ok(typeof wa.publishToChannel === 'function');

    // Ordinary chat must never match extractPostCommand
    assert.equal(extractPostCommand('hey guys meeting at 5?').isCommand, false);
    assert.equal(extractPostCommand('good morning everyone').isCommand, false);
  });
} finally {
  globalThis.fetch = origFetch;
  await fs.rm(tmpDir, { recursive: true, force: true });
}

let failed = 0;
console.log('\n=== QoL & Reliability Verification Report ===');
for (const r of results) {
  if (r.status === 'FAIL') failed += 1;
  console.log(`[${r.status}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
}
console.log(`\nSummary: ${results.length - failed}/${results.length} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
