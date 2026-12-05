import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { AppError, ErrorCode } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { requireIdempotencyKey } from '../../middleware/idempotency.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { getActor, requireActive } from '../auth/authenticate.js';
import { PHOTO_LIMIT } from './photo.model.js';
import type { PhotosService } from './photos.service.js';

export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const ACCEPTED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

const photoId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
export const PhotoParams = z.strictObject({ photoId });
export const PhotoOrderBody = z.strictObject({ photoIds: z.array(photoId).max(PHOTO_LIMIT) });
export const ImageParams = z.strictObject({ photoId, size: z.enum(['full', 'thumb']) });
export const ImageQuery = z.strictObject({
  exp: z.coerce.number().int().positive(),
  v: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/),
  sig: z
    .string()
    .min(20)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/),
});

type Validated<T> = { body: T; params: T; query: T };

/** One photo per request, kept in memory (never written to disk), 10 MB, images only. */
const single = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PHOTO_MAX_BYTES, files: 1, fields: 0, parts: 2 },
  fileFilter: (_req, file, done) => {
    done(null, ACCEPTED.has(file.mimetype.toLowerCase()));
  },
}).single('photo');

const upload: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  single(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        next(new AppError(413, ErrorCode.PAYLOAD_TOO_LARGE, 'Photos can be up to 10 MB.'));
        return;
      }
      next(new AppError(400, ErrorCode.VALIDATION_ERROR, 'Send one photo in the "photo" field.'));
      return;
    }
    if (error) {
      next(
        error instanceof AppError
          ? error
          : new AppError(400, ErrorCode.VALIDATION_ERROR, 'The upload could not be read.'),
      );
      return;
    }
    if (!req.file) {
      next(new AppError(415, ErrorCode.UNSUPPORTED_MEDIA_TYPE, 'Photos must be JPEG, PNG, WebP or HEIC.'));
      return;
    }
    next();
  });
};

export function photosRouter(deps: { photos: PhotosService; auth: RequestHandler }): Router {
  const router = Router();
  const byMember = (_req: Request, res: Response) => getActor(res).user.id;
  const uploadLimit = createRateLimiter({ windowMs: 60 * 60_000, max: 20, keyGenerator: byMember });
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };

  router.get('/profiles/me/photos', deps.auth, requireActive, noStore, async (_req, res) => {
    sendData(res, { items: await deps.photos.listMine(getActor(res).user) });
  });

  router.post('/profiles/me/photos', deps.auth, uploadLimit, requireActive, upload, async (req, res) => {
    const key = requireIdempotencyKey(req);
    const file = req.file as Express.Multer.File;
    sendData(res, await deps.photos.upload(getActor(res).user, file, key), { status: 201 });
  });

  router.put(
    '/profiles/me/photos/order',
    deps.auth,
    requireActive,
    noStore,
    validate({ body: PhotoOrderBody }),
    async (_req, res) => {
      const { body } = res.locals.validated as Validated<z.infer<typeof PhotoOrderBody>>;
      sendData(res, { items: await deps.photos.reorder(getActor(res).user, body.photoIds) });
    },
  );

  router.delete(
    '/profiles/me/photos/:photoId',
    deps.auth,
    requireActive,
    validate({ params: PhotoParams }),
    async (_req, res) => {
      const { params } = res.locals.validated as Validated<z.infer<typeof PhotoParams>>;
      await deps.photos.remove(getActor(res).user, params.photoId);
      res.status(204).end();
    },
  );

  // No bearer token: the signed URL is the permission (see photo-url.ts). Stays on the per-IP limiter.
  router.get(
    '/photos/:photoId/:size',
    validate({ params: ImageParams, query: ImageQuery }),
    async (_req, res) => {
      const { params, query } = res.locals.validated as Validated<
        z.infer<typeof ImageParams> & z.infer<typeof ImageQuery>
      >;
      const stream = await deps.photos.open({
        photoId: params.photoId,
        size: params.size,
        exp: query.exp,
        sig: query.sig,
        viewer: query.v,
      });
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      stream.on('error', () => {
        if (!res.headersSent) res.status(404).end();
        else res.destroy();
      });
      stream.pipe(res);
    },
  );

  return router;
}
