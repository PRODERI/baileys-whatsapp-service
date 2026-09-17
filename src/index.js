import express from 'express';
import pino from 'pino';
import { port, logLevel, sessionConfigs } from './config.js';
import { startAllSessions } from './session-manager.js';
import { buildRouter } from './routes.js';

const logger = pino({ level: logLevel });

const app = express();
app.use(buildRouter(logger));

app.get('/health', (req, res) => res.json({ ok: true }));

async function main() {
    await startAllSessions(sessionConfigs, logger);

    app.listen(port, () => {
        logger.info({ port, sessions: sessionConfigs.map((s) => s.id) }, 'Baileys WhatsApp service arriba');
    });
}

main().catch((error) => {
    logger.error({ err: error }, 'No se pudo iniciar el servicio');
    process.exit(1);
});
