import fs from 'node:fs/promises';
import path from 'node:path';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
} from 'baileys';
import { logger, safeErrorMessage } from './logger.js';
import {
  validateImageBuffer,
  extractPostCommand,
  createBoundedIdSet,
  createCooldownLimiter,
  createPersistentDeduplicationStore,
  computeContentHash,
  isSafeHttpsUrl,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_HOURLY_POST_LIMIT,
} from './security.js';

const NEWSLETTER_JID_RE = /^[0-9]+@newsletter$/;
const SELF_SENT_MAX_IDS = 500;
const SEEN_MESSAGES_MAX_IDS = 500;
const KNOWN_TEXT_COMMANDS = new Set([
  '#post',
  '#preview',
  '#queue',
  '#reschedule',
  '#cancel',
  '#retry',
  '#delete',
  '#edit',
  '#status',
  '#help',
]);

/**
 * Ensures the Baileys auth directory exists with strict owner-only permissions (0700).
 */
export async function ensureSecureAuthDir(authDir) {
  await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
  // Explicitly chmod in case the directory already existed with looser permissions
  await fs.chmod(authDir, 0o700).catch(() => {});
}

/**
 * Extracts an actual imageMessage OR an uncompressed image file sent as a WhatsApp
 * documentMessage (for lossless full-resolution flyers). Still strictly rejects
 * stickers, videos, link previews, and non-image documents (PDF/ZIP/etc.).
 * Every downloaded buffer is ALSO validated in memory via magic bytes (file-type).
 */
function unwrapImageMessage(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'object') return null;

  if (rawMessage.imageMessage) return rawMessage.imageMessage;

  const inner =
    rawMessage.ephemeralMessage?.message ||
    rawMessage.viewOnceMessage?.message ||
    rawMessage.viewOnceMessageV2?.message ||
    rawMessage.viewOnceMessageV2Extension?.message ||
    null;

  if (inner?.imageMessage) return inner.imageMessage;

  // Support lossless flyers sent as WhatsApp Documents (still validated via magic bytes!)
  const docMsg =
    rawMessage.documentWithCaptionMessage?.message?.documentMessage ||
    rawMessage.documentMessage ||
    inner?.documentWithCaptionMessage?.message?.documentMessage ||
    inner?.documentMessage ||
    null;

  if (docMsg && typeof docMsg.mimetype === 'string' && docMsg.mimetype.toLowerCase().startsWith('image/')) {
    return docMsg;
  }

  return null;
}

/**
 * Creates a low-RAM, privacy-first Baileys v7 WhatsApp client:
 * - auth_info_baileys/ locked to chmod 0700
 * - Baileys pino logger level set to "silent" (never logs sync/media keys)
 * - Immediate remoteJid filter BEFORE logging or inspecting any message content
 * - Self-sent message ID tracking (bounded Set of 500) to prevent reply loops
 * - Only accepts actual image messages whose caption starts with "#post" (case-insensitive)
 * - In-memory size & magic-byte validation (JPEG/PNG/WebP, max MAX_IMAGE_MB)
 * - Persisted deduplication in data/seen-messages.json + per-group cooldown & 20/hr cap
 * - Newsletter/channel image publisher & direct reply helper
 */
export function createWhatsAppClient({
  whatsappConfig,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  seenMessagesFile = path.resolve(process.cwd(), 'data', 'seen-messages.json'),
  onApprovedPost,
  onConfirmationReply,
  onConfirmationReaction,
  onTextCommand,
  onConnected,
}) {
  let socket = null;
  let connectionState = 'disconnected';
  let stopping = false;
  let reconnectTimer = null;
  let saveCredsRef = null;

  const silentPino = pino({ level: 'silent' });
  const selfSentIds = createBoundedIdSet(SELF_SENT_MAX_IDS);
  const seenStore = createPersistentDeduplicationStore({
    filePath: seenMessagesFile,
    maxEntries: SEEN_MESSAGES_MAX_IDS,
  });
  const groupLimiter = createCooldownLimiter(
    whatsappConfig.postCooldownMs ?? 10_000,
    100,
    DEFAULT_HOURLY_POST_LIMIT
  );
  // 10s per-command hint cooldown so repeated typos do not flood the group
  const hintLimiter = createCooldownLimiter(10_000, 50, 120);

  async function sendHintOnce(hintKey, msg, text) {
    const rate = hintLimiter.checkAndMark(hintKey);
    if (!rate.allowed) return false;
    await replyStatus(msg, text);
    return true;
  }

  function extractUnsupportedAttachmentCaption(rawMessage) {
    if (!rawMessage || typeof rawMessage !== 'object') return null;
    const inner =
      rawMessage.ephemeralMessage?.message ||
      rawMessage.viewOnceMessage?.message ||
      rawMessage.viewOnceMessageV2?.message ||
      rawMessage;
    const candidates = [
      inner.videoMessage?.caption,
      inner.documentWithCaptionMessage?.message?.documentMessage?.caption,
      inner.documentMessage?.caption,
    ];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) return c;
    }
    if (inner.stickerMessage || inner.audioMessage) return '';
    return null;
  }

  function buildQuotedImageMessage(msg) {
    const ctx =
      msg?.message?.extendedTextMessage?.contextInfo ||
      null;
    const quoted = ctx?.quotedMessage;
    if (!quoted) return null;
    const quotedImg = unwrapImageMessage(quoted);
    if (!quotedImg) return null;
    return {
      key: {
        remoteJid: ctx.remoteJid || msg?.key?.remoteJid,
        id: ctx.stanzaId,
        participant: ctx.participant,
      },
      message: quoted,
      _imageNode: quotedImg,
    };
  }

  // Tracks newsletter server_id values delivered on CB:ack frames (bounded FIFO)
  const newsletterServerIds = new Map();
  const newsletterAckWaiters = new Map();
  const MAX_TRACKED_ACKS = 200;

  function recordNewsletterServerId(msgId, serverId) {
    if (!msgId || !serverId) return;
    const key = String(msgId);
    const val = String(serverId);
    if (newsletterServerIds.size >= MAX_TRACKED_ACKS) {
      const oldest = newsletterServerIds.keys().next().value;
      if (oldest !== undefined) newsletterServerIds.delete(oldest);
    }
    newsletterServerIds.set(key, val);

    const waiter = newsletterAckWaiters.get(key);
    if (waiter) {
      clearTimeout(waiter.timer);
      newsletterAckWaiters.delete(key);
      waiter.resolve(val);
    }
  }

  function waitForNewsletterServerId(msgId, timeoutMs = 3000) {
    if (!msgId) return Promise.resolve(null);
    const key = String(msgId);
    if (newsletterServerIds.has(key)) {
      return Promise.resolve(newsletterServerIds.get(key));
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        newsletterAckWaiters.delete(key);
        resolve(newsletterServerIds.get(key) || null);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      newsletterAckWaiters.set(key, { resolve, timer });
    });
  }

  async function sendDirectText(jid, text) {
    if (!socket || connectionState !== 'connected' || !jid) return false;
    try {
      const sent = await socket.sendMessage(String(jid).trim(), {
        text: String(text || '').slice(0, 1200),
      });
      if (sent?.key?.id) {
        selfSentIds.add(sent.key.id);
      }
      return true;
    } catch (err) {
      logger.warn('Failed to send direct admin alert', { error: safeErrorMessage(err) });
      return false;
    }
  }

  async function replyWithKey(originalMessageOrKey, statusText) {
    if (!socket || connectionState !== 'connected') return null;
    const isFullMessage = Boolean(originalMessageOrKey?.message);
    const targetKey = originalMessageOrKey?.key || originalMessageOrKey;
    const remoteJid = targetKey?.remoteJid;
    if (!remoteJid) return null;

    try {
      const options = isFullMessage
        ? { quoted: originalMessageOrKey }
        : targetKey?.id
          ? { quoted: { key: targetKey, message: {} } }
          : undefined;

      const sent = await socket.sendMessage(
        remoteJid,
        { text: String(statusText || '').slice(0, 1200) },
        options
      );
      if (sent?.key?.id) {
        selfSentIds.add(sent.key.id);
      }
      return sent?.key?.id ? { id: sent.key.id, key: sent.key } : null;
    } catch (err) {
      logger.warn('Failed to send WhatsApp status reply', { error: safeErrorMessage(err) });
      return null;
    }
  }

  async function replyStatus(originalMessageOrKey, statusText) {
    const sent = await replyWithKey(originalMessageOrKey, statusText);
    return sent?.id || null;
  }

  /**
   * Sends a subtle emoji reaction to a message key (e.g. ⏳, 👀, ✅, ⚠️, ❌).
   * Never throws so a failed reaction cannot interrupt publishing.
   */
  async function reactStatus(messageKey, emoji) {
    if (!socket || connectionState !== 'connected') return false;
    const targetKey = messageKey?.key || messageKey;
    const remoteJid = targetKey?.remoteJid;
    const msgId = targetKey?.id;
    if (!remoteJid || !msgId || !emoji) return false;

    try {
      const sent = await socket.sendMessage(remoteJid, {
        react: {
          text: String(emoji),
          key: {
            remoteJid,
            id: msgId,
            fromMe: Boolean(targetKey.fromMe),
            ...(targetKey.participant ? { participant: targetKey.participant } : {}),
          },
        },
      });
      if (sent?.key?.id) {
        selfSentIds.add(sent.key.id);
      }
      return true;
    } catch (err) {
      logger.warn('Failed to send WhatsApp reaction', { error: safeErrorMessage(err) });
      return false;
    }
  }

  async function publishToChannel(imageBuffer, mimeType, caption = '') {
    const channelId = String(whatsappConfig.targetChannelId || '').trim();
    if (!NEWSLETTER_JID_RE.test(channelId)) {
      throw new Error(
        'Invalid TARGET_CHANNEL_ID format. Expected numeric ID ending with "@newsletter".'
      );
    }

    if (!socket || connectionState !== 'connected') {
      throw new Error('WhatsApp client is not connected.');
    }

    if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
      throw new Error('Channel publish requires a non-empty image buffer.');
    }

    const allowedMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);
    const normalizedMime = String(mimeType || 'image/jpeg').toLowerCase();
    if (!allowedMimes.has(normalizedMime)) {
      throw new Error(`Unsupported MIME type for WhatsApp Channel: ${normalizedMime}`);
    }

    try {
      const sent = await socket.sendMessage(channelId, {
        image: imageBuffer,
        mimetype: normalizedMime,
        caption: String(caption || ''),
      });

      const sentId = sent?.key?.id || null;
      const sentRemoteJid = sent?.key?.remoteJid || channelId;
      if (sentId) {
        selfSentIds.add(sentId);
      }

      const immediateServerId = sent?.key?.server_id || sent?.server_id || null;
      const serverId = immediateServerId
        ? String(immediateServerId)
        : await waitForNewsletterServerId(sentId, 3000);

      const basePublicUrl = String(whatsappConfig.publicChannelUrl || '')
        .trim()
        .replace(/\/+$/, '');
      const url =
        serverId && isSafeHttpsUrl(basePublicUrl)
          ? `${basePublicUrl}/${encodeURIComponent(serverId)}`
          : null;

      return {
        platform: 'whatsapp',
        id: sentId,
        remoteId: sentId,
        url,
        extra: {
          key: {
            id: sentId,
            remoteJid: sentRemoteJid,
          },
          server_id: serverId || null,
          ...(url ? { url } : {}),
        },
        status: 'published',
      };
    } catch (err) {
      throw new Error(`WhatsApp Channel publish failed: ${safeErrorMessage(err)}`);
    }
  }

  /**
   * Deletes a WhatsApp Channel/Newsletter post using Baileys v7.3.1's verified
   * newsletterMutation='revoke' API. Requires saved { key: { id, remoteJid }, server_id }.
   */
  async function deleteChannelPost(savedMeta) {
    if (!socket || connectionState !== 'connected') {
      return { ok: false, error: 'WhatsApp client is not connected.' };
    }

    const msgId = savedMeta?.key?.id || savedMeta?.remoteId || null;
    const remoteJid =
      savedMeta?.key?.remoteJid || String(whatsappConfig.targetChannelId || '').trim();
    const serverId = savedMeta?.server_id || newsletterServerIds.get(msgId) || null;

    if (!NEWSLETTER_JID_RE.test(remoteJid)) {
      return { ok: false, error: 'Invalid channel JID for delete.' };
    }
    if (!msgId || !serverId) {
      return {
        ok: false,
        error: 'Missing WhatsApp Channel message id or server_id; remove manually in WhatsApp.',
      };
    }

    try {
      await socket.sendMessage(remoteJid, {
        delete: {
          remoteJid,
          id: msgId,
          fromMe: true,
          server_id: String(serverId),
        },
      });
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: `WhatsApp Channel delete failed: ${safeErrorMessage(err)}`,
      };
    }
  }

  /**
   * Edits a WhatsApp Channel/Newsletter post using Baileys v7.3.1's verified
   * newsletterMutation='edit' API. Requires saved { key: { id, remoteJid }, server_id }.
   */
  async function editChannelPost(savedMeta, newCaption) {
    if (!socket || connectionState !== 'connected') {
      return { ok: false, error: 'WhatsApp client is not connected.' };
    }

    const msgId = savedMeta?.key?.id || savedMeta?.remoteId || null;
    const remoteJid =
      savedMeta?.key?.remoteJid || String(whatsappConfig.targetChannelId || '').trim();
    const serverId = savedMeta?.server_id || newsletterServerIds.get(msgId) || null;

    if (!NEWSLETTER_JID_RE.test(remoteJid)) {
      return { ok: false, error: 'Invalid channel JID for edit.' };
    }
    if (!msgId) {
      return {
        ok: false,
        error: 'Missing WhatsApp Channel message id; edit manually in WhatsApp.',
      };
    }

    try {
      await socket.sendMessage(remoteJid, {
        text: String(newCaption || ''),
        edit: {
          remoteJid,
          id: msgId,
          fromMe: true,
          ...(serverId ? { server_id: String(serverId) } : {}),
        },
      });
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: `WhatsApp Channel edit failed: ${safeErrorMessage(err)}`,
      };
    }
  }

  async function handleIncomingMessage(msg) {
    // PRIVACY GATE #1: Ignore immediately BEFORE logging or reading any content
    // if the message is not from the configured TARGET_GROUP_ID.
    const remoteJid = msg?.key?.remoteJid;
    if (!remoteJid || remoteJid !== whatsappConfig.targetGroupId) {
      return;
    }

    // PRIVACY GATE #2: Ignore bot's own messages & tracked confirmation replies (loop prevention).
    const messageId = msg?.key?.id || null;
    if (msg?.key?.fromMe || (messageId && selfSentIds.has(messageId))) {
      return;
    }

    // PRIVACY GATE #3: Optional sender allowlist (empty = allow any member in TARGET_GROUP_ID).
    const senderJid = msg?.key?.participant || '';
    if (
      Array.isArray(whatsappConfig.allowedSenders) &&
      whatsappConfig.allowedSenders.length > 0 &&
      !whatsappConfig.allowedSenders.includes(senderJid)
    ) {
      return;
    }

    // Reply-only workflow for #post and #preview:
    // 1. PR member sends the flyer (photo/HD/document) with its normal caption -> bot stays silent.
    // 2. Anyone replies to that flyer with "#post", "#post @5pm", "#post skip:linkedin", "#preview", etc.
    const directMedia = unwrapImageMessage(msg?.message);
    if (directMedia) {
      const directCap = typeof directMedia.caption === 'string' ? directMedia.caption : '';
      if (/^\s*#(post|preview)(?:\s+|$)/i.test(directCap)) {
        const cmdWord = directCap.trim().split(/\s+/)[0].toLowerCase();
        await sendHintOnce(
          `replyonly:${cmdWord}`,
          msg,
          `Send the flyer with its normal caption first, then reply to it with ${cmdWord} (or ${cmdWord} @5pm).`
        );
      }
      return;
    }

    // Check if an unsupported attachment (video, non-image document) carries #post/#preview
    const unsupportedCaption = extractUnsupportedAttachmentCaption(msg?.message);
    if (typeof unsupportedCaption === 'string' && /^\s*#(post|preview)(?:\s+|$)/i.test(unsupportedCaption)) {
      const cmdWord = unsupportedCaption.trim().split(/\s+/)[0].toLowerCase();
      await reactStatus(msg.key, '❌');
      await sendHintOnce(`unsupported:${cmdWord}`, msg, 'Only JPG, PNG, or WebP flyer images are supported right now.');
      return;
    }

    const plainText =
      msg?.message?.extendedTextMessage?.text ||
      msg?.message?.conversation ||
      '';
    const trimmed = plainText.trim();
    if (!trimmed) return;

    const lower = trimmed.toLowerCase();
    const quotedMsgId =
      msg?.message?.extendedTextMessage?.contextInfo?.stanzaId || null;

    let imageMessage = null;
    let downloadTargetMsg = null;
    let parsedCommand = null;
    let finalFlyerCaption = '';

    if (/^#(post|preview)(?:\s+|$)/i.test(trimmed)) {
      const quotedImgWrapper = buildQuotedImageMessage(msg);
      if (!quotedImgWrapper) {
        const cmdWord = trimmed.split(/\s+/)[0].toLowerCase();
        await sendHintOnce(
          `noimg:${cmdWord}`,
          msg,
          `Reply ${cmdWord} (or ${cmdWord} @5pm) to a flyer image already in the group.`
        );
        return;
      }

      parsedCommand = extractPostCommand(trimmed);
      if (parsedCommand.error) {
        await reactStatus(msg.key, '❌');
        await sendHintOnce(`flag:${parsedCommand.command}`, msg, parsedCommand.error);
        return;
      }

      // Reject unexpected stray tokens on the reply command (e.g. "#post @25pm" or "#post soon")
      if (!parsedCommand.scheduleToken && parsedCommand.caption) {
        const badToken = parsedCommand.caption.split(/\s+/)[0].replace(/^@/, '');
        await reactStatus(msg.key, '❌');
        await sendHintOnce(
          `badtime:${parsedCommand.command}`,
          msg,
          `Invalid time or option '${badToken}'. Try #post, #post @5pm, or #post skip:linkedin.`
        );
        return;
      }

      imageMessage = quotedImgWrapper._imageNode;
      downloadTargetMsg = { key: quotedImgWrapper.key, message: quotedImgWrapper.message };
      finalFlyerCaption = typeof imageMessage.caption === 'string' ? imageMessage.caption.trim() : '';

      // Require a non-empty caption on the original flyer before downloading media
      if (!finalFlyerCaption) {
        await reactStatus(msg.key, '❌');
        await sendHintOnce(
          `nocaption:${parsedCommand.command}`,
          msg,
          'Caption is required. Send the flyer with its caption attached, then reply #post to it.'
        );
        return;
      }
    } else {
      // Direct confirmation replies (yes / confirm / cancel / #cancel without args)
      if (
        (lower === 'yes' || lower === 'confirm' || lower === 'cancel' || lower === '#cancel') &&
        typeof onConfirmationReply === 'function'
      ) {
        const handled = await onConfirmationReply({
          quotedMsgId,
          text: lower,
          senderJid,
          rawMessage: msg,
        });
        if (handled) return;
      }

      // Known bot text commands (#queue, #reschedule, #cancel, #retry, #delete, #edit, #status, #help)
      const firstTokenMatch = trimmed.match(/^(#[a-z]+)(?:\s+([\s\S]*))?$/i);
      if (firstTokenMatch) {
        const cmd = firstTokenMatch[1].toLowerCase();
        const args = (firstTokenMatch[2] || '').trim();
        if (KNOWN_TEXT_COMMANDS.has(cmd) && typeof onTextCommand === 'function') {
          await onTextCommand({
            command: cmd,
            args,
            quotedMsgId,
            senderJid,
            rawMessage: msg,
          });
        }
      }
      return;
    }

    // Deduplication check by reply message ID before downloading media to save RAM/bandwidth.
    if (messageId && seenStore.has(messageId)) {
      return;
    }

    // Per-group cooldown & hourly rate limit (default 10s cooldown, max 20 posts/hour).
    // Dry-run #preview skips cooldown consumption so users can test freely.
    if (parsedCommand.command === 'post') {
      const rate = groupLimiter.checkAndMark(remoteJid);
      if (!rate.allowed) {
        const waitSec = Math.ceil(rate.retryAfterMs / 1000);
        const reasonText =
          rate.reason === 'hourly_limit'
            ? `Hourly limit reached (max ${DEFAULT_HOURLY_POST_LIMIT} posts/hour). Try again in ${waitSec}s.`
            : `Cooldown active. Please wait ${waitSec}s before posting again.`;
        await reactStatus(msg.key, '❌');
        await replyStatus(msg, reasonText);
        return;
      }
    }

    // Pre-download size guard so oversized image documents never waste RAM
    const declaredLen = Number(imageMessage.fileLength || 0);
    if (declaredLen > 0 && declaredLen > maxImageBytes) {
      const maxMb = Math.round(maxImageBytes / (1024 * 1024));
      await reactStatus(msg.key, '❌');
      await sendHintOnce(
        `size:${parsedCommand.command}`,
        msg,
        `That flyer is over ${maxMb} MB. Please compress it and resend with its caption.`
      );
      return;
    }

    await reactStatus(msg.key, '⏳');

    // Download image purely in memory (never save untrusted files to disk).
    let imageBuffer;
    try {
      imageBuffer = await downloadMediaMessage(
        downloadTargetMsg,
        'buffer',
        {},
        { logger: silentPino, reuploadRequest: socket.updateMediaMessage }
      );
    } catch (err) {
      logger.warn('Failed to download approved group image', { error: safeErrorMessage(err) });
      await reactStatus(msg.key, '❌');
      await replyStatus(msg, 'Rejected: could not download the image from WhatsApp.');
      return;
    }

    // Validate size & real magic bytes in memory.
    let mediaMeta;
    try {
      mediaMeta = await validateImageBuffer(imageBuffer, maxImageBytes);
    } catch (err) {
      await reactStatus(msg.key, '❌');
      const errText = safeErrorMessage(err);
      if (/exceeds maximum allowed size/i.test(errText)) {
        const maxMb = Math.round(maxImageBytes / (1024 * 1024));
        await sendHintOnce(
          `size:${parsedCommand.command}`,
          msg,
          `That flyer is over ${maxMb} MB. Please compress it and resend with its caption.`
        );
      } else {
        await sendHintOnce(
          `format:${parsedCommand.command}`,
          msg,
          'Only JPG, PNG, or WebP flyer images are supported right now.'
        );
      }
      return;
    }

    // Persist deduplication key ONLY for real #post commands (not dry-run #preview).
    if (parsedCommand.command === 'post') {
      const dedupKey = messageId || computeContentHash(imageBuffer, finalFlyerCaption);
      const added = await seenStore.add(dedupKey);
      if (!added) {
        return;
      }
    }

    if (typeof onApprovedPost === 'function') {
      await onApprovedPost({
        sourceMessageId: messageId,
        senderJid,
        remoteJid,
        rawMessage: msg,
        imageBuffer,
        mimeType: mediaMeta.mime,
        mediaMeta,
        command: parsedCommand.command,
        skipConfirm: parsedCommand.skipConfirm,
        force: parsedCommand.force,
        targetPlatforms: parsedCommand.targetPlatforms,
        scheduleToken: parsedCommand.scheduleToken,
        caption: finalFlyerCaption,
      });
    }
  }

  async function startSocket() {
    await ensureSecureAuthDir(whatsappConfig.authDir);
    await seenStore.init();

    const { state, saveCreds } = await useMultiFileAuthState(whatsappConfig.authDir);
    saveCredsRef = saveCreds;

    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

    socket = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: silentPino,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
    });

    socket.ev.on('creds.update', async () => {
      try {
        await saveCreds();
        await fs.chmod(whatsappConfig.authDir, 0o700).catch(() => {});
      } catch (err) {
        logger.error('Failed to persist WhatsApp auth state', { error: safeErrorMessage(err) });
      }
    });

    if (socket.ws && typeof socket.ws.on === 'function') {
      socket.ws.on('CB:ack', (node) => {
        const attrs = node?.attrs;
        if (attrs?.class === 'message' && attrs?.id && attrs?.server_id) {
          recordNewsletterServerId(attrs.id, attrs.server_id);
        }
      });
    }

    socket.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        // Print QR directly to terminal only; never write QR data to structured logs or HTTP routes.
        console.log('Scan this WhatsApp QR code with your linked device:');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'open') {
        connectionState = 'connected';
        logger.info('WhatsApp client connected');
        if (typeof onConnected === 'function') {
          Promise.resolve(onConnected()).catch((err) => {
            logger.warn('onConnected callback failed', { error: safeErrorMessage(err) });
          });
        }
      } else if (connection === 'close') {
        connectionState = 'disconnected';
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = !stopping && statusCode !== DisconnectReason.loggedOut;

        logger.warn('WhatsApp connection closed', {
          statusCode: statusCode || null,
          reconnecting: shouldReconnect,
        });

        if (shouldReconnect) {
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            startSocket().catch((err) => {
              logger.error('WhatsApp reconnect failed', { error: safeErrorMessage(err) });
            });
          }, 5000);
        }
      } else if (connection === 'connecting') {
        connectionState = 'connecting';
      }
    });

    socket.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;

      for (const msg of messages) {
        try {
          await handleIncomingMessage(msg);
        } catch (err) {
          logger.error('Error handling approved group message', {
            error: safeErrorMessage(err),
          });
        }
      }
    });

    socket.ev.on('messages.reaction', async (reactions) => {
      if (!Array.isArray(reactions) || typeof onConfirmationReaction !== 'function') return;

      for (const item of reactions) {
        try {
          // PRIVACY GATE #1: Ignore reactions outside TARGET_GROUP_ID immediately.
          const remoteJid = item?.key?.remoteJid;
          if (!remoteJid || remoteJid !== whatsappConfig.targetGroupId) continue;

          const reactionKey = item?.reaction?.key;
          if (reactionKey?.fromMe || (reactionKey?.id && selfSentIds.has(reactionKey.id))) continue;

          const senderJid = reactionKey?.participant || item?.key?.participant || '';
          if (
            Array.isArray(whatsappConfig.allowedSenders) &&
            whatsappConfig.allowedSenders.length > 0 &&
            !whatsappConfig.allowedSenders.includes(senderJid)
          ) {
            continue;
          }

          const emoji = item?.reaction?.text || '';
          if (emoji === '👍' && item?.key?.id) {
            await onConfirmationReaction({
              targetMsgId: item.key.id,
              emoji,
              senderJid,
            });
          }
        } catch (err) {
          logger.error('Error handling approved group reaction', {
            error: safeErrorMessage(err),
          });
        }
      }
    });
  }

  return {
    getState() {
      return connectionState;
    },
    async connect() {
      stopping = false;
      await startSocket();
    },
    async disconnect() {
      stopping = true;
      clearTimeout(reconnectTimer);
      for (const waiter of newsletterAckWaiters.values()) {
        clearTimeout(waiter.timer);
        waiter.resolve(null);
      }
      newsletterAckWaiters.clear();
      if (saveCredsRef) {
        await Promise.resolve(saveCredsRef()).catch(() => {});
      }
      if (socket) {
        socket.end(undefined);
        socket = null;
      }
      connectionState = 'disconnected';
    },
    publishToChannel,
    deleteChannelPost,
    editChannelPost,
    sendDirectText,
    replyStatus,
    replyWithKey,
    reactStatus,
  };
}
