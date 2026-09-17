# Baileys WhatsApp Service

Microservicio Node.js multi-sesión que reemplaza a Whatcrm. Cada sesión = un
número de WhatsApp = una instalación de Krayin (PRODERI o ACOFICUM). Ver
`docs/whatsapp-addon.md` en el repo `laravel-crm` para el contexto completo
del proyecto (Fase 2).

## Setup

```bash
npm install
cp .env.example .env
cp config/sessions.example.json config/sessions.json
# completar webhookUrl / webhookSecret / apiKey por sesión en config/sessions.json
npm start
```

Al arrancar sin auth guardado, cada sesión queda en estado `qr` — pedí el QR
con `GET /sessions/:id/qr` y escaneá desde WhatsApp Business en el celular del
equipo correspondiente.

## Autenticación

Todas las rutas `/sessions/:id/*` requieren el header `X-Api-Key` con el
`apiKey` configurado para esa sesión en `config/sessions.json`. La sesión de
PRODERI no puede leer ni operar la de ACOFICUM ni viceversa.

## Endpoints

- `GET /sessions` — resumen de todas las sesiones configuradas.
- `GET /sessions/:id/status` — `{ id, label, status, number, updatedAt }`.
  `status` es uno de `connecting | qr | connected | disconnected`.
- `GET /sessions/:id/qr` — `{ qr: "data:image/png;base64,..." }` cuando
  `status === 'qr'`; `409` en cualquier otro estado.
- `POST /sessions/:id/reconnect` — reinicia la sesión (fuerza un nuevo QR si
  las credenciales fueron invalidadas).
- `POST /sessions/:id/send` — body `{ "to": "5493511234567", "message": "..." }`,
  devuelve `{ "waMessageId": "..." }`. `to` acepta un número plano (se le
  agrega `@s.whatsapp.net`) o un JID completo.

## Webhook hacia Krayin

Cada evento se hace `POST` a la `webhookUrl` de la sesión como JSON, firmado
con `HMAC-SHA256(rawBody, webhookSecret)` en hex, en el header
`X-Webhook-Signature`. El addon `Addons\WhatsApp` de Krayin debe verificar esa
firma antes de procesar (mismo patrón que el webhook de Zadarma).

### `type: "message"`

```json
{
  "type": "message",
  "session": "acoficum",
  "messageType": "received | sent_api | echo",
  "waMessageId": "3EB0...",
  "remoteJid": "5493511234567@s.whatsapp.net",
  "number": "5493511234567",
  "text": "Hola, quiero información",
  "timestamp": 1758100000
}
```

- `received` — mensaje entrante real de un cliente.
- `sent_api` — enviado desde el CRM vía `POST /sessions/:id/send`.
- `echo` — enviado desde la app del celular directamente (reflejado por
  Baileys), solo para historial — **nunca** tratar como entrante real ni
  disparar automatizaciones sobre él.

### `type: "session.connected"` / `type: "session.disconnected"`

```json
{ "type": "session.connected", "session": "acoficum", "number": "5493511234567" }
{ "type": "session.disconnected", "session": "acoficum", "loggedOut": false }
```

`loggedOut: true` significa que el número fue desvinculado desde el celular —
Krayin debería mostrar "reconectar" con un QR nuevo, no reintentar solo.

## Persistencia

El estado de autenticación de cada sesión vive en `sessions/<id>/`
(gitignored). Borrar esa carpeta fuerza un nuevo pairing por QR para esa
sesión únicamente — no afecta a la otra.
