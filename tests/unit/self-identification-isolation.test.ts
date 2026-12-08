import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Self-identification is special category data. Only the consent module, the model registry,
 * account deletion and the member's own data export (plan 17, right of access) may refer to it: discovery, matching, Spark Coach, profiles, webhooks, jobs and
 * logging must never read it. This test fails if any other source file mentions the model.
 */
const ALLOWED = new Set([
  'src/database/models.ts',
  'src/modules/consent/consent.model.ts',
  'src/modules/consent/consent.service.ts',
  'src/modules/consent/consent.routes.ts',
  'src/modules/consent/consent.openapi.ts',
  'src/modules/users/users.service.ts',
  // Plan 17: the member's own copy in "Download your data"; never anyone else's.
  'src/modules/users/data-export.ts',
]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
  });
}

describe('self-identification isolation', () => {
  it('is referenced only by the consent module, the model registry, account deletion and the export', () => {
    const offenders = files('src')
      .map((path) => relative('.', path).split(sep).join('/'))
      .filter((path) => !ALLOWED.has(path))
      .filter((path) =>
        /SelfIdentification|self_identifications|selfIdentification/.test(readFileSync(path, 'utf8')),
      );
    expect(offenders).toEqual([]);
  });

  it('never appears in the public profile shape', () => {
    const view = readFileSync('src/modules/profiles/profiles.service.ts', 'utf8');
    expect(view).not.toMatch(/identit/i);
  });
});
