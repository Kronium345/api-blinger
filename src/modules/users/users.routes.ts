import { Router, type RequestHandler } from 'express';
import type { Clock } from '../../lib/clock.js';
import { sendData } from '../../lib/http.js';
import { getActor, requireRecentAuth } from '../auth/authenticate.js';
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

export function usersRouter(deps: { users: UsersService; clock: Clock; auth: RequestHandler }): Router {
  const router = Router();

  router.get('/users/me', deps.auth, (_req, res) => {
    sendData(res, toMeView(getActor(res).user));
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
