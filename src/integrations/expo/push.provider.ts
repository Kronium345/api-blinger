import { notConfigured } from '../provider-errors.js';

/**
 * Push notification port (Expo Push). Payloads are generic: no names, message text or other sensitive
 * content. Delivery is opt-in; tokens are revoked on logout.
 */
export interface PushMessage {
  to: string;
  title: string;
  body: string;
  /** Opaque routing data only, e.g. { kind: 'new_match' }. */
  data?: Record<string, string>;
}

export interface PushTicket {
  token: string;
  status: 'ok' | 'error';
  /** e.g. DeviceNotRegistered: the caller removes the token. */
  errorCode?: string;
}

export interface PushProvider {
  send(messages: PushMessage[]): Promise<PushTicket[]>;
}

export const disabledPushProvider: PushProvider = {
  send: () => Promise.reject(notConfigured('push')),
};
