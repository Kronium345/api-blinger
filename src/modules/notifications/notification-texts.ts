/**
 * The only notification texts api-blinger ever sends (plan 15). Fixed and nameless: never names,
 * photos, message text, moderation categories or counts. Tests assert every push uses one of these.
 */
export const PUSH_KINDS = ['match', 'message', 'reminder', 'account'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

export const PUSH_TEXTS: Record<PushKind, { title: string; body: string; channelId: string }> = {
  match: { title: 'You have a new match', body: 'Open Blinger to say hello.', channelId: 'matches' },
  message: { title: 'You have a new message', body: 'Open Blinger to read it.', channelId: 'messages' },
  reminder: {
    title: 'A match is waiting on you',
    body: 'Say hi or reply before it ends.',
    channelId: 'reminders',
  },
  account: {
    title: 'There’s an update about your account',
    body: 'Open Blinger to see it.',
    channelId: 'account',
  },
};

/** Which member switch controls each kind; account notices follow only the main opt-in (a registered device). */
export const PREF_FOR: Record<PushKind, 'matches' | 'messages' | 'reminders' | null> = {
  match: 'matches',
  message: 'messages',
  reminder: 'reminders',
  account: null,
};
