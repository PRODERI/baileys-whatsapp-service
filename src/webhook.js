import crypto from 'node:crypto';

/**
 * Every event this service pushes to Krayin is signed the same way (HMAC-SHA256
 * over the raw JSON body, hex digest, header `X-Webhook-Signature`) so the
 * WhatsApp addon's webhook controller can verify authenticity before trusting
 * the payload — mirrors the pattern already used by the Zadarma addon.
 */
export function signPayload(rawBody, secret) {
    return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

/**
 * Posts an event to a session's Krayin webhook. Failures are logged and
 * swallowed here — losing one webhook delivery must not crash the WhatsApp
 * connection. Krayin-side reconciliation (if ever needed) is out of scope
 * for 2.1; 2.2 covers making lead-capture robust to missed webhooks.
 */
export async function postWebhook(session, logger, event) {
    const rawBody = JSON.stringify(event);
    const signature = signPayload(rawBody, session.webhookSecret);

    try {
        const response = await fetch(session.webhookUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Webhook-Signature': signature,
            },
            body: rawBody,
        });

        if (!response.ok) {
            logger.warn(
                { session: session.id, status: response.status, event: event.type },
                'Webhook a Krayin respondió con error'
            );
        }
    } catch (error) {
        logger.error({ session: session.id, err: error, event: event.type }, 'No se pudo entregar el webhook a Krayin');
    }
}
