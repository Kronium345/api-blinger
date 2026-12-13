import { createHmac, timingSafeEqual } from 'node:crypto';
import { ProviderError } from '../provider-errors.js';
import type { AgeCheckDecision, AgeCheckProvider } from './age-check.provider.js';

/**
 * Didit over HTTP (docs.didit.me, read 2026-12-11): `POST /v3/session/`, `GET /v3/session/{id}/decision/`,
 * `DELETE /v3/session/{id}/delete/`, auth header `x-api-key`. Webhooks: `X-Signature` is a hex
 * HMAC-SHA256 of the raw body with the destination's secret; `X-Timestamp` must be within 300 s.
 * Errors never carry response bodies (they may hold personal data).
 */
export interface DiditOptions {
  apiKey: string;
  webhookSecret: string;
  workflowId: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const WEBHOOK_MAX_SKEW_S = 300;

export function createDiditProvider(options: DiditOptions): AgeCheckProvider {
  const baseUrl = (options.baseUrl ?? 'https://verification.didit.me').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;

  async function call(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          'x-api-key': options.apiKey,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ProviderError('didit', 'unavailable', 'Didit request failed or timed out');
    }
    if (response.status === 401 || response.status === 403)
      throw new ProviderError('didit', 'rejected', `Didit rejected the API key (${response.status})`, false);
    if (response.status === 429 || response.status >= 500)
      throw new ProviderError('didit', 'unavailable', `Didit responded ${response.status}`);
    const text = await response.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        throw new ProviderError('didit', 'invalid_response', 'Didit sent a response that is not JSON');
      }
    }
    return { status: response.status, json };
  }

  return {
    name: 'didit',

    async createSession({ ref }) {
      const { status, json } = await call('POST', '/v3/session/', {
        workflow_id: options.workflowId,
        vendor_data: ref,
        language: 'en',
      });
      const body = json as { session_id?: unknown; session_token?: unknown } | null;
      if (status !== 200 && status !== 201)
        throw new ProviderError(
          'didit',
          'rejected',
          `Didit refused the session (${status}${refusalReason(json)})`,
          false,
        );
      if (typeof body?.session_id !== 'string' || typeof body.session_token !== 'string')
        throw new ProviderError('didit', 'invalid_response', 'Didit session response is missing fields');
      return { sessionId: body.session_id, sessionToken: body.session_token };
    },

    async getDecision(sessionId) {
      const { status, json } = await call('GET', `/v3/session/${encodeURIComponent(sessionId)}/decision/`);
      if (status === 404) return null;
      if (status !== 200)
        throw new ProviderError('didit', 'rejected', `Didit decision read failed (${status})`);
      return parseDecision(json);
    },

    async deleteSession(sessionId) {
      const { status } = await call('DELETE', `/v3/session/${encodeURIComponent(sessionId)}/delete/`, {
        deletion_instruction: 'privacy_erasure',
        retain_face_embeddings: false,
      });
      if (status === 404 || (status >= 200 && status < 300)) return;
      throw new ProviderError('didit', 'rejected', `Didit could not delete the session (${status})`);
    },

    verifyWebhook(rawBody, header, now) {
      const timestamp = Number(header('x-timestamp'));
      if (!Number.isFinite(timestamp) || Math.abs(now.getTime() / 1000 - timestamp) > WEBHOOK_MAX_SKEW_S)
        return null;
      const expected = createHmac('sha256', options.webhookSecret).update(rawBody).digest();
      const signatures = [header('x-signature'), header('x-signature-previous')];
      const valid = signatures.some((sig) => {
        if (!sig || !/^[0-9a-f]{64}$/i.test(sig)) return false;
        return timingSafeEqual(Buffer.from(sig, 'hex'), expected);
      });
      if (!valid) return null;
      try {
        const body = JSON.parse(rawBody.toString('utf8')) as { session_id?: unknown };
        return typeof body.session_id === 'string' ? { sessionId: body.session_id } : null;
      } catch {
        return null;
      }
    },
  };
}

/** Reads only the status and the ID's date of birth (`id_verifications[].date_of_birth`, YYYY-MM-DD). */
export function parseDecision(json: unknown): AgeCheckDecision {
  const body = json as { status?: unknown; id_verifications?: unknown } | null;
  if (typeof body?.status !== 'string')
    throw new ProviderError('didit', 'invalid_response', 'Didit decision has no status');
  let documentBirthDate: string | null = null;
  if (Array.isArray(body.id_verifications)) {
    for (const item of body.id_verifications as ({ date_of_birth?: unknown } | null)[]) {
      const dob = item?.date_of_birth;
      if (typeof dob === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dob)) {
        documentBirthDate = dob;
        break;
      }
    }
  }
  return { status: body.status, documentBirthDate };
}

/**
 * Didit's own validation message for a refused session, e.g. `workflow_id: Invalid workflow_id.` or the
 * out-of-credits `detail`. Our request carries only the workflow id, an opaque reference and the language,
 * so the message holds no personal data. Field names and Didit's text only, capped.
 */
export function refusalReason(json: unknown): string {
  if (!json || typeof json !== 'object') return '';
  const parts = Object.entries(json as Record<string, unknown>).map(([field, value]) => {
    const text = Array.isArray(value) ? value.filter((v) => typeof v === 'string').join(' ') : value;
    return typeof text === 'string' ? `${field}: ${text}` : field;
  });
  const reason = parts.join('; ').slice(0, 300);
  return reason ? `: ${reason}` : '';
}
