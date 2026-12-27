import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs/promises';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from 'baileys';
import { ensureSecureAuthDir } from '../src/whatsapp.js';
import { safeErrorMessage } from '../src/logger.js';

const authDir = path.resolve(process.cwd(), 'auth_info_baileys');
const forceRelink = process.argv.includes('--relink') || process.argv.includes('--force');
const pairingPhoneRaw = (process.env.PAIRING_PHONE_NUMBER || '').trim();
const pairingPhone = pairingPhoneRaw ? pairingPhoneRaw.replace(/\D/g, '') : '';
const usePairingCode = pairingPhone.length >= 7;

if (pairingPhoneRaw && !usePairingCode) {
  console.error('PAIRING_PHONE_NUMBER must contain digits with country code (e.g. 94771234567).');
  process.exit(1);
}

const silentPino = pino({ level: 'silent' });
let socket = null;
let saveCredsRef = null;
let shuttingDown = false;
let pairingCodeRequested = false;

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

async function connectSocket({ isRestartAfterPairing = false } = {}) {
  await ensureSecureAuthDir(authDir);
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  saveCredsRef = saveCreds;

  if (!isRestartAfterPairing && (state.creds.registered || state.creds.me?.id)) {
    console.log('WhatsApp session is already linked in auth_info_baileys/.');
    console.log('Run "node scripts/link-whatsapp.js --relink" to start a fresh link.');
    await shutdown(0);
    return;
  }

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
    await saveCreds();
    await fs.chmod(authDir, 0o700).catch(() => {});
  });

  socket.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (usePairingCode && !pairingCodeRequested && !isRestartAfterPairing && (qr || connection === 'connecting')) {
      pairingCodeRequested = true;
      try {
        // Never write the pairing code to structured logs or files; stdout only.
        const code = await socket.requestPairingCode(pairingPhone);
        console.log('Enter this 8-digit pairing code in WhatsApp -> Linked Devices -> Link with phone number:');
        console.log(`\n  ${code}\n`);
      } catch (err) {
        console.error(`Failed to request pairing code: ${safeErrorMessage(err)}`);
        await shutdown(1);
      }
      return;
    }

    if (qr && !usePairingCode && !isRestartAfterPairing) {
      // Terminal QR only; never persisted to logs or HTTP routes.
      console.log('Scan this QR code in WhatsApp -> Linked Devices -> Link a Device:');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      await saveCreds();
      await fs.chmod(authDir, 0o700).catch(() => {});
      console.log('WhatsApp linked successfully. Auth state saved to auth_info_baileys/ (chmod 0700).');
      await shutdown(0);
    } else if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.restartRequired) {
        console.log('Pairing confirmed; restarting socket briefly to finish saving credentials...');
        if (socket) {
          socket.end(undefined);
          socket = null;
        }
        connectSocket({ isRestartAfterPairing: true }).catch(async (err) => {
          console.error(`Reconnect failed: ${safeErrorMessage(err)}`);
          await shutdown(1);
        });
        return;
      }
      if (statusCode === DisconnectReason.loggedOut) {
        console.error('WhatsApp session was logged out. Run "node scripts/link-whatsapp.js --relink" to try again.');
        await shutdown(1);
        return;
      }
      console.error(`Connection closed before linking finished (code: ${statusCode || 'unknown'}).`);
      await shutdown(1);
    }
  });
}

async function main() {
  if (forceRelink) {
    await fs.rm(authDir, { recursive: true, force: true });
    console.log('Cleared previous auth_info_baileys/ session.');
  }
  await connectSocket({ isRestartAfterPairing: false });
}

main().catch(async (err) => {
  console.error(`Link script error: ${safeErrorMessage(err)}`);
  await shutdown(1);
});
