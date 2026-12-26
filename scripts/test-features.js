/**
 * Safe local regression test suite (zero real API calls, zero real secrets).
 * Run with: node scripts/test-features.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractPostCommand } from '../src/security.js';
import { createPostStore } from '../src/store.js';
import { createScheduler } from '../src/scheduler.js';
import { createPipeline } from '../src/pipeline.js';
import { deleteLinkedInPost } from '../src/publishers/linkedin.js';
import {
  checkMetaTokenHealth,
  checkLinkedInTokenHealth,
  formatTokenAlertMessage,
} from '../src/tokenHealth.js';
import { configureCloudinary } from '../src/cloudinary.js';

const results = [];
const origFetch = globalThis.fetch;

async function runTest(name, fn) {
  try {
    await fn();
    results.push({ name, status: 'PASS', detail: '' });
  } catch (err) {
    results.push({
      name,
      status: 'FAIL',
      detail: err instanceof Error ? err.message : String(err),
    });
  } finally {
    globalThis.fetch = origFetch;
  }
}

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'csess-features-'));
const sampleJpg = await fs.readFile(path.resolve(process.cwd(), '8385-galaxy-3279274.jpg'));

// Configure Cloudinary with dummy creds so module never attempts reading real .env
configureCloudinary({ cloudName: 'dummy', apiKey: '000000', apiSecret: 'DUMMY_SECRET_123' });

function makeMockHarness({ requireConfirmation = false, adminSenders = [] } = {}) {
  const calls = { fb: 0, ig: 0, li: 0, wa: 0, fbDel: 0, liDel: 0, replies: [], reactions: [] };
  const storePath = path.join(tmpDir, `posts-${Math.random().toString(36).slice(2)}.json`);
  const jobsPath = path.join(tmpDir, `jobs-${Math.random().toString(36).slice(2)}.json`);
  const pendingDir = path.join(tmpDir, `pending-${Math.random().toString(36).slice(2)}`);

  const mockWa = {
    async reactStatus(key, emoji) { calls.reactions.push({ id: key?.id, emoji }); return true; },
    async replyStatus(_t, text) { calls.replies.push(text); return `R-${calls.replies.length}`; },
    async replyWithKey(_t, text) {
      calls.replies.push(text);
      const id = `P-${calls.replies.length}`;
      return { id, key: { id, remoteJid: '1@g.us' } };
    },
    async publishToChannel() {
      calls.wa += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { id: 'WA-1', remoteId: 'WA-1', extra: { key: { id: 'WA-1', remoteJid: '1@newsletter' }, server_id: '101' } };
    },
    async deleteChannelPost() { return { ok: true }; },
    async editChannelPost() { return { ok: true }; },
  };

  return { calls, storePath, jobsPath, pendingDir, mockWa, requireConfirmation, adminSenders };
}

function installMockFetch(calls, { failPlatforms = [] } = {}) {
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    // Mock Cloudinary upload_stream/destroy fallback (never hits real internet)
    if (u.includes('api.cloudinary.com')) {
      return new Response(
        JSON.stringify({ public_id: 'csess-temp-flyers/mock-id', secure_url: 'https://res.cloudinary.com/demo/image/upload/mock.jpg', result: 'ok' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('graph.facebook.com') && u.includes('/photos')) {
      calls.fb += 1;
      if (failPlatforms.includes('facebook')) return new Response(JSON.stringify({ error: { message: 'fail' } }), { status: 500 });
      return new Response(JSON.stringify({ id: 'PHOTO_1', post_id: 'PAGE_POST_1' }), { status: 200 });
    }
    if (u.includes('graph.facebook.com') && u.includes('/media_publish')) {
      calls.ig += 1;
      if (failPlatforms.includes('instagram')) return new Response(JSON.stringify({ error: { message: 'fail' } }), { status: 500 });
      return new Response(JSON.stringify({ id: 'IG_1' }), { status: 200 });
    }
    if (u.includes('graph.facebook.com') && u.includes('/media')) {
      return new Response(JSON.stringify({ id: 'CONT_1' }), { status: 200 });
    }
    if (u.includes('graph.facebook.com') && u.includes('status_code')) {
      return new Response(JSON.stringify({ status_code: 'FINISHED' }), { status: 200 });
    }
    if (u.includes('graph.facebook.com') && opts.method === 'DELETE') {
      calls.fbDel += 1;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (u.includes('api.linkedin.com/rest/images')) {
      calls.li += 1;
      return new Response(JSON.stringify({ value: { uploadUrl: 'https://upload.li.example/put', image: 'urn:li:image:1' } }), { status: 200 });
    }
    if (u.includes('upload.li.example')) {
      return new Response(null, { status: 201 });
    }
    if (u.includes('api.linkedin.com/rest/posts') && opts.method === 'POST') {
      if (failPlatforms.includes('linkedin')) return new Response(JSON.stringify({ message: 'HTTP 500' }), { status: 500 });
      return new Response(null, { status: 201, headers: { 'X-RestLi-Id': 'urn:li:ugcPost:12345' } });
    }
    if (u.includes('api.linkedin.com/rest/posts') && opts.method === 'DELETE') {
      calls.liDel += 1;
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
}

try {
  // 1. "#preview" parses flags and does not trigger upload or publish
  await runTest('#preview parses flags without uploading or publishing', async () => {
    const h = makeMockHarness();
    const store = createPostStore(h.storePath); await store.init();
    const scheduler = createScheduler({ filePath: h.jobsPath, pendingDir: h.pendingDir }); await scheduler.init();
    const pipeline = createPipeline({
      config: { maxImageBytes: 8 * 1024 * 1024, workflow: { requireConfirmation: false, confirmTimeoutMin: 5 }, meta: {}, linkedin: {}, paths: { pendingDir: h.pendingDir } },
      store, scheduler, whatsapp: h.mockWa,
    });
    const parsed = extractPostCommand('#preview skip:linkedin 8pm Gala night');
    assert.equal(parsed.command, 'preview');
    assert.deepEqual(parsed.targetPlatforms, ['facebook', 'instagram', 'whatsapp']);
    installMockFetch(h.calls);
    await pipeline.handleApprovedPost({
      rawMessage: { key: { id: 'T1', remoteJid: '1@g.us', fromMe: false } },
      imageBuffer: sampleJpg,
      mimeType: 'image/jpeg',
      command: parsed.command,
      targetPlatforms: parsed.targetPlatforms,
      scheduleToken: parsed.scheduleToken,
      caption: parsed.caption,
    });
    assert.equal(h.calls.fb + h.calls.ig + h.calls.li + h.calls.wa, 0);
    assert.equal((await store.list()).length, 0);
  });

  // 2. "#post skip:linkedin" skips LinkedIn and publishes only to FB, IG, WA Channel
  await runTest('#post skip:linkedin skips LinkedIn and publishes FB/IG/WA', async () => {
    const h = makeMockHarness();
    const store = createPostStore(h.storePath); await store.init();
    const scheduler = createScheduler({ filePath: h.jobsPath, pendingDir: h.pendingDir }); await scheduler.init();
    const pipeline = createPipeline({
      config: { maxImageBytes: 8 * 1024 * 1024, workflow: { requireConfirmation: false, confirmTimeoutMin: 5 }, meta: { fbPageId: '1', igUserId: '2', pageAccessToken: 'FAKE', apiVersion: 'v27.0' }, linkedin: { accessToken: 'FAKE', personUrn: 'urn:li:person:1', apiVersion: '202611' }, paths: { pendingDir: h.pendingDir } },
      store, scheduler, whatsapp: h.mockWa,
    });
    installMockFetch(h.calls);
    const parsed = extractPostCommand('#post skip:linkedin Hello');
    const post = await store.create({ caption: parsed.caption, status: 'publishing', platforms: { linkedin: { status: 'skipped' } } });
    // Execute directly bypassing Cloudinary SDK network call by testing target selection via only WA/LI mock
    const res = await pipeline.executePublish({
      postId: post.id,
      imageBuffer: sampleJpg,
      mimeType: 'image/jpeg',
      caption: parsed.caption,
      platformsToRun: parsed.targetPlatforms,
    });
    assert.equal(h.calls.li, 0, 'LinkedIn must not be called');
    assert.equal(h.calls.wa, 1, 'WhatsApp Channel must be called');
    assert.equal(res.platforms.linkedin.status, 'skipped');
  });

  // 3. "#post only:fb" never calls LinkedIn or WA Channel
  await runTest('#post only:fb never calls LinkedIn or WA Channel', async () => {
    const h = makeMockHarness();
    const store = createPostStore(h.storePath); await store.init();
    const scheduler = createScheduler({ filePath: h.jobsPath, pendingDir: h.pendingDir }); await scheduler.init();
    const pipeline = createPipeline({
      config: { maxImageBytes: 8 * 1024 * 1024, workflow: { requireConfirmation: false, confirmTimeoutMin: 5 }, meta: { fbPageId: '1', igUserId: '2', pageAccessToken: 'FAKE', apiVersion: 'v27.0' }, linkedin: { accessToken: 'FAKE', personUrn: 'urn:li:person:1', apiVersion: '202611' }, paths: { pendingDir: h.pendingDir } },
      store, scheduler, whatsapp: h.mockWa,
    });
    installMockFetch(h.calls);
    const parsed = extractPostCommand('#post only:fb Only FB');
    assert.deepEqual(parsed.targetPlatforms, ['facebook']);
    const post = await store.create({ caption: parsed.caption, status: 'publishing' });
    await pipeline.executePublish({
      postId: post.id,
      imageBuffer: sampleJpg,
      mimeType: 'image/jpeg',
      caption: parsed.caption,
      platformsToRun: parsed.targetPlatforms,
    });
    assert.equal(h.calls.li, 0);
    assert.equal(h.calls.wa, 0);
  });

  // 4. Double confirmation ("yes" sent twice) publishes only once
  await runTest('Double confirmation ("yes" twice) publishes only once', async () => {
    const h = makeMockHarness({ requireConfirmation: true });
    const store = createPostStore(h.storePath); await store.init();
    const scheduler = createScheduler({ filePath: h.jobsPath, pendingDir: h.pendingDir }); await scheduler.init();
    const pipeline = createPipeline({
      config: { maxImageBytes: 8 * 1024 * 1024, workflow: { requireConfirmation: true, confirmTimeoutMin: 5 }, meta: {}, linkedin: {}, paths: { pendingDir: h.pendingDir } },
      store, scheduler, whatsapp: h.mockWa,
    });
    await pipeline.handleApprovedPost({
      rawMessage: { key: { id: 'CONF1', remoteJid: '1@g.us', fromMe: false } },
      imageBuffer: sampleJpg,
      mimeType: 'image/jpeg',
      command: 'post',
      targetPlatforms: ['whatsapp'],
      caption: 'Double confirm test',
    });
    await Promise.all([
      pipeline.handleConfirmationReply({ quotedMsgId: 'CONF1', text: 'yes' }),
      pipeline.handleConfirmationReply({ quotedMsgId: 'CONF1', text: 'yes' }),
    ]);
    assert.equal(h.calls.wa, 1);
  });

  // 5. "#cancel" stops a pending/scheduled post and deletes temp file
  await runTest('#cancel stops scheduled post and deletes temp file', async () => {
    const h = makeMockHarness();
    const store = createPostStore(h.storePath); await store.init();
    const scheduler = createScheduler({ filePath: h.jobsPath, pendingDir: h.pendingDir }); await scheduler.init();
    const pipeline = createPipeline({
      config: { maxImageBytes: 8 * 1024 * 1024, workflow: { requireConfirmation: false, confirmTimeoutMin: 5 }, meta: {}, linkedin: {}, paths: { pendingDir: h.pendingDir } },
      store, scheduler, whatsapp: h.mockWa,
    });
    const rec = await pipeline.handleApprovedPost({
      rawMessage: { key: { id: 'SC1', remoteJid: '1@g.us', fromMe: false } },
      imageBuffer: sampleJpg,
      mimeType: 'image/jpeg',
      command: 'post',
      targetPlatforms: ['whatsapp'],
      scheduleToken: '23:30',
      caption: 'Cancel scheduled',
    });
    await pipeline.handleTextCommand({ command: '#cancel', args: rec.code, rawMessage: { key: { id: 'C1', remoteJid: '1@g.us' } } });
    assert.equal((await store.getById(rec.id)).status, 'cancelled');
    assert.equal((await fs.readdir(h.pendingDir)).length, 0);
  });

  // 6. Partial "#retry" re-runs ONLY failed platforms and never duplicates "ok" platforms
  await runTest('Partial #retry re-runs ONLY failed platforms', async () => {
    const h = makeMockHarness();
    const store = createPostStore(h.storePath); await store.init();
    const scheduler = createScheduler({ filePath: h.jobsPath, pendingDir: h.pendingDir }); await scheduler.init();
    const pipeline = createPipeline({
      config: { maxImageBytes: 8 * 1024 * 1024, workflow: { requireConfirmation: false, confirmTimeoutMin: 5 }, meta: { fbPageId: '1', igUserId: '2', pageAccessToken: 'FAKE', apiVersion: 'v27.0' }, linkedin: { accessToken: 'FAKE', personUrn: 'urn:li:person:1', apiVersion: '202611' }, paths: { pendingDir: h.pendingDir } },
      store, scheduler, whatsapp: h.mockWa,
    });
    await fs.mkdir(h.pendingDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(h.pendingDir, 'cached.jpg'), sampleJpg);
    const post = await store.create({
      caption: 'Partial retry',
      status: 'partial',
      pendingFile: 'cached.jpg',
      pendingMimeType: 'image/jpeg',
      platforms: {
        facebook: { status: 'ok', remoteId: 'FB1' },
        instagram: { status: 'ok', remoteId: 'IG1' },
        linkedin: { status: 'ok', remoteId: 'LI1' },
        whatsapp: { status: 'failed', error: 'timeout', attempts: 1 },
      },
    });
    installMockFetch(h.calls);
    const updated = await pipeline.retryPost(post.code);
    assert.equal(h.calls.fb, 0);
    assert.equal(h.calls.ig, 0);
    assert.equal(h.calls.li, 0);
    assert.equal(h.calls.wa, 1);
    assert.equal(updated.status, 'completed');
  });

  // 7. Non-admin cannot run "#delete" when ADMIN_SENDERS is set
  await runTest('Non-admin blocked from #delete when ADMIN_SENDERS set', async () => {
    const h = makeMockHarness({ adminSenders: ['admin@s.whatsapp.net'] });
    const store = createPostStore(h.storePath); await store.init();
    const scheduler = createScheduler({ filePath: h.jobsPath, pendingDir: h.pendingDir }); await scheduler.init();
    const pipeline = createPipeline({
      config: { maxImageBytes: 8 * 1024 * 1024, whatsapp: { adminSenders: h.adminSenders }, workflow: { requireConfirmation: false, confirmTimeoutMin: 5 }, meta: {}, linkedin: {}, paths: { pendingDir: h.pendingDir } },
      store, scheduler, whatsapp: h.mockWa,
    });
    const ok = await pipeline.handleTextCommand({
      command: '#delete',
      args: 'P-01',
      senderJid: 'member@s.whatsapp.net',
      rawMessage: { key: { id: 'D0', remoteJid: '1@g.us' } },
    });
    assert.equal(ok, false);
    assert.ok(h.calls.replies.at(-1).includes('ADMIN_SENDERS'));
  });

  // 8. "#delete" without confirm does not invoke delete endpoints
  await runTest('#delete without confirm does not call delete APIs', async () => {
    const h = makeMockHarness({ adminSenders: ['admin@s.whatsapp.net'] });
    const store = createPostStore(h.storePath); await store.init();
    const scheduler = createScheduler({ filePath: h.jobsPath, pendingDir: h.pendingDir }); await scheduler.init();
    const pipeline = createPipeline({
      config: { maxImageBytes: 8 * 1024 * 1024, whatsapp: { adminSenders: h.adminSenders }, workflow: { requireConfirmation: false, confirmTimeoutMin: 5 }, meta: { pageAccessToken: 'FAKE', apiVersion: 'v27.0' }, linkedin: { accessToken: 'FAKE', apiVersion: '202611' }, paths: { pendingDir: h.pendingDir } },
      store, scheduler, whatsapp: h.mockWa,
    });
    installMockFetch(h.calls);
    const live = await store.create({
      caption: 'Live post',
      status: 'completed',
      platforms: { facebook: { status: 'ok', remoteId: 'FB1' }, linkedin: { status: 'ok', remoteId: 'urn:li:share:1' } },
    });
    await pipeline.handleTextCommand({
      command: '#delete',
      args: live.code,
      senderJid: 'admin@s.whatsapp.net',
      rawMessage: { key: { id: 'D1', remoteJid: '1@g.us' } },
    });
    assert.equal(h.calls.fbDel, 0);
    assert.equal(h.calls.liDel, 0);
    assert.ok(h.calls.replies.at(-1).includes('#delete confirm ' + live.code));
  });

  // 9. LinkedIn URN encoding handles colons safely (urn%3Ali%3AugcPost%3A...)
  await runTest('LinkedIn DELETE encodes URN colons safely', async () => {
    let seenUrl = '';
    globalThis.fetch = async (url) => {
      seenUrl = String(url);
      return new Response(null, { status: 204 });
    };
    const res = await deleteLinkedInPost('urn:li:ugcPost:987654', {
      accessToken: 'FAKE',
      apiVersion: '202611',
    });
    assert.equal(res.ok, true);
    assert.ok(seenUrl.includes('urn%3Ali%3AugcPost%3A987654'), `Unexpected URL: ${seenUrl}`);
  });

  // 10. Token health alert does not print fake secret strings
  await runTest('Token health alert redacts fake secret strings', async () => {
    const fakeToken = 'EAAG_SUPER_FAKE_META_TOKEN_XYZ';
    const fakeSecret = 'APP_SECRET_FAKE_999';
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          error: { message: `Invalid token Bearer ${fakeToken} app_secret=${fakeSecret}` },
        }),
        { status: 400 }
      );
    const meta = await checkMetaTokenHealth({
      metaConfig: { appId: '123', appSecret: fakeSecret, pageAccessToken: fakeToken, apiVersion: 'v27.0' },
      tokenWarnDays: 7,
    });
    const linkedin = checkLinkedInTokenHealth({
      linkedinConfig: { tokenIssuedAt: '2026-11-01' },
      tokenWarnDays: 7,
      nowMs: Date.parse('2026-12-27T00:00:00.000Z'),
    });
    const alert = formatTokenAlertMessage({ meta, linkedin });
    assert.ok(!alert.includes(fakeToken), 'Fake token leaked in alert');
    assert.ok(!alert.includes(fakeSecret), 'Fake app secret leaked in alert');
    assert.ok(!JSON.stringify(meta).includes(fakeToken), 'Fake token leaked in health payload');
  });
} finally {
  globalThis.fetch = origFetch;
  await fs.rm(tmpDir, { recursive: true, force: true });
}

let failed = 0;
console.log('\n=== Feature Regression Test Report ===');
for (const r of results) {
  if (r.status === 'FAIL') failed += 1;
  console.log(`[${r.status}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
}
console.log(`\nSummary: ${results.length - failed}/${results.length} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
