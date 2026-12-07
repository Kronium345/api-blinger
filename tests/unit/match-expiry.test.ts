import { describe, expect, it } from 'vitest';
import { MATCH_LADDER } from '../../src/config/index.js';
import { deadlineOf, ladderFor, lapsesFor, turnOf } from '../../src/modules/matches/match-expiry.js';

const HOUR = 60 * 60 * 1000;
const t0 = new Date('2026-03-01T10:00:00Z');
const plus = (hours: number) => new Date(t0.getTime() + hours * HOUR);
const rules = { firstMessageMs: 48 * HOUR, inactiveMs: 96 * HOUR, expiryStartsAt: null, ...MATCH_LADDER };
const match = (lastMessage?: { senderId: string; sentAt: Date }) => ({
  _id: 'm1',
  userA: 'a',
  userB: 'b',
  createdAt: t0,
  ...(lastMessage ? { lastMessage } : {}),
});

describe('match deadline and turn', () => {
  it('48 hours with no messages, 96 hours after the last message', () => {
    expect(deadlineOf(match(), rules)).toEqual(plus(48));
    expect(deadlineOf(match({ senderId: 'a', sentAt: plus(30) }), rules)).toEqual(plus(126));
  });

  it('never starts before the rollout time', () => {
    const grace = { ...rules, expiryStartsAt: plus(100) };
    expect(deadlineOf(match(), grace)).toEqual(plus(148));
    expect(deadlineOf(match({ senderId: 'a', sentAt: plus(120) }), grace)).toEqual(plus(216));
  });

  it("turn is 'either' before anyone writes, then whoever didn't send last", () => {
    expect(turnOf(match(), 'a')).toBe('either');
    const m = match({ senderId: 'a', sentAt: plus(1) });
    expect(turnOf(m, 'a')).toBe('theirs');
    expect(turnOf(m, 'b')).toBe('mine');
  });

  it('a lapse goes to the turn holder, or to both when nobody wrote', () => {
    expect(lapsesFor(match())).toEqual([
      { memberId: 'a', kind: 'no-first-message' },
      { memberId: 'b', kind: 'no-first-message' },
    ]);
    expect(lapsesFor(match({ senderId: 'b', sentAt: plus(1) }))).toEqual([
      { memberId: 'a', kind: 'no-reply' },
    ]);
  });
});

describe('ghosting ladder', () => {
  const now = plus(10);
  const latest = plus(9);
  it.each([
    [0, 0, 3, null],
    [2, 0, 3, null],
    [3, 1, 3, null],
    [5, 2, 2, null],
    [7, 3, 2, plus(33)],
    [10, 4, 2, plus(9 + 7 * 24)],
    [12, 5, 2, plus(9 + 7 * 24)],
  ] as const)('%i lapses → level %i, cap %i', (count, level, cap, until) => {
    const state = ladderFor(count, latest, rules, now);
    expect(state.level).toBe(level);
    expect(state.cap).toBe(cap);
    expect(state.likesPausedUntil).toEqual(until);
  });

  it('a pause ends a day (or week) after the latest lapse', () => {
    expect(ladderFor(7, plus(-30), rules, now).likesPausedUntil).toBeNull();
    expect(ladderFor(7, plus(-10), rules, now).likesPausedUntil).toEqual(plus(14));
  });

  it('names the next level', () => {
    expect(ladderFor(4, latest, rules, now).next).toEqual({ level: 2, lapses: 5 });
    expect(ladderFor(12, latest, rules, now).next).toBeNull();
  });
});
