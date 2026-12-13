import { notConfigured } from '../provider-errors.js';

/**
 * Age-check provider port (plan 22). Single owner of Didit access: nothing else calls Didit. Blinger sends
 * only an opaque reference (`vendor_data`), never a user id, name, email or birth date, and reads back only
 * the session status and the date of birth on the ID. Images never reach api-blinger.
 */
export interface AgeCheckSession {
  sessionId: string;
  /** Passed to the app's SDK to open the check. */
  sessionToken: string;
}

export interface AgeCheckDecision {
  /** Didit's case-sensitive status, e.g. "Approved", "Declined", "In Review". */
  status: string;
  /** YYYY-MM-DD from the ID document, when the check read one. */
  documentBirthDate: string | null;
}

export interface WebhookNotice {
  sessionId: string;
}

export interface AgeCheckProvider {
  readonly name: 'didit' | 'mock' | 'disabled';
  createSession(input: { ref: string }): Promise<AgeCheckSession>;
  /** Null when the provider no longer has the session. */
  getDecision(sessionId: string): Promise<AgeCheckDecision | null>;
  /** Permanently deletes the provider's copy (images, data). Missing sessions count as deleted. */
  deleteSession(sessionId: string): Promise<void>;
  /**
   * Checks a webhook's signature and freshness against the raw body. Returns only the session id: the
   * decision itself is always re-read with `getDecision`, never taken from the body.
   */
  verifyWebhook(
    rawBody: Buffer,
    headers: (name: string) => string | undefined,
    now: Date,
  ): WebhookNotice | null;
}

export const disabledAgeCheckProvider: AgeCheckProvider = {
  name: 'disabled',
  createSession: () => Promise.reject(notConfigured('didit')),
  getDecision: () => Promise.reject(notConfigured('didit')),
  deleteSession: () => Promise.reject(notConfigured('didit')),
  verifyWebhook: () => null,
};
