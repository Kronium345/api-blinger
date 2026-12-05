import { createHmac, timingSafeEqual } from 'node:crypto';

export type PhotoSize = 'full' | 'thumb';

const mac = (secret: string, photoId: string, size: PhotoSize, exp: number, viewer: string) =>
  createHmac('sha256', secret).update(`${photoId}:${size}:${exp}:${viewer}`).digest('base64url');

/**
 * Path (relative to the API origin) to one photo size for one viewer, valid until `exp` (unix seconds).
 * The viewer is part of the signature, so the server can refuse it after a block.
 */
export function signPhotoPath(secret: string, photoId: string, size: PhotoSize, exp: number, viewer: string) {
  const sig = mac(secret, photoId, size, exp, viewer);
  return `/api/v1/photos/${photoId}/${size}?exp=${exp}&v=${encodeURIComponent(viewer)}&sig=${sig}`;
}

export function verifyPhotoSignature(
  secret: string,
  input: { photoId: string; size: PhotoSize; exp: number; sig: string; viewer: string },
  nowSeconds: number,
): 'ok' | 'expired' | 'invalid' {
  const expected = Buffer.from(mac(secret, input.photoId, input.size, input.exp, input.viewer));
  const given = Buffer.from(input.sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return 'invalid';
  return input.exp < nowSeconds ? 'expired' : 'ok';
}

/**
 * Expiry rounded up to the next quarter hour past the TTL, so the same photo gets the same URL for a
 * while and image caches can reuse it.
 */
export function expiryFor(nowSeconds: number, ttlSeconds: number) {
  const step = 15 * 60;
  return Math.ceil((nowSeconds + ttlSeconds) / step) * step;
}
