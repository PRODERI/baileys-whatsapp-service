import express from 'express';
import { findSessionConfig } from './config.js';
import { getSessionSummary, listSessionSummaries, sendMessage, startSession } from './session-manager.js';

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

        if (req.header('X-Api-Key') !== config.apiKey) {
            return res.status(401).json({ error: 'API key inválida' });
        }

        req.sessionConfig = config;
        next();
    });

    router.get('/sessions', (req, res) => {
        res.json({ sessions: listSessionSummaries() });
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

    return router;
}
