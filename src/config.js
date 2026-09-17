import fs from 'node:fs';
import 'dotenv/config';

const configPath = process.env.SESSIONS_CONFIG_PATH || './config/sessions.json';

if (!fs.existsSync(configPath)) {
    throw new Error(
        `No se encontró ${configPath}. Copiá config/sessions.example.json a config/sessions.json ` +
        'y completá webhookUrl/webhookSecret/apiKey por sesión (PRODERI, ACOFICUM).'
    );
}

const sessions = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

const ids = new Set();
for (const session of sessions) {
    for (const field of ['id', 'webhookUrl', 'webhookSecret', 'apiKey']) {
        if (!session[field]) {
            throw new Error(`Sesión inválida en ${configPath}: falta "${field}" (id: ${session.id || '?'})`);
        }
    }
    if (ids.has(session.id)) {
        throw new Error(`Sesión duplicada en ${configPath}: "${session.id}"`);
    }
    ids.add(session.id);
}

export const port = Number(process.env.PORT || 3300);
export const host = process.env.HOST || '127.0.0.1';
export const logLevel = process.env.LOG_LEVEL || 'info';
export const sessionConfigs = sessions;

export function findSessionConfig(id) {
    return sessionConfigs.find((session) => session.id === id);
}
