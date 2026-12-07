import { Expo, type ExpoPushMessage } from 'expo-server-sdk';
import type { PushProvider, PushReceipt, PushTicket } from './push.provider.js';

/** Expo Push Service (FCM and APNs behind it). `accessToken` only if push security is on in Expo. */
export function createExpoPushProvider(options: { accessToken?: string }): PushProvider {
  const expo = new Expo(options.accessToken ? { accessToken: options.accessToken } : {});
  return {
    async send(messages) {
      const tickets: PushTicket[] = [];
      const valid = messages.filter((m) => {
        if (Expo.isExpoPushToken(m.to)) return true;
        tickets.push({ token: m.to, status: 'error', errorCode: 'DeviceNotRegistered' });
        return false;
      });
      const expoMessages: ExpoPushMessage[] = valid.map((m) => ({
        to: m.to,
        title: m.title,
        body: m.body,
        data: m.data,
        channelId: m.channelId,
        sound: 'default',
        priority: 'high',
      }));
      const chunks = expo.chunkPushNotifications(expoMessages);
      let offset = 0;
      for (const chunk of chunks) {
        const answers = await expo.sendPushNotificationsAsync(chunk);
        answers.forEach((answer, i) => {
          const token = valid[offset + i]?.to ?? '';
          tickets.push(
            answer.status === 'ok'
              ? { token, status: 'ok', receiptId: answer.id }
              : { token, status: 'error', errorCode: answer.details?.error ?? 'Unknown' },
          );
        });
        offset += chunk.length;
      }
      return tickets;
    },
    async receipts(ids) {
      const out: PushReceipt[] = [];
      for (const chunk of expo.chunkPushNotificationReceiptIds(ids)) {
        const map = await expo.getPushNotificationReceiptsAsync(chunk);
        for (const [id, receipt] of Object.entries(map)) {
          out.push(
            receipt.status === 'ok'
              ? { id, status: 'ok' }
              : { id, status: 'error', errorCode: receipt.details?.error ?? 'Unknown' },
          );
        }
      }
      return out;
    },
  };
}
