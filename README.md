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

**Todas** las rutas `/sessions*` requieren el header `X-Api-Key` con el
`apiKey` configurado para esa sesión en `config/sessions.json`. La sesión de
PRODERI no puede leer ni operar la de ACOFICUM ni viceversa, y `GET /sessions`
devuelve únicamente la sesión de quien llama.

> Esto último fue un agujero real: el middleware colgaba de `/sessions/:id`,
> así que `GET /sessions` caía fuera y devolvía el resumen de todas las
> sesiones **incluyendo `qr`**. Cualquiera con acceso al puerto podía escanear
> ese código mientras una sesión esperaba vinculación y quedar enganchado a la
> cuenta de WhatsApp del negocio.

La comparación de la API key es de tiempo constante (`crypto.timingSafeEqual`).

## Red y despliegue

El servicio escucha en **`127.0.0.1` por defecto**: habla HTTP plano, así que
en una red compartida la API key y los mensajes viajarían en claro. Si Krayin
corre en otra máquina, poné `HOST=0.0.0.0` **detrás de un terminador TLS**
(nginx/Caddy), nunca expuesto directo.

### Supervisión con PM2

Si el proceso muere, la línea de ventas queda muda. Krayin avisa por mail
cuando detecta la desconexión, pero **solo si el microservicio llegó a
reportarla** — si el proceso se cae de golpe no avisa nadie, así que la
supervisión no es opcional.

El repo trae `ecosystem.config.cjs` listo:

```bash
mkdir -p logs
pm2 start ecosystem.config.cjs
pm2 save        # recuerda los procesos activos
pm2 startup     # imprime un comando con sudo: ejecutalo para que arranque al bootear
```

Comandos del día a día:

```bash
pm2 logs baileys-whatsapp     # ver la salida en vivo
pm2 restart baileys-whatsapp  # aplicar cambios de config/sessions.json
pm2 status
```

> **Es `.cjs`, no `.js`**, porque `package.json` declara `"type": "module"` y
> PM2 carga este archivo con `require()`. Un `ecosystem.config.js` acá falla.

> **Una sola instancia, en modo fork, y eso no se toca.** Una sesión de
> WhatsApp es *stateful*: mantiene un socket abierto y es dueña de las
> credenciales en `sessions/<id>/`. Dos procesos compartiéndolas se pelean por
> la misma conexión y WhatsApp corta el vínculo — en el peor caso desloguea el
> número y hay que volver a escanear el QR desde el celular del equipo. El modo
> cluster haría exactamente eso.

## Endpoints

- `GET /sessions` — resumen de **la sesión de quien llama** (requiere API key).
- `GET /sessions/:id/status` — `{ id, label, status, number, updatedAt }`.
  `status` es uno de `connecting | qr | connected | disconnected`.
- `GET /sessions/:id/qr` — `{ qr: "data:image/png;base64,..." }` cuando
  `status === 'qr'`; `409` en cualquier otro estado.
- `POST /sessions/:id/reconnect` — reinicia la sesión (fuerza un nuevo QR si
  las credenciales fueron invalidadas).
- `POST /sessions/:id/send` — body `{ "to": "5493511234567", "message": "..." }`,
  devuelve `{ "waMessageId": "..." }`. `to` acepta un número plano (se le
  agrega `@s.whatsapp.net`) o un JID completo.
- `POST /sessions/:id/send-media` — los **bytes crudos del archivo como body**
  y la metadata en query string: `to`, `fileName`, `mimeType`, `caption`.
  Devuelve `{ "waMessageId": "..." }`. Límite 20MB.
  Body crudo en vez de multipart (evita sumar `multer`) o base64 (que infla
  cada subida un 33%). El mimetype decide el tipo de mensaje de WhatsApp:
  `image`/`video` con caption, `audio` como adjunto (`ptt:false`, no nota de
  voz) y todo lo demás como `document`, el único que conserva el nombre del
  archivo.

> **Importante sobre `to`**: mandá siempre el JID guardado, no un número
> reconstruido. WhatsApp direcciona muchos contactos por `@lid`, donde los
> dígitos son un id interno; `<dígitos>@s.whatsapp.net` no le llega a nadie
> y Baileys igual devuelve un `waMessageId`, así que parece que funcionó.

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
  "pushName": "Daniela Restrepo",
  "text": "Hola, quiero información",
  "mediaType": "image | video | audio | document | sticker | location | contact | null",
  "timestamp": 1758100000
}
```

- `pushName` — el nombre que el contacto puso en **su propio** perfil de
  WhatsApp, o `null`. Sobrevive al direccionamiento por LID, así que para un
  contacto `@lid` suele ser lo único legible que hay. Ojo: se manda en todos
  los mensajes, y en los `fromMe` (`sent_api`/`echo`) el nombre es el de
  **esta** cuenta, no el del cliente — el consumidor decide cuándo confiarlo.
  Es auto-declarado y puede cambiar: es una etiqueta, no una identidad.
- `mediaType` — tipo del adjunto cuando el mensaje trae uno. El archivo
  todavía no se descarga (ver pendiente de adjuntos entrantes).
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
