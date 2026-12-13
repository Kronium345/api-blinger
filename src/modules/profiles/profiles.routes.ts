import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { sendData } from '../../lib/http.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { getActor } from '../auth/authenticate.js';
import { GENDERS, RELATIONSHIP_GOALS, SHOW_ME } from './profile.model.js';
import { PROFILE_LIMITS, profileOptions } from './profile-options.js';
import type { ProfilesService } from './profiles.service.js';

const slug = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9-]+$/);

export const ProfileBody = z.strictObject({
  displayName: z.string().trim().min(PROFILE_LIMITS.displayName.min).max(PROFILE_LIMITS.displayName.max),
  birthDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  areaId: slug,
  gender: z.enum(GENDERS),
  showMe: z.enum(SHOW_ME),
  goals: z.array(z.enum(RELATIONSHIP_GOALS)).min(PROFILE_LIMITS.goals.min).max(PROFILE_LIMITS.goals.max),
  interests: z.array(z.string().max(40)).max(PROFILE_LIMITS.interests.max),
  customInterests: z.array(z.string().max(60)).max(PROFILE_LIMITS.customInterests.max).default([]),
  bio: z.string().max(PROFILE_LIMITS.bio.max).default(''),
  prompt: z
    .strictObject({
      questionId: slug,
      answer: z.string().trim().min(1).max(PROFILE_LIMITS.promptAnswer.max),
    })
    .nullable()
    .optional(),
  acceptAgreementVersion: z.string().max(20).optional(),
});

export const AgeCheckBody = z.strictObject({ birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

type Validated<T> = { body: T };

export function profilesRouter(deps: {
  profiles: ProfilesService;
  auth: RequestHandler;
  /** Plan 22: run the age rules once the profile (and its birth date) is saved. */
  onSaved?: (userId: string) => Promise<unknown>;
}): Router {
  const router = Router();
  const writeLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 30,
    keyGenerator: (_req, res) => `profile:${getActor(res).user.id}`,
  });
  const options = profileOptions();

  router.get('/profiles/options', deps.auth, (_req, res) => {
    res.setHeader('Cache-Control', 'private, max-age=3600');
    sendData(res, options);
  });

  router.get('/profiles/me', deps.auth, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    sendData(res, await deps.profiles.getMine(getActor(res).user));
  });

  router.put('/profiles/me', deps.auth, writeLimiter, validate({ body: ProfileBody }), async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { body } = res.locals.validated as Validated<z.infer<typeof ProfileBody>>;
    const saved = await deps.profiles.save(getActor(res).user, body);
    await deps.onSaved?.(getActor(res).user.id);
    sendData(res, saved);
  });

  router.post(
    '/profiles/me/age-check',
    deps.auth,
    writeLimiter,
    validate({ body: AgeCheckBody }),
    async (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { body } = res.locals.validated as Validated<z.infer<typeof AgeCheckBody>>;
      await deps.profiles.ageCheck(getActor(res).user, body.birthDate);
      res.status(204).end();
    },
  );

  return router;
}
