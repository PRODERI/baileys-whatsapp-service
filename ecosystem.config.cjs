/**
 * PM2 process definition.
 *
 * `.cjs` and not `.js` on purpose: package.json declares `"type": "module"`,
 * so a plain `.js` file here is parsed as ESM and PM2 — which loads this with
 * `require()` — fails on it.
 */
module.exports = {
    apps: [
        {
            name: 'baileys-whatsapp',
            script: 'src/index.js',
            cwd: __dirname,

            /**
             * One instance, fork mode, and this is not tunable.
             *
             * A WhatsApp session is stateful: it holds an open socket and
             * owns the credentials in `sessions/<id>/`. Two processes
             * sharing them fight over the same connection, and WhatsApp
             * responds by dropping the link — in the worst case logging the
             * number out, which means scanning a QR again on the team's
             * phone. Cluster mode would do exactly that.
             */
            instances: 1,
            exec_mode: 'fork',

            autorestart: true,
            max_restarts: 10,
            restart_delay: 5000,

            /**
             * Baileys grows over long-lived sessions. A restart is cheap —
             * credentials live on disk, so it reconnects on its own without
             * a new QR — while an out-of-memory kill is not.
             */
            max_memory_restart: '500M',

            env: {
                NODE_ENV: 'production',

                /**
                 * Loopback only: this API speaks plain HTTP, so binding it
                 * to every interface would put the API key and the message
                 * bodies in clear text on the network. Krayin runs on this
                 * same server and reaches it here. If it ever moves to
                 * another machine, put a TLS terminator in front rather than
                 * opening this up.
                 */
                HOST: '127.0.0.1',
                PORT: 3300,
                LOG_LEVEL: 'info',
            },

            time: true,
            merge_logs: true,
            error_file: 'logs/pm2-error.log',
            out_file: 'logs/pm2-out.log',
        },
    ],
};
