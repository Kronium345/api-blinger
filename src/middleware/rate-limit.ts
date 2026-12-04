import type { RequestHandler } from 'express';
import { rateLimit, type Options } from 'express-rate-limit';
import { AppError } from '../lib/errors.js';

export interface RateLimitSettings {
  windowMs: number;
  max: number;
  /** Optional key, e.g. authenticated user ID; defaults to client IP (respecting `trust proxy`). */
  keyGenerator?: Options['keyGenerator'];
  store?: Options['store'];
  /** Requests this limiter ignores (they are limited elsewhere). */
  skip?: Options['skip'];
}

/**
 * Fixed-window limiter emitting IETF draft-8 RateLimit headers and Retry-After.
 * The default store is in-memory (per process). Before running more than one instance,
 * switch to a shared store (MongoDB or Redis) so limits are enforced across replicas.
 */
export function createRateLimiter(settings: RateLimitSettings): RequestHandler {
  return rateLimit({
    windowMs: settings.windowMs,
    limit: settings.max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ...(settings.keyGenerator ? { keyGenerator: settings.keyGenerator } : {}),
    ...(settings.store ? { store: settings.store } : {}),
    ...(settings.skip ? { skip: settings.skip } : {}),
    handler: (_req, res, next) => {
      const retryAfter = Number(res.getHeader('Retry-After')) || Math.ceil(settings.windowMs / 1000);
      next(AppError.rateLimited(retryAfter));
    },
  });
}
