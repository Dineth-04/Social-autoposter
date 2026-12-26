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

/**
 * Ensures the Baileys auth directory exists with strict owner-only permissions (0700).
 */
export async function ensureSecureAuthDir(authDir) {
  await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
  // Explicitly chmod in case the directory already existed with looser permissions
  await fs.chmod(authDir, 0o700).catch(() => {});
}

/**
 * Extracts an actual imageMessage ONLY (rejects stickers, videos, documents, link previews).
 * Safely unwraps ephemeralMessage or viewOnceMessage containers only when the inner payload
 * is an imageMessage.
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

  async function replyStatus(originalMessage, statusText) {
    if (!socket || connectionState !== 'connected') return null;
    const remoteJid = originalMessage?.key?.remoteJid;
    if (!remoteJid) return null;

    try {
      const sent = await socket.sendMessage(
        remoteJid,
        { text: String(statusText || '').slice(0, 1000) },
        originalMessage ? { quoted: originalMessage } : undefined
      );
      if (sent?.key?.id) {
        selfSentIds.add(sent.key.id);
      }
      return sent?.key?.id || null;
    } catch (err) {
      logger.warn('Failed to send WhatsApp status reply', { error: safeErrorMessage(err) });
      return null;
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

      if (sent?.key?.id) {
        selfSentIds.add(sent.key.id);
      }

      return {
        platform: 'whatsapp_channel',
        id: sent?.key?.id || null,
        status: 'published',
      };
    } catch (err) {
      throw new Error(`WhatsApp Channel publish failed: ${safeErrorMessage(err)}`);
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

    // Require an actual imageMessage (ignore stickers, videos, documents, link previews, text chat).
    const imageMessage = unwrapImageMessage(msg?.message);
    if (!imageMessage) {
      return;
    }

    // Caption must start with "#post" (case-insensitive). Random images are ignored silently.
    const rawCaption = typeof imageMessage.caption === 'string' ? imageMessage.caption : '';
    const parsedCommand = extractPostCommand(rawCaption);
    if (!parsedCommand.isCommand) {
      return;
    }

    // Deduplication check by message ID before downloading media to save RAM/bandwidth.
    if (messageId && seenStore.has(messageId)) {
      return;
    }

    // Per-group cooldown & hourly rate limit (default 10s cooldown, max 20 posts/hour).
    const rate = groupLimiter.checkAndMark(remoteJid);
    if (!rate.allowed) {
      const waitSec = Math.ceil(rate.retryAfterMs / 1000);
      const reasonText =
        rate.reason === 'hourly_limit'
          ? `Hourly limit reached (max ${DEFAULT_HOURLY_POST_LIMIT} posts/hour). Try again in ${waitSec}s.`
          : `Cooldown active. Please wait ${waitSec}s before posting again.`;
      await replyStatus(msg, reasonText);
      return;
    }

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
      await replyStatus(msg, 'Rejected: could not download the image from WhatsApp.');
      return;
    }

    // Validate size & real magic bytes in memory.
    let mediaMeta;
    try {
      mediaMeta = await validateImageBuffer(imageBuffer, maxImageBytes);
    } catch (err) {
      await replyStatus(msg, `Rejected: ${safeErrorMessage(err)}`);
      return;
    }

    // Persist deduplication key (message ID or content hash fallback).
    const dedupKey = messageId || computeContentHash(imageBuffer, parsedCommand.caption);
    const added = await seenStore.add(dedupKey);
    if (!added) {
      return;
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
    replyStatus,
  };
}
