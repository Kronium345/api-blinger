import { createHmac } from 'node:crypto';
import { trusted } from 'mongoose';
import type { Models } from '../../database/models.js';
import { AppError, ErrorCode } from '../../lib/errors.js';

/** What a ban hash is taken from: the account's sign-in identity and, when known, its email. */
export interface BanIdentity {
  /** `oidc:apple`, `oidc:google` or `email` (as stored on the user). */
  providerIssuer: string;
  /** The provider's subject; for email accounts, the peppered email hash. */
  providerSubject: string;
  verifiedEmail?: string | null;
}

/** Same message as any disabled account, so a ban reveals nothing more (plan 14). */
export const bannedError = () =>
  new AppError(403, ErrorCode.ACCOUNT_DISABLED, 'This account can’t be used on Blinger.');

/**
 * Banned sign-in identities (plan 14): HMAC-SHA256 of `id:<issuer>:<subject>` and `email:<address>`.
 * Without a key (production with MODERATION_HASH_SECRET unset) nothing can be banned or matched.
 */
export function createBanList(deps: { models: Models; secret: string | undefined }) {
  const { models, secret } = deps;

  function hashesFor(identity: BanIdentity): string[] {
    if (!secret) return [];
    const parts = [`id:${identity.providerIssuer}:${identity.providerSubject}`];
    if (identity.verifiedEmail) parts.push(`email:${identity.verifiedEmail.trim().toLowerCase()}`);
    return parts.map((p) => createHmac('sha256', secret).update(p).digest('base64url'));
  }

  async function isBanned(identity: BanIdentity): Promise<boolean> {
    const hashes = hashesFor(identity);
    if (hashes.length === 0) return false;
    return Boolean(await models.BannedIdentity.exists({ _id: trusted({ $in: hashes }) }));
  }

  return {
    hashesFor,
    configured: Boolean(secret),
    isBanned,
    /** Refuses a banned identity with the usual `ACCOUNT_DISABLED`. */
    async assertNotBanned(identity: BanIdentity): Promise<void> {
      if (await isBanned(identity)) throw bannedError();
    },
  };
}

export type BanList = ReturnType<typeof createBanList>;
