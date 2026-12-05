import type { Gender, ShowMe } from '../profiles/profile.model.js';

const GENDERS_FOR: Record<ShowMe, Gender[]> = { men: ['man'], women: ['woman'], everyone: ['man', 'woman'] };
const SHOW_ME_FOR: Record<Gender, ShowMe[]> = { man: ['men', 'everyone'], woman: ['women', 'everyone'] };

/**
 * The two-way rule: A sees B only if B's gender is in A's "Show me" and A's gender is in B's.
 * Returned as plain values; callers wrap them in Mongo operators.
 */
export function audienceFor(viewer: { gender: Gender; showMe: ShowMe }) {
  return { genders: GENDERS_FOR[viewer.showMe], showMes: SHOW_ME_FOR[viewer.gender] };
}

export function fits(
  viewer: { gender: Gender; showMe: ShowMe },
  other: { gender?: Gender | null; showMe?: ShowMe | null },
) {
  if (!other.gender || !other.showMe) return false;
  const a = audienceFor(viewer);
  return a.genders.includes(other.gender) && a.showMes.includes(other.showMe);
}
