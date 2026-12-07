import { describe, expect, it } from 'vitest';
import { createBanList } from '../../src/modules/moderation/ban-list.js';
import { caseGroup, orderQueue, type QueueItem } from '../../src/modules/moderation/moderation.service.js';
import type { Models } from '../../src/database/models.js';

const at = (h: number) => new Date(Date.UTC(2026, 0, 1, h));

describe('moderation queue', () => {
  it('puts underage first, then appeals, harassment and scam, other reports, ghosting, photos', () => {
    const items: QueueItem[] = [
      { group: 'photos', id: '', summary: '', since: at(0) },
      { group: 'report', id: 'r-old', summary: '', since: at(1) },
      { group: 'ghosting', id: 'g', summary: '', since: at(0) },
      { group: 'serious', id: 's', summary: '', since: at(5) },
      { group: 'appeal', id: 'a', summary: '', since: at(9) },
      { group: 'underage', id: 'u', summary: '', since: at(10) },
      { group: 'report', id: 'r-older', summary: '', since: at(0) },
    ];
    expect(orderQueue(items).map((i) => i.id)).toEqual(['u', 'a', 's', 'r-older', 'r-old', 'g', '']);
  });

  it('groups a case by its most serious open report', () => {
    expect(caseGroup(['other', 'underage'])).toBe('underage');
    expect(caseGroup(['fake-profile', 'scam'])).toBe('serious');
    expect(caseGroup(['harassment'])).toBe('serious');
    expect(caseGroup(['other', 'inappropriate-content'])).toBe('report');
  });
});

describe('ban hashes', () => {
  const models = {} as Models;
  const identity = {
    providerIssuer: 'oidc:google',
    providerSubject: 'abc',
    verifiedEmail: ' Sam@Example.com ',
  };

  it('hashes the sign-in identity and the normalised email, with nothing readable', () => {
    const hashes = createBanList({ models, secret: 'x'.repeat(32) }).hashesFor(identity);
    expect(hashes).toHaveLength(2);
    for (const h of hashes) {
      expect(h).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(h).not.toContain('abc');
    }
    const sameEmail = createBanList({ models, secret: 'x'.repeat(32) }).hashesFor({
      providerIssuer: 'email',
      providerSubject: 'other',
      verifiedEmail: 'sam@example.com',
    });
    expect(sameEmail[1]).toBe(hashes[1]);
  });

  it('depends on the key, and bans nothing without one', () => {
    const a = createBanList({ models, secret: 'x'.repeat(32) }).hashesFor(identity);
    const b = createBanList({ models, secret: 'y'.repeat(32) }).hashesFor(identity);
    expect(a[0]).not.toBe(b[0]);
    const none = createBanList({ models, secret: undefined });
    expect(none.hashesFor(identity)).toEqual([]);
    expect(none.configured).toBe(false);
  });
});
