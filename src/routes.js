import crypto from 'node:crypto';
import express from 'express';
import { findSessionConfig, sessionConfigs } from './config.js';
import { getSessionSummary, logoutSession, sendMedia, sendMessage, startSession } from './session-manager.js';

/**
 * Constant-time comparison: `!==` returns as soon as two bytes differ, which
 * leaks how much of a guessed key was correct. Lengths are compared first
 * because timingSafeEqual throws on mismatched buffers.
 */
function matchesApiKey(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') {
        return false;
    }

    const a = Buffer.from(provided);
    const b = Buffer.from(expected);

    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function buildRouter(logger) {
    const router = express.Router();

    /**
     * Every session-scoped route is authenticated with that session's own
     * `apiKey` (header `X-Api-Key`) — PRODERI's key can't touch ACOFICUM's
     * session and vice versa, matching the "aislamiento real de datos entre
     * dos negocios" decision from the project's install-separation.
     */
    router.use('/sessions/:id', (req, res, next) => {
        const config = findSessionConfig(req.params.id);

        if (!config) {
            return res.status(404).json({ error: 'Sesión desconocida' });
        }

        if (!matchesApiKey(req.header('X-Api-Key'), config.apiKey)) {
            return res.status(401).json({ error: 'API key inválida' });
        }

        req.sessionConfig = config;
        next();
    });

    /**
     * Authenticated, and scoped to the caller's own session.
     *
     * This used to be open: the middleware above only guards
     * `/sessions/:id`, so `/sessions` fell through it and returned every
     * session's summary — including `qr`, the pairing code. Anyone able to
     * reach this port while a session was waiting to be linked could scan
     * that code and attach their own device to the business WhatsApp
     * account, then read and send everything. It also exposed the connected
     * phone numbers of both companies to each other.
     */
    router.get('/sessions', (req, res) => {
        const provided = req.header('X-Api-Key');

        const visible = sessionConfigs
            .filter((config) => matchesApiKey(provided, config.apiKey))
            .map((config) => getSessionSummary(config.id))
            .filter(Boolean);

        if (!visible.length) {
            return res.status(401).json({ error: 'API key inválida' });
        }

        res.json({ sessions: visible });
    });

    router.get('/sessions/:id/status', (req, res) => {
        res.json(getSessionSummary(req.params.id));
    });

    router.get('/sessions/:id/qr', (req, res) => {
        const summary = getSessionSummary(req.params.id);

        if (summary.status !== 'qr' || !summary.qr) {
            return res.status(409).json({ error: 'No hay un QR pendiente para esta sesión', status: summary.status });
        }

        res.json({ qr: summary.qr });
    });

    router.post('/sessions/:id/reconnect', async (req, res) => {
        try {
            await startSession(req.sessionConfig, logger);

            res.json(getSessionSummary(req.params.id));
        } catch (error) {
            logger.error({ session: req.params.id, err: error }, 'Falló el reconnect manual');

            res.status(500).json({ error: 'No se pudo reiniciar la sesión' });
        }
    });

    /**
     * Unlinks the current phone number (real WhatsApp-side logout, not just
     * a local reconnect) and starts a fresh, empty session — for connecting
     * a different number without needing the old phone in hand to unlink it
     * first.
     */
    router.post('/sessions/:id/logout', async (req, res) => {
        try {
            await logoutSession(req.sessionConfig, logger);

            res.json(getSessionSummary(req.params.id));
        } catch (error) {
            logger.error({ session: req.params.id, err: error }, 'Falló el logout manual');

            res.status(500).json({ error: 'No se pudo desconectar la sesión' });
        }
    });

    router.post('/sessions/:id/send', express.json(), async (req, res) => {
        const { to, message } = req.body || {};

        if (!to || !message) {
            return res.status(422).json({ error: '"to" y "message" son requeridos' });
        }

        try {
            const result = await sendMessage(req.params.id, to, message);

            res.json({ waMessageId: result.key.id });
        } catch (error) {
            logger.warn({ session: req.params.id, err: error }, 'Falló el envío de mensaje');

            res.status(422).json({ error: error.message });
        }
    });

    /**
     * Raw body rather than multipart or base64: multipart would pull in
     * another dependency (npm installs are awkward on the client's hardened
     * setup) and base64 inflates every upload by a third. Metadata travels
     * in the query string, the bytes are the body.
     */
    router.post('/sessions/:id/send-media', express.raw({ type: '*/*', limit: '20mb' }), async (req, res) => {
        const { to, fileName, mimeType, caption } = req.query || {};

        if (!to) {
            return res.status(422).json({ error: '"to" es requerido' });
        }

        try {
            const result = await sendMedia(req.params.id, to, req.body, { fileName, mimeType, caption });

            res.json({ waMessageId: result.key.id });
        } catch (error) {
            logger.warn({ session: req.params.id, err: error }, 'Falló el envío de adjunto');

            res.status(422).json({ error: error.message });
        }
    });

    return router;
}
