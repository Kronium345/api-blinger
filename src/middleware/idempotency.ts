import type { Request } from 'express';
import { AppError, ErrorCode } from '../lib/errors.js';

const KEY = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Read the `Idempotency-Key` header required by retryable, quota-consuming mutations.
 * Keys are scoped per user, feature and request hash on the server, so they never collide across users.
 */
export function requireIdempotencyKey(req: Request): string {
  const key = req.get('idempotency-key');
  if (!key || !KEY.test(key)) {
    throw new AppError(
      400,
      ErrorCode.IDEMPOTENCY_KEY_REQUIRED,
      'An Idempotency-Key header (8-128 characters of A-Z a-z 0-9 . _ : -) is required.',
    );
  }
  return key;
}
