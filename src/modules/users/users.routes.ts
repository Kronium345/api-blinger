import { Router, type RequestHandler } from 'express';
import type { Clock } from '../../lib/clock.js';
import { sendData } from '../../lib/http.js';
import { AppError } from '../../lib/errors.js';
import { getActor, requireRecentAuth } from '../auth/authenticate.js';
import { zipExport, type DataExportService } from './data-export.js';
import type { CurrentUser, UsersService } from './users.service.js';

export const STORE_SUBSCRIPTION_LINKS = {
  ios: 'https://apps.apple.com/account/subscriptions',
  android: 'https://play.google.com/store/account/subscriptions',
};

export function toMeView(user: CurrentUser) {
  return {
    id: user.id,
    // Opaque RevenueCat customer ID. The app passes it to Purchases.logIn(); it is never sent back to us.
    billingId: user.billingId,
    status: user.status,
    onboarding: { profileComplete: user.status === 'active' || user.status === 'suspended' },
    eligibility: {
      adult: user.adultEligibility.status,
      adultVerifiedAt: user.adultEligibility.verifiedAt?.toISOString() ?? null,
    },
    createdAt: user.createdAt.toISOString(),
  };
}

export function usersRouter(deps: {
  users: UsersService;
  dataExport: DataExportService;
  clock: Clock;
  auth: RequestHandler;
}): Router {
  const router = Router();

  router.get('/users/me', deps.auth, (_req, res) => {
    sendData(res, toMeView(getActor(res).user));
  });

  // Plan 17: the member's copy of their data. Fresh sign-in, once an hour; suspended members included.
  router.get('/users/me/export', deps.auth, async (_req, res) => {
    const now = deps.clock.now();
    requireRecentAuth(res, now);
    const { user } = getActor(res);
    const wait = await deps.dataExport.claim(user.id);
    if (wait !== null) {
      const minutes = Math.ceil(wait / 60);
      throw AppError.rateLimited(
        wait,
        `You can download your data once an hour. Try again in ${String(minutes)} minute${minutes === 1 ? '' : 's'}.`,
      );
    }
    let zip: Uint8Array;
    try {
      zip = zipExport(await deps.dataExport.build(user.id));
    } catch (error) {
      await deps.dataExport.release(user.id);
      throw error;
    }
    res
      .status(200)
      .set({
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="blinger-data-${now.toISOString().slice(0, 10)}.zip"`,
        'Cache-Control': 'no-store',
        'Content-Length': String(zip.byteLength),
      })
      .end(Buffer.from(zip));
  });

  router.delete('/users/me', deps.auth, async (_req, res) => {
    requireRecentAuth(res, deps.clock.now());
    const result = await deps.users.requestDeletion(getActor(res).user.id);
    sendData(
      res,
      {
        status: result.status,
        requestedAt: result.requestedAt.toISOString(),
        subscriptionNotice:
          'Deleting your account does not cancel an App Store or Google Play subscription. Manage or cancel it in your store account.',
        manageSubscription: STORE_SUBSCRIPTION_LINKS,
      },
      { status: 202 },
    );
  });

  return router;
}
