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

      return {
        platform: 'whatsapp',
        id: sentId,
        remoteId: sentId,
        extra: {
          key: {
            id: sentId,
            remoteJid: sentRemoteJid,
          },
          server_id: serverId || null,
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

    // Require an actual imageMessage first; if absent, check ONLY confirmation replies
    // ("yes", "confirm", "cancel", "#cancel") or known bot text commands.
    // Random group chat is silently ignored with zero logging or replies.
    const imageMessage = unwrapImageMessage(msg?.message);
    if (!imageMessage) {
      const plainText =
        msg?.message?.extendedTextMessage?.text ||
        msg?.message?.conversation ||
        '';
      const trimmed = plainText.trim();
      if (!trimmed) return;

      const lower = trimmed.toLowerCase();
      const quotedMsgId =
        msg?.message?.extendedTextMessage?.contextInfo?.stanzaId || null;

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

      // Known bot text commands (#queue, #reschedule, #cancel, #retry, #delete, #edit, #help, etc.)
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

    // Caption must start with "#post" or "#preview" (case-insensitive). Random images ignored silently.
    const rawCaption = typeof imageMessage.caption === 'string' ? imageMessage.caption : '';
    const parsedCommand = extractPostCommand(rawCaption);
    if (!parsedCommand.isCommand) {
      return;
    }

    // Reject unknown platform flags (e.g. skip:tiktok) politely BEFORE downloading media
    if (parsedCommand.error) {
      await reactStatus(msg.key, '❌');
      await replyStatus(msg, `Rejected: ${parsedCommand.error}`);
      return;
    }

    // Deduplication check by message ID before downloading media to save RAM/bandwidth.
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
      const maxMb = (maxImageBytes / (1024 * 1024)).toFixed(1);
      await reactStatus(msg.key, '❌');
      await replyStatus(msg, `Rejected: Image exceeds maximum allowed size of ${maxMb} MB.`);
      return;
    }

    await reactStatus(msg.key, '⏳');

    // Download image purely in memory (never save untrusted files to disk).
    let imageBuffer;
    try {
      imageBuffer = await downloadMediaMessage(
        msg,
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
      await replyStatus(msg, `Rejected: ${safeErrorMessage(err)}`);
      return;
    }

    // Persist deduplication key ONLY for real #post commands (not dry-run #preview).
    if (parsedCommand.command === 'post') {
      const dedupKey = messageId || computeContentHash(imageBuffer, parsedCommand.caption);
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
        targetPlatforms: parsedCommand.targetPlatforms,
        scheduleToken: parsedCommand.scheduleToken,
        caption: parsedCommand.caption,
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
