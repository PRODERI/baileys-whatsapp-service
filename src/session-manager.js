import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import { postWebhook } from './webhook.js';

/**
 * One session = one WhatsApp number = one Krayin installation (PRODERI or
 * ACOFICUM). Auth state persists in `sessions/<id>/` (gitignored) so a
 * restart of this service doesn't force a re-scan of the QR.
 */
const sessionsState = new Map();

/** How long a message id sent via /send is remembered to tell it apart
 * from the phone-app echo of that same message (Baileys reflects our own
 * sends back through messages.upsert with fromMe: true either way). */
const SENT_ID_TTL_MS = 5 * 60 * 1000;

function normalizeJid(to) {
    if (to.includes('@')) {
        return to;
    }

    const digitsOnly = to.replace(/\D+/g, '');

    return `${digitsOnly}@s.whatsapp.net`;
}

function extractText(message) {
    return (
        message.message?.conversation ||
        message.message?.extendedTextMessage?.text ||
        message.message?.imageMessage?.caption ||
        message.message?.videoMessage?.caption ||
        null
    );
}

function pruneExpiredSentIds(state) {
    const cutoff = Date.now() - SENT_ID_TTL_MS;

    for (const [id, sentAt] of state.sentMessageIds) {
        if (sentAt < cutoff) {
            state.sentMessageIds.delete(id);
        }
    }
}

export function getSessionState(id) {
    return sessionsState.get(id);
}

export function getSessionSummary(id) {
    const state = sessionsState.get(id);

    if (!state) {
        return null;
    }

    return {
        id: state.config.id,
        label: state.config.label,
        status: state.status,
        number: state.number,
        qr: state.status === 'qr' ? state.qrDataUrl : null,
        updatedAt: state.updatedAt,
    };
}

export function listSessionSummaries() {
    return Array.from(sessionsState.keys()).map((id) => getSessionSummary(id));
}

async function handleIncomingMessages(state, logger, messages) {
    for (const message of messages) {
        const remoteJid = message.key.remoteJid;

        // Groups and status broadcasts are out of scope — this addon is for
        // 1:1 sales conversations only.
        if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') {
            continue;
        }

        pruneExpiredSentIds(state);

        let messageType;

        if (message.key.fromMe) {
            if (state.sentMessageIds.has(message.key.id)) {
                messageType = 'sent_api';
                state.sentMessageIds.delete(message.key.id);
            } else {
                messageType = 'echo';
            }
        } else {
            messageType = 'received';
        }

        const text = extractText(message);

        if (text === null) {
            logger.info({ session: state.config.id, waMessageId: message.key.id }, 'Mensaje con contenido no soportado, se omite');
            continue;
        }

        await postWebhook(state.config, logger, {
            type: 'message',
            session: state.config.id,
            messageType,
            waMessageId: message.key.id,
            remoteJid,
            number: remoteJid.split('@')[0],
            text,
            timestamp: Number(message.messageTimestamp) || Math.floor(Date.now() / 1000),
        });
    }
}

export async function startSession(config, logger) {
    const existing = sessionsState.get(config.id);

    if (existing?.sock) {
        existing.sock.end(undefined);
    }

    const { state: authState, saveCreds } = await useMultiFileAuthState(`sessions/${config.id}`);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: authState,
        logger: logger.child({ session: config.id }),
        printQRInTerminal: false,
    });

    const state = existing || {
        config,
        sentMessageIds: new Map(),
    };

    state.sock = sock;
    state.status = 'connecting';
    state.qrDataUrl = null;
    state.updatedAt = new Date().toISOString();

    sessionsState.set(config.id, state);

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            state.qrDataUrl = await QRCode.toDataURL(qr);
            state.status = 'qr';
            state.updatedAt = new Date().toISOString();
            logger.info({ session: config.id }, 'QR generado, esperando escaneo');
        }

        if (connection === 'open') {
            state.status = 'connected';
            state.number = sock.user?.id?.split(':')[0] || null;
            state.qrDataUrl = null;
            state.updatedAt = new Date().toISOString();

            logger.info({ session: config.id, number: state.number }, 'Sesión conectada');

            await postWebhook(config, logger, {
                type: 'session.connected',
                session: config.id,
                number: state.number,
            });
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const loggedOut = statusCode === DisconnectReason.loggedOut;

            state.status = 'disconnected';
            state.updatedAt = new Date().toISOString();

            logger.warn({ session: config.id, statusCode, loggedOut }, 'Sesión desconectada');

            await postWebhook(config, logger, {
                type: 'session.disconnected',
                session: config.id,
                loggedOut,
            });

            if (loggedOut) {
                // Credentials were invalidated (unlinked from the phone) —
                // don't auto-retry with stale auth, wait for a manual
                // reconnect (which will start a fresh QR pairing).
                return;
            }

            startSession(config, logger).catch((error) => {
                logger.error({ session: config.id, err: error }, 'Falló el reintento de conexión automático');
            });
        }
    });

    sock.ev.on('messages.upsert', ({ messages, type }) => {
        if (type !== 'notify') {
            return;
        }

        handleIncomingMessages(state, logger, messages).catch((error) => {
            logger.error({ session: config.id, err: error }, 'Falló el procesamiento de mensajes entrantes');
        });
    });

    return state;
}

export async function startAllSessions(sessionConfigs, logger) {
    for (const config of sessionConfigs) {
        await startSession(config, logger);
    }
}

/**
 * Send a message from the CRM. The returned WhatsApp message id is
 * remembered briefly so the phone-app echo of this same send (which
 * Baileys reflects back through messages.upsert) is classified as
 * `sent_api`, not `echo`.
 */
export async function sendMessage(id, to, text) {
    const state = sessionsState.get(id);

    if (!state || state.status !== 'connected') {
        throw new Error(`Sesión "${id}" no está conectada`);
    }

    const jid = normalizeJid(to);
    const result = await state.sock.sendMessage(jid, { text });

    state.sentMessageIds.set(result.key.id, Date.now());

    return result;
}
