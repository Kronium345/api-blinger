import type { PushMessage, PushProvider } from './push.provider.js';

/** Records messages instead of sending them. Tokens listed in `unregistered` answer DeviceNotRegistered. */
export function createMockPushProvider() {
  const sent: PushMessage[] = [];
  const unregistered = new Set<string>();
  const provider: PushProvider & { readonly sent: PushMessage[]; readonly unregistered: Set<string> } = {
    sent,
    unregistered,
    send(messages) {
      sent.push(...messages);
      return Promise.resolve(
        messages.map((message) =>
          unregistered.has(message.to)
            ? { token: message.to, status: 'error' as const, errorCode: 'DeviceNotRegistered' }
            : { token: message.to, status: 'ok' as const },
        ),
      );
    },
    receipts(ids) {
      return Promise.resolve(ids.map((id) => ({ id, status: 'ok' as const })));
    },
  };
  return provider;
}
