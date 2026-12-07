import { notConfigured } from '../provider-errors.js';

/**
 * Push notification port (Expo Push, plan 15). Payloads are generic: fixed text, no names, message
 * text or other sensitive content. Delivery is opt-in; tokens are removed on opt-out and sign-out.
 */
export interface PushMessage {
  to: string;
  title: string;
  body: string;
  /** Android notification channel. */
  channelId?: string;
  /** Opaque routing data only, e.g. { kind: 'match', matchId }. */
  data?: Record<string, string>;
}

export interface PushTicket {
  token: string;
  status: 'ok' | 'error';
  /** e.g. DeviceNotRegistered: the caller removes the token. */
  errorCode?: string;
  /** Expo's receipt id, checked later for delivery errors. */
  receiptId?: string;
}

export interface PushReceipt {
  id: string;
  status: 'ok' | 'error';
  errorCode?: string;
}

export interface PushProvider {
  send(messages: PushMessage[]): Promise<PushTicket[]>;
  receipts(ids: string[]): Promise<PushReceipt[]>;
}

export const disabledPushProvider: PushProvider = {
  send: () => Promise.reject(notConfigured('push')),
  receipts: () => Promise.reject(notConfigured('push')),
};
