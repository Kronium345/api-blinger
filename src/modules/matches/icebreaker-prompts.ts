import { createHash } from 'node:crypto';

/**
 * Break the Ice questions: light and shared, never about ethnicity, religion, health, sexuality or
 * appearance. Ids are stable; a match keeps the id it was given even if the list changes.
 */
export const ICEBREAKER_PROMPTS: readonly { id: string; question: string }[] = [
  { id: 'made-your-week', question: 'What’s a small thing that made your week?' },
  { id: 'perfect-sunday', question: 'Describe your perfect lazy Sunday.' },
  { id: 'comfort-food', question: 'What’s your go-to comfort food?' },
  { id: 'last-laugh', question: 'What’s the last thing that made you laugh out loud?' },
  { id: 'hidden-gem', question: 'Name a hidden gem in your area.' },
  { id: 'learning', question: 'What’s something you’d love to learn this year?' },
  { id: 'song-on-repeat', question: 'What song have you had on repeat lately?' },
  { id: 'trip', question: 'Where’s a trip you still think about?' },
  { id: 'unpopular-snack', question: 'Defend a snack most people don’t rate.' },
  { id: 'good-day', question: 'What does a really good day look like for you?' },
  { id: 'recommend', question: 'A book, show or podcast you’d recommend to anyone?' },
  { id: 'skill', question: 'What’s a skill you’re quietly proud of?' },
  { id: 'kindness', question: 'What’s a kind thing someone did for you recently?' },
  { id: 'first-date-idea', question: 'Coffee, walk or something unexpected for a first meet?' },
  { id: 'tradition', question: 'What’s a tradition you love?' },
  { id: 'childhood-dream', question: 'What did you want to be when you were little?' },
  { id: 'cook', question: 'What’s the dish you cook to impress?' },
  { id: 'weekend-plan', question: 'What would you do with a free Saturday?' },
  { id: 'favourite-place', question: 'Where do you go to recharge?' },
  { id: 'small-joy', question: 'What’s a small joy you never get tired of?' },
];

export const ICEBREAKER_BY_ID: ReadonlyMap<string, string> = new Map(
  ICEBREAKER_PROMPTS.map((p) => [p.id, p.question]),
);

export const ICEBREAKER_ANSWER_MAX = 300;

/** The same question for both members: picked from a stable hash of the match id. */
export function promptIdFor(matchId: string): string {
  const n = createHash('sha256').update(matchId).digest().readUInt32BE(0);
  return ICEBREAKER_PROMPTS[n % ICEBREAKER_PROMPTS.length]?.id ?? 'made-your-week';
}
