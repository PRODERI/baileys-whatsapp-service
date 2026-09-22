import { promises as fs } from 'node:fs';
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

/**
 * The real phone number behind a message, when WhatsApp gives us one.
 *
 * Meta now addresses many contacts by LID ("linked identity",
 * `<id>@lid`) instead of their phone number, so `remoteJid` can carry an
 * opaque id that is useless as a phone number — and unusable for matching a
 * contact against the CRM. For those, `key.senderPn` carries the real phone
 * JID. When it is absent the LID digits are all we have here: Baileys 7 can
 * also answer `signalRepository.lidMapping.getPNForLID()`, but only for pairs
 * it already saw on the wire, so it is a best-effort lookup rather than
 * something to depend on. Replies must always be addressed to `remoteJid`,
 * never to this.
 */
function extractNumber(message, remoteJid) {
    if (remoteJid.endsWith('@lid') && message.key.senderPn) {
        return message.key.senderPn.split('@')[0];
    }

    return remoteJid.split('@')[0];
}

function extractText(message) {
    return (
        message.message?.conversation ||
        message.message?.extendedTextMessage?.text ||
        message.message?.imageMessage?.caption ||
        message.message?.videoMessage?.caption ||
        message.message?.documentMessage?.caption ||
        null
    );
}

/**
 * Which kind of attachment a message carries, if any.
 *
 * Attachments themselves aren't downloaded or forwarded yet — but the kind
 * has to travel, because until now a message whose only content was media
 * (a photo with no caption, an audio, a PDF) produced no text and was
 * dropped outright: no row, no lead, no trace. A customer could open a
 * conversation with a single photo and the CRM would never know.
 */
function extractMediaType(message) {
    const content = message.message ?? {};

    const kinds = {
        imageMessage: 'image',
        videoMessage: 'video',
        audioMessage: 'audio',
        documentMessage: 'document',
        stickerMessage: 'sticker',
        locationMessage: 'location',
        liveLocationMessage: 'location',
        contactMessage: 'contact',
        contactsArrayMessage: 'contact',
    };

    for (const [key, kind] of Object.entries(kinds)) {
        if (content[key]) {
            return kind;
        }
    }

    return null;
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

        // Groups, channels and broadcast lists are out of scope — this addon
        // is for 1:1 sales conversations only. Newsletters (@newsletter) are
        // WhatsApp Channels: without this they turn marketing blasts into
        // leads, which is exactly what happened with a job-posting channel.
        if (
            !remoteJid
            || remoteJid.endsWith('@g.us')
            || remoteJid.endsWith('@newsletter')
            || remoteJid.endsWith('@broadcast')
        ) {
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
        const mediaType = extractMediaType(message);

        // Only genuine non-messages are dropped now (protocol/system frames,
        // reactions, poll updates): anything a person actually sent carries
        // text, media, or both.
        if (text === null && mediaType === null) {
            logger.info({ session: state.config.id, waMessageId: message.key.id }, 'Frame sin contenido de usuario, se omite');
            continue;
        }

        await postWebhook(state.config, logger, {
            type: 'message',
            session: state.config.id,
            messageType,
            waMessageId: message.key.id,
            remoteJid,
            number: extractNumber(message, remoteJid),
            /**
             * The display name the contact set on their own WhatsApp profile.
             * Unlike the phone number it survives LID addressing, so for a
             * `@lid` contact it is usually the only human-readable thing on
             * offer. Sent as-is for every message: on `fromMe` frames it is
             * this account's own name, so the consumer decides when to trust
             * it. Self-declared and changeable — a label, not an identity.
             */
            pushName: message.pushName || null,
            text,
            mediaType,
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
 * Unlinks the device from WhatsApp's side (not just closing the local
 * socket) and wipes the persisted auth state, then immediately starts a
 * fresh session so the admin gets a new QR in the same request — for
 * switching a session to a different phone number without needing physical
 * access to unlink from the old phone first.
 */
export async function logoutSession(config, logger) {
    const state = sessionsState.get(config.id);

    if (state?.sock) {
        try {
            // Sends WhatsApp's own `remove-companion-device` request, so the
            // device slot is freed immediately instead of left as a ghost
            // linked device until it eventually expires on its own.
            await state.sock.logout();
        } catch (error) {
            // Fails if the socket is already closed/unreachable (phone
            // offline, connection already dropped) — the local credentials
            // still need wiping either way, so this doesn't block cleanup.
            logger.warn({ session: config.id, err: error }, 'logout() de Baileys falló, se limpia la sesión local igual');
        }
    }

    sessionsState.delete(config.id);

    // Wipe the persisted auth state so the next connection can't retry with
    // now-invalidated credentials — Baileys would otherwise try (and fail)
    // to resume the old session instead of offering a fresh QR.
    await fs.rm(`sessions/${config.id}`, { recursive: true, force: true });

    return startSession(config, logger);
}

/**
 * Send a message from the CRM. The returned WhatsApp message id is
 * remembered briefly so the phone-app echo of this same send (which
 * Baileys reflects back through messages.upsert) is classified as
 * `sent_api`, not `echo`.
 */
export async function sendMessage(id, to, text) {
    return deliver(id, to, { text });
}

/**
 * Send a file. WhatsApp renders each kind differently and a document is the
 * only one that keeps the original filename, so anything that isn't an
 * image/video/audio is sent as a document rather than forced into a preview.
 */
export async function sendMedia(id, to, buffer, { fileName, mimeType, caption }) {
    if (!buffer || !buffer.length) {
        throw new Error('El archivo llegó vacío');
    }

    const mimetype = mimeType || 'application/octet-stream';

    let content;

    if (mimetype.startsWith('image/')) {
        content = { image: buffer, mimetype, caption };
    } else if (mimetype.startsWith('video/')) {
        content = { video: buffer, mimetype, caption };
    } else if (mimetype.startsWith('audio/')) {
        // `ptt: false` keeps it a regular audio attachment rather than a
        // voice note, which is what a file picked from the CRM is.
        content = { audio: buffer, mimetype, ptt: false };
    } else {
        content = {
            document: buffer,
            mimetype,
            fileName: fileName || 'archivo',
            caption,
        };
    }

    return deliver(id, to, content);
}

async function deliver(id, to, content) {
    const state = sessionsState.get(id);

    if (!state || state.status !== 'connected') {
        throw new Error(`Sesión "${id}" no está conectada`);
    }

    const jid = normalizeJid(to);
    const result = await state.sock.sendMessage(jid, content);

    state.sentMessageIds.set(result.key.id, Date.now());

    return result;
}
