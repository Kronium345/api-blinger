import type { PushMessage, PushProvider } from './push.provider.js';

/** Records messages instead of sending them. */
export function createMockPushProvider() {
  const sent: PushMessage[] = [];
  const provider: PushProvider & { readonly sent: readonly PushMessage[] } = {
    sent,
    send(messages) {
      sent.push(...messages);
      return Promise.resolve(messages.map((message) => ({ token: message.to, status: 'ok' as const })));
    },
  };
  return provider;
}
