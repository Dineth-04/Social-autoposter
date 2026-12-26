import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs/promises';
import pino from 'pino';
import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} from 'baileys';
import { ensureSecureAuthDir } from '../src/whatsapp.js';
import { safeErrorMessage } from '../src/logger.js';

const authDir = path.resolve(process.cwd(), 'auth_info_baileys');
const silentPino = pino({ level: 'silent' });
let socket = null;
let saveCredsRef = null;
let shuttingDown = false;

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (saveCredsRef) {
    await Promise.resolve(saveCredsRef()).catch(() => {});
    await fs.chmod(authDir, 0o700).catch(() => {});
  }
  if (socket) {
    socket.end(undefined);
    socket = null;
  }
  process.exit(exitCode);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

async function main() {
  await ensureSecureAuthDir(authDir);
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  saveCredsRef = saveCreds;

  if (!state.creds.registered && !state.creds.me?.id) {
    console.error('No linked WhatsApp session found. Run "node scripts/link-whatsapp.js" first.');
    await shutdown(1);
    return;
  }

  const discoveredNewsletters = new Map();
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  socket = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: silentPino,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  socket.ev.on('creds.update', saveCreds);

  const captureChats = (chats = []) => {
    for (const chat of chats) {
      if (typeof chat?.id === 'string' && chat.id.endsWith('@newsletter')) {
        discoveredNewsletters.set(chat.id, {
          id: chat.id,
          name: chat.name || chat.subject || '(unnamed channel)',
        });
      }
    }
  };

  socket.ev.on('chats.upsert', captureChats);
  socket.ev.on('messaging-history.set', ({ chats }) => captureChats(chats));

  socket.ev.on('connection.update', async ({ connection }) => {
    if (connection !== 'open') return;

    try {
      // Allow a brief moment for newsletter chats to arrive if synced on connect
      await new Promise((resolve) => setTimeout(resolve, 2500));

      const groups = await socket.groupFetchAllParticipating();
      const groupList = Object.values(groups || {});

      console.log('\n=== Joined WhatsApp Groups ===');
      if (groupList.length === 0) {
        console.log('(none found)');
      } else {
        for (const g of groupList.sort((a, b) => (a.subject || '').localeCompare(b.subject || ''))) {
          console.log(`- ${g.subject || '(unnamed group)'}\n  TARGET_GROUP_ID=${g.id}`);
        }
      }

      // If TARGET_CHANNEL_ID or CHANNEL_INVITE_CODE is provided, query exact metadata directly
      const configuredChannel = (process.env.TARGET_CHANNEL_ID || '').trim();
      if (configuredChannel.endsWith('@newsletter')) {
        const meta = await socket.newsletterMetadata('jid', configuredChannel).catch(() => null);
        if (meta?.id) {
          discoveredNewsletters.set(meta.id, {
            id: meta.id,
            name: meta.name || meta.thread_metadata?.name?.text || '(channel)',
            role: meta.viewer_metadata?.role || 'unknown',
          });
        }
      }

      const inviteCode = (process.env.CHANNEL_INVITE_CODE || '').trim();
      if (inviteCode) {
        const meta = await socket.newsletterMetadata('invite', inviteCode).catch(() => null);
        if (meta?.id) {
          discoveredNewsletters.set(meta.id, {
            id: meta.id,
            name: meta.name || meta.thread_metadata?.name?.text || '(channel)',
            role: meta.viewer_metadata?.role || 'unknown',
          });
        }
      }

      console.log('\n=== WhatsApp Channels / Newsletters ===');
      if (discoveredNewsletters.size === 0) {
        console.log(
          '(none discovered in session cache — set CHANNEL_INVITE_CODE=<invite> or TARGET_CHANNEL_ID=<id>@newsletter in your env and re-run to look up exact metadata)'
        );
      } else {
        for (const ch of discoveredNewsletters.values()) {
          const roleNote = ch.role ? ` [role: ${ch.role}]` : '';
          console.log(`- ${ch.name}${roleNote}\n  TARGET_CHANNEL_ID=${ch.id}`);
        }
      }

      console.log('');
      await shutdown(0);
    } catch (err) {
      console.error(`Failed to list chats: ${safeErrorMessage(err)}`);
      await shutdown(1);
    }
  });
}

main().catch(async (err) => {
  console.error(`List chats error: ${safeErrorMessage(err)}`);
  await shutdown(1);
});
