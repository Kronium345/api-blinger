import { describe, expect, it } from 'vitest';
import { ageOn, parseIsoDate, ukDate } from '../../src/modules/profiles/age.js';
import { CURATED_INTERESTS, UK_AREAS } from '../../src/modules/profiles/profile-options.js';
import { normaliseInterests } from '../../src/modules/profiles/profiles.service.js';
import {
  containsBlockedWord,
  containsContactInfo,
  DISPLAY_NAME_PATTERN,
  isValidCustomInterest,
} from '../../src/modules/profiles/text-guards.js';

describe('age', () => {
  it('parses only real calendar dates', () => {
    expect(parseIsoDate('2000-02-29')).toEqual({ year: 2000, month: 2, day: 29 });
    expect(parseIsoDate('2001-02-29')).toBeNull();
    expect(parseIsoDate('2001-13-01')).toBeNull();
    expect(parseIsoDate('01-01-2001')).toBeNull();
  });

  it('turns 18 on the birthday, not the day before', () => {
    const birth = { year: 2008, month: 1, day: 15 };
    expect(ageOn(birth, new Date('2026-01-14T12:00:00Z'))).toBe(17);
    expect(ageOn(birth, new Date('2026-01-15T00:30:00Z'))).toBe(18);
  });

  it('uses the UK date: 23:30 UTC in British Summer Time is already the next day', () => {
    expect(ukDate(new Date('2026-07-14T23:30:00Z'))).toEqual({ year: 2026, month: 7, day: 15 });
    expect(ageOn({ year: 2008, month: 7, day: 15 }, new Date('2026-07-14T23:30:00Z'))).toBe(18);
    expect(ukDate(new Date('2026-01-14T23:30:00Z'))).toEqual({ year: 2026, month: 1, day: 14 });
  });

  it('counts a 29 February birthday on 1 March in other years', () => {
    const leap = { year: 2008, month: 2, day: 29 };
    expect(ageOn(leap, new Date('2026-02-28T12:00:00Z'))).toBe(17);
    expect(ageOn(leap, new Date('2026-03-01T12:00:00Z'))).toBe(18);
  });
});

describe('text guards', () => {
  it.each([
    'find me at www.example.test',
    'my site: something.com',
    'add me @fictional_ada',
    'call 07700 900123',
    '+44 7700 900 123',
  ])('flags contact details: %s', (text) => {
    expect(containsContactInfo(text)).toBe(true);
  });

  it.each(['Born in 1994, love hiking', 'I have 2 cats and 3 plants', 'Email-free zone & proud'])(
    'leaves ordinary text alone: %s',
    (text) => {
      expect(containsContactInfo(text)).toBe(false);
    },
  );

  it('catches blocked words as whole words, including digit swaps and accents', () => {
    expect(containsBlockedWord('Message me on Snapchat')).toBe(true);
    expect(containsBlockedWord('0nlyfans')).toBe(true);
    expect(containsBlockedWord('Ónlyfans')).toBe(true);
    expect(containsBlockedWord('raccoons and racoons')).toBe(false);
    expect(containsBlockedWord('Sugar  Daddy')).toBe(true);
  });

  it('checks display names', () => {
    for (const ok of ['Ada', 'Siobhán', "O'Neill", 'Mary-Jane', 'Chukwuemeka Obi'])
      expect(DISPLAY_NAME_PATTERN.test(ok)).toBe(true);
    for (const bad of ['A1', '-Ada', 'Ada ', '😀Ada', 'ada_x'])
      expect(DISPLAY_NAME_PATTERN.test(bad)).toBe(false);
  });

  it('checks custom interests', () => {
    expect(isValidCustomInterest('Afrobeats', 2, 30)).toBe(true);
    expect(isValidCustomInterest('Arts & crafts', 2, 30)).toBe(true);
    expect(isValidCustomInterest('x', 2, 30)).toBe(false);
    expect(isValidCustomInterest('see example.com', 2, 30)).toBe(false);
    expect(isValidCustomInterest('Pizza 🍕', 2, 30)).toBe(false);
  });
});

describe('interests', () => {
  it('matches curated interests case-insensitively and folds listed "custom" tags into them', () => {
    expect(normaliseInterests(['cooking', 'Hiking'], ['  live   MUSIC ', 'Afrobeats', 'afrobeats'])).toEqual({
      curated: ['Cooking', 'Hiking', 'Live music'],
      custom: ['Afrobeats'],
    });
  });

  it('refuses unknown curated interests, too few, too many and more than 3 custom', () => {
    expect(() => normaliseInterests(['Not a thing', 'Cooking', 'Hiking'], [])).toThrow(/not on the list/);
    expect(() => normaliseInterests(['Cooking', 'Hiking'], [])).toThrow(/Pick 3 to 10/);
    expect(() => normaliseInterests([...CURATED_INTERESTS].slice(0, 11), [])).toThrow(/Pick 3 to 10/);
    expect(() => normaliseInterests(['Cooking'], ['Aa', 'Bb', 'Cc', 'Dd'])).toThrow(/up to 3/);
  });
});

describe('options', () => {
  it('has unique area ids inside the UK bounding box', () => {
    expect(new Set(UK_AREAS.map((a) => a.id)).size).toBe(UK_AREAS.length);
    for (const a of UK_AREAS) {
      expect(a.lat).toBeGreaterThan(49.8);
      expect(a.lat).toBeLessThan(60.9);
      expect(a.lon).toBeGreaterThan(-8.7);
      expect(a.lon).toBeLessThan(1.8);
    }
  });

  it('includes every interest the FICTIONAL fixtures use', () => {
    for (const i of [
      'Cooking',
      'Architecture',
      'Live music',
      'Cycling',
      'Hiking',
      'Board games',
      'Astronomy',
      'Podcasts',
      'Film photography',
      'Plants',
      'Yoga',
      'Football',
      'Dancing',
      'Travel',
      'Volunteering',
      'Climbing',
      'Coffee',
      'Reading',
      'Wine',
    ])
      expect(CURATED_INTERESTS.has(i)).toBe(true);
  });
});
