import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { authErrors, bearer, idempotencyHeader } from '../../openapi/common.js';
import { dataEnvelope, errorResponse, z } from '../../openapi/registry.js';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });

const MyPhotoSchema = z
  .object({
    id: z.string(),
    url: z
      .string()
      .openapi({ description: 'Signed path to the full size (max 1600 px), valid about an hour.' }),
    thumbUrl: z.string().openapi({ description: 'Signed path to the 400 px thumbnail.' }),
    alt: z.string(),
    status: z
      .enum(['visible', 'pending'])
      .openapi({ description: 'pending: only you can see it (for when review exists).' }),
    faceCheck: z.enum(['solo', 'none', 'multiple', 'unchecked']).openapi({
      description:
        'Faces counted at upload, for the main photo rule only (never shown to others or used for anything else). solo (or unchecked, from before the check) can be photo 1; none and multiple can only be photos 2–6.',
    }),
    width: z.number().int(),
    height: z.number().int(),
  })
  .openapi('MyPhoto');
const list = json(dataEnvelope(z.object({ items: z.array(MyPhotoSchema) })));

export function registerPhotosDocs(registry: OpenAPIRegistry) {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/profiles/me/photos',
    tags: ['Photos'],
    summary: 'Your photos, in order',
    security: bearer,
    responses: { 200: { description: 'Photos', ...list }, ...authErrors },
  });
  registry.registerPath({
    method: 'post',
    path: '/api/v1/profiles/me/photos',
    tags: ['Photos'],
    summary: 'Add a photo',
    description:
      'multipart/form-data with one file in the `photo` field (JPEG, PNG, WebP or HEIC, up to 10 MB, at least 400 px on each side). The server re-encodes it as JPEG and removes all metadata, including location. Up to 6 photos; 20 uploads an hour. A retry with the same Idempotency-Key returns the stored photo. Your first photo (the main photo) must show exactly one clear face; the server counts faces automatically and keeps only the result. Photos 2–6 can show anything.',
    security: bearer,
    parameters: [idempotencyHeader],
    request: {
      body: {
        content: {
          'multipart/form-data': {
            schema: z.object({ photo: z.string().openapi({ type: 'string', format: 'binary' }) }),
          },
        },
      },
    },
    responses: {
      201: { description: 'Added', ...json(dataEnvelope(MyPhotoSchema)) },
      400: errorResponse('INVALID_IMAGE, IMAGE_TOO_SMALL or VALIDATION_ERROR.'),
      409: errorResponse('PHOTO_LIMIT (6).'),
      422: errorResponse(
        'MAIN_PHOTO_FACE: this would be your main photo and it does not show exactly one clear face. details.found is none or multiple. Nothing is stored.',
      ),
      413: errorResponse('PAYLOAD_TOO_LARGE (10 MB).'),
      415: errorResponse('UNSUPPORTED_MEDIA_TYPE.'),
      503: errorResponse(
        'FEATURE_DISABLED: photos are not configured on this server. FACE_CHECK_UNAVAILABLE: the face check could not run for a main photo; try again.',
      ),
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'put',
    path: '/api/v1/profiles/me/photos/order',
    tags: ['Photos'],
    summary: 'Reorder your photos',
    description:
      'Send every photo id once, in the new order. The first is shown on your card and must show exactly one clear face (a photo from before the check is checked now).',
    security: bearer,
    request: { body: json(z.object({ photoIds: z.array(z.string()) })) },
    responses: {
      200: { description: 'New order', ...list },
      400: errorResponse('VALIDATION_ERROR.'),
      422: errorResponse('MAIN_PHOTO_FACE: the new first photo does not show exactly one clear face.'),
      503: errorResponse('FACE_CHECK_UNAVAILABLE: the new first photo could not be checked; try again.'),
      ...authErrors,
    },
  });
  registry.registerPath({
    method: 'delete',
    path: '/api/v1/profiles/me/photos/{photoId}',
    tags: ['Photos'],
    summary: 'Delete a photo',
    description:
      'Deleted straight away, unless it is evidence in a report (then hidden and kept for the safety retention period). If it was your main photo, your first photo showing just one face becomes the main one; if none does, other members see no photos until you add or move one.',
    security: bearer,
    request: { params: z.object({ photoId: z.string() }) },
    responses: { 204: { description: 'Deleted' }, 404: errorResponse('Not found.'), ...authErrors },
  });
  registry.registerPath({
    method: 'get',
    path: '/api/v1/photos/{photoId}/{size}',
    tags: ['Photos'],
    summary: 'A photo (signed URL)',
    description:
      'No bearer token: use the signed path from a profile. Refused after it expires (403), or if the photo was deleted or hidden, the profile is no longer shown, or you and the owner have blocked each other (404).',
    request: {
      params: z.object({ photoId: z.string(), size: z.enum(['full', 'thumb']) }),
      query: z.object({ exp: z.string(), v: z.string(), sig: z.string() }),
    },
    responses: {
      200: {
        description: 'JPEG image',
        content: { 'image/jpeg': { schema: z.string().openapi({ format: 'binary' }) } },
      },
      403: errorResponse('Expired or invalid link.'),
      404: errorResponse('Not available.'),
    },
  });
}
