import type { ClientSession } from 'mongoose';
import type { Models } from '../../database/models.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { CurrentUser } from '../users/users.service.js';
import { IDENTITY_OPTIONS, SELF_ID_CONSENT_VERSION, type IdentityOption } from './consent.model.js';

interface ConsentLean {
  _id: string;
  purpose: string;
  version: string;
  grantedAt: Date;
  withdrawnAt?: Date | null;
}

export function createConsentService(deps: { models: Models; clock: Clock }) {
  const { models, clock } = deps;

  async function inTransaction(work: (session: ClientSession) => Promise<void>) {
    const session = await models.Consent.db.startSession();
    try {
      await session.withTransaction(() => work(session));
    } finally {
      await session.endSession();
    }
  }

  return {
    /** GET /me/consents */
    async list(user: CurrentUser) {
      const rows = await models.Consent.find({ userId: user.id })
        .sort({ grantedAt: -1 })
        .lean<ConsentLean[]>();
      return rows.map((c) => ({
        id: c._id,
        purpose: c.purpose,
        version: c.version,
        grantedAt: c.grantedAt.toISOString(),
        withdrawnAt: c.withdrawnAt?.toISOString() ?? null,
      }));
    },

    /** GET /me/self-identification: the member's own answer, the options and the current consent version. */
    async getSelfIdentification(user: CurrentUser) {
      const doc = await models.SelfIdentification.findById(user.id).lean<{
        identities: IdentityOption[];
        updatedAt: Date;
      } | null>();
      return {
        answer: doc ? { identities: doc.identities, updatedAt: doc.updatedAt.toISOString() } : null,
        options: IDENTITY_OPTIONS,
        consentVersion: SELF_ID_CONSENT_VERSION,
      };
    },

    /** PUT /me/self-identification: saves the answer under an explicit consent for the current version. */
    async saveSelfIdentification(
      user: CurrentUser,
      input: { identities: IdentityOption[]; consentVersion: string },
    ) {
      if (input.consentVersion !== SELF_ID_CONSENT_VERSION)
        throw new AppError(409, ErrorCode.CONSENT_OUTDATED, 'Please review the updated explanation first.', {
          details: { version: SELF_ID_CONSENT_VERSION },
        });
      const identities = [...new Set(input.identities)];
      const now = clock.now();
      await inTransaction(async (session) => {
        let active = await models.Consent.findOne(
          { userId: user.id, purpose: 'self-identification', withdrawnAt: null },
          null,
          { session },
        ).lean<ConsentLean | null>();
        if (active && active.version !== SELF_ID_CONSENT_VERSION) {
          await models.Consent.updateOne({ _id: active._id }, { $set: { withdrawnAt: now } }, { session });
          active = null;
        }
        let consentId = active?._id;
        if (!consentId) {
          const [created] = await models.Consent.create(
            [
              {
                userId: user.id,
                purpose: 'self-identification',
                version: SELF_ID_CONSENT_VERSION,
                grantedAt: now,
              },
            ],
            { session },
          );
          if (!created) throw new Error('consent create returned nothing');
          consentId = created._id;
        }
        await models.SelfIdentification.updateOne(
          { _id: user.id },
          { $set: { identities, consentId } },
          { upsert: true, session },
        );
      });
      return this.getSelfIdentification(user);
    },

    /** DELETE /me/self-identification: withdraws consent and permanently deletes the answer now. */
    async withdrawSelfIdentification(user: CurrentUser) {
      const now = clock.now();
      await inTransaction(async (session) => {
        await models.SelfIdentification.deleteOne({ _id: user.id }, { session });
        await models.Consent.updateMany(
          { userId: user.id, purpose: 'self-identification', withdrawnAt: null },
          { $set: { withdrawnAt: now } },
          { session },
        );
      });
    },
  };
}

export type ConsentService = ReturnType<typeof createConsentService>;
