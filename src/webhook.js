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

const MAX_ATTEMPTS = 4;
const TIMEOUT_MS = 15000;
const BACKOFF_MS = [1000, 5000, 15000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A 4xx other than 429 means Krayin rejected the payload itself (bad
 * signature, addon disabled). Retrying that produces the same answer, so
 * only transient failures are worth another attempt.
 */
function isRetryable(status) {
    return status === 429 || status >= 500;
}

/**
 * Posts an event to a session's Krayin webhook, retrying transient failures
 * with backoff. Failures are ultimately logged and swallowed — losing a
 * delivery must not crash the WhatsApp connection.
 *
 * Retries matter more here than they look: a webhook is the *only* delivery
 * of an inbound message. Dropping one on a brief CRM restart means that
 * message, and any Lead it would have created, is gone for good — there is
 * no reconciliation pass. The timeout exists for the same reason: without
 * it a hung CRM would block this call indefinitely, and callers await it in
 * a loop over a batch of messages, stalling the ones behind it.
 */
export async function postWebhook(session, logger, event) {
    const rawBody = JSON.stringify(event);
    const signature = signPayload(rawBody, session.webhookSecret);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const lastAttempt = attempt === MAX_ATTEMPTS;

        try {
            const response = await fetch(session.webhookUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Webhook-Signature': signature,
                },
                body: rawBody,
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });

            if (response.ok) {
                return true;
            }

            if (!isRetryable(response.status) || lastAttempt) {
                logger.warn(
                    { session: session.id, status: response.status, event: event.type, attempt },
                    'Webhook a Krayin respondió con error, se descarta'
                );

                return false;
            }

            logger.warn(
                { session: session.id, status: response.status, event: event.type, attempt },
                'Webhook a Krayin falló, reintentando'
            );
        } catch (error) {
            if (lastAttempt) {
                logger.error(
                    { session: session.id, err: error, event: event.type, attempt },
                    'No se pudo entregar el webhook a Krayin, se descarta'
                );

                return false;
            }

            logger.warn(
                { session: session.id, err: error, event: event.type, attempt },
                'No se pudo entregar el webhook a Krayin, reintentando'
            );
        }

        await sleep(BACKOFF_MS[attempt - 1]);
    }

    return false;
}
