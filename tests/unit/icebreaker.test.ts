import { describe, expect, it } from 'vitest';
import {
  ICEBREAKER_BY_ID,
  ICEBREAKER_PROMPTS,
  promptIdFor,
} from '../../src/modules/matches/icebreaker-prompts.js';
import { isAcceptableText } from '../../src/modules/profiles/text-guards.js';

describe('Break the Ice questions', () => {
  it('gives both members of a match the same question, spread across the list', () => {
    expect(promptIdFor('match-1')).toBe(promptIdFor('match-1'));
    const picked = new Set(Array.from({ length: 200 }, (_, i) => promptIdFor(`match-${i}`)));
    expect(picked.size).toBeGreaterThan(10);
    for (const id of picked) expect(ICEBREAKER_BY_ID.has(id)).toBe(true);
  });

  it('has unique ids and questions that pass the profile text checks', () => {
    expect(new Set(ICEBREAKER_PROMPTS.map((p) => p.id)).size).toBe(ICEBREAKER_PROMPTS.length);
    for (const p of ICEBREAKER_PROMPTS) expect(isAcceptableText(p.question)).toBe(true);
  });
});
