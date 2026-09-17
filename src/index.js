import express from 'express';
import pino from 'pino';
import { port, host, logLevel, sessionConfigs } from './config.js';
import { startAllSessions } from './session-manager.js';
import { buildRouter } from './routes.js';

const logger = pino({ level: logLevel });

const app = express();
app.use(buildRouter(logger));

app.get('/health', (req, res) => res.json({ ok: true }));

async function main() {
    await startAllSessions(sessionConfigs, logger);

    /**
     * Bound to localhost by default rather than every interface: this API
     * speaks plain HTTP, so on a shared network the API key and the message
     * bodies would travel in clear text to anyone listening. Set HOST
     * explicitly (behind a TLS terminator) when Krayin runs on another
     * machine.
     */
    app.listen(port, host, () => {
        logger.info({ host, port, sessions: sessionConfigs.map((s) => s.id) }, 'Baileys WhatsApp service arriba');
    });
}

main().catch((error) => {
    logger.error({ err: error }, 'No se pudo iniciar el servicio');
    process.exit(1);
});
