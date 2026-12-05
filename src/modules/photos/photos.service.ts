import type { Readable } from 'node:stream';
import { trusted, type mongo } from 'mongoose';
import type { Models } from '../../database/models.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { ProfilesService } from '../profiles/profiles.service.js';
import type { CurrentUser } from '../users/users.service.js';
import { processImage } from './image-pipeline.js';
import { PHOTO_LIMIT, type PhotoStatus } from './photo.model.js';
import type { PhotoStorage } from './photo-storage.js';
import { expiryFor, signPhotoPath, verifyPhotoSignature, type PhotoSize } from './photo-url.js';

/** What other members get: signed, short-lived URLs (relative to the API origin). */
export interface PhotoRef {
  id: string;
  url: string;
  thumbUrl: string;
  alt: string;
}
/** The owner's own view, including photos not (yet) shown to others. */
export interface MyPhoto extends PhotoRef {
  status: PhotoStatus;
  width: number;
  height: number;
}

interface PhotoLean {
  _id: string;
  ownerId: string;
  position: number;
  fullFileId: mongo.ObjectId;
  thumbFileId: mongo.ObjectId;
  width: number;
  height: number;
  status: PhotoStatus;
  retainedForReport: boolean;
  createdAt: Date;
}

const live = { deletedAt: null };
const byPosition = (a: PhotoLean, b: PhotoLean) =>
  a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime();
const disabled = () => AppError.featureDisabled('Photos are not available right now.');
const notFound = () => AppError.notFound('This photo was not found.');

/**
 * Profile photos: upload (re-encoded, metadata removed), reorder, delete, signed serving. Photos are
 * never used for matching, ranking, AI or inference about anyone; logs carry ids and sizes only.
 */
export function createPhotosService(deps: {
  models: Models;
  storage: PhotoStorage;
  profiles: ProfilesService;
  clock: Clock;
  logger: Logger;
  config: { urlSecret: string | undefined; defaultStatus: 'visible' | 'pending'; urlTtlSeconds: number };
}) {
  const { models, storage, profiles, clock, logger, config } = deps;
  const secret = () => {
    if (!config.urlSecret) throw disabled();
    return config.urlSecret;
  };
  const nowSeconds = () => Math.floor(clock.now().getTime() / 1000);

  function ref(p: PhotoLean, index: number, name: string, viewerId: string): PhotoRef {
    const exp = expiryFor(nowSeconds(), config.urlTtlSeconds);
    return {
      id: p._id,
      url: signPhotoPath(secret(), p._id, 'full', exp, viewerId),
      thumbUrl: signPhotoPath(secret(), p._id, 'thumb', exp, viewerId),
      alt: `Photo ${index + 1} of ${name}`,
    };
  }

  const ownPhotos = (ownerId: string) =>
    models.Photo.find({ ownerId, ...live, status: trusted({ $ne: 'hidden' }) })
      .lean<PhotoLean[]>()
      .then((rows) => rows.sort(byPosition));

  async function renumber(ownerId: string) {
    const rows = await ownPhotos(ownerId);
    const moves = rows.flatMap((p, position) =>
      p.position === position ? [] : [models.Photo.updateOne({ _id: p._id }, { $set: { position } })],
    );
    await Promise.all(moves);
  }

  /** Deletes the files and the row, unless the photo is report evidence (then hidden and kept). */
  async function discard(p: PhotoLean) {
    if (p.retainedForReport) {
      await models.Photo.updateOne({ _id: p._id }, { $set: { status: 'hidden', deletedAt: clock.now() } });
      return;
    }
    await Promise.all([storage.delete(p.fullFileId), storage.delete(p.thumbFileId)]);
    await models.Photo.deleteOne({ _id: p._id });
  }

  async function listMine(user: CurrentUser): Promise<MyPhoto[]> {
    const rows = await ownPhotos(user.id);
    const name = (await models.Profile.findById(user.id, 'displayName').lean<{ displayName: string }>())
      ?.displayName;
    return rows.map((p, i) => ({
      ...ref(p, i, name ?? 'you', user.id),
      status: p.status,
      width: p.width,
      height: p.height,
    }));
  }

  return {
    listMine,

    /** POST /profiles/me/photos. One photo per call; at most 6. */
    async upload(
      user: CurrentUser,
      file: { buffer: Buffer; size: number },
      uploadKey: string,
    ): Promise<MyPhoto> {
      secret();
      const retried = await models.Photo.findOne({ ownerId: user.id, uploadKey, ...live }, '_id').lean<{
        _id: string;
      }>();
      if (retried) {
        const existing = (await listMine(user)).find((p) => p.id === retried._id);
        if (existing) return existing;
      }
      if (!(await models.Profile.exists({ _id: user.id }))) {
        throw new AppError(404, ErrorCode.PROFILE_NOT_FOUND, 'Create your profile before adding photos.');
      }
      const count = await models.Photo.countDocuments({
        ownerId: user.id,
        ...live,
        status: trusted({ $ne: 'hidden' }),
      });
      if (count >= PHOTO_LIMIT)
        throw new AppError(409, ErrorCode.PHOTO_LIMIT, `You can have up to ${PHOTO_LIMIT} photos.`);

      const image = await processImage(file.buffer);
      const fullFileId = await storage.put(`${user.id}-full.jpg`, image.full);
      let thumbFileId: mongo.ObjectId | undefined;
      try {
        thumbFileId = await storage.put(`${user.id}-thumb.jpg`, image.thumb);
        const [doc] = await models.Photo.create([
          {
            ownerId: user.id,
            position: count,
            fullFileId,
            thumbFileId,
            width: image.width,
            height: image.height,
            bytes: image.full.length + image.thumb.length,
            status: config.defaultStatus,
            uploadKey,
          },
        ]);
        if (!doc) throw new Error('photo insert returned nothing');
        // Two uploads at once could both pass the count check: the later one gives way.
        const after = await ownPhotos(user.id);
        if (after.length > PHOTO_LIMIT && after.findIndex((p) => p._id === doc._id) >= PHOTO_LIMIT) {
          await discard(doc.toObject<PhotoLean>());
          throw new AppError(409, ErrorCode.PHOTO_LIMIT, `You can have up to ${PHOTO_LIMIT} photos.`);
        }
        logger.info({ photoId: doc._id, bytes: image.full.length, width: image.width }, 'Photo uploaded');
        const mine = await listMine(user);
        const created = mine.find((p) => p.id === doc._id);
        if (!created) throw new Error('uploaded photo missing');
        return created;
      } catch (error) {
        if (!(await models.Photo.exists({ fullFileId }))) {
          await storage.delete(fullFileId);
          if (thumbFileId) await storage.delete(thumbFileId);
        }
        throw error;
      }
    },

    /** PUT /profiles/me/photos/order: the complete new order of the member's photos. */
    async reorder(user: CurrentUser, photoIds: string[]): Promise<MyPhoto[]> {
      const rows = await ownPhotos(user.id);
      const ids = new Set(rows.map((p) => p._id));
      if (
        photoIds.length !== rows.length ||
        new Set(photoIds).size !== photoIds.length ||
        !photoIds.every((id) => ids.has(id))
      ) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, 'Send every one of your photo ids, once each.', {
          details: { field: 'photoIds' },
        });
      }
      await Promise.all(
        photoIds.map((id, position) =>
          models.Photo.updateOne({ _id: id, ownerId: user.id }, { $set: { position } }),
        ),
      );
      return listMine(user);
    },

    /** DELETE /profiles/me/photos/:photoId */
    async remove(user: CurrentUser, photoId: string) {
      const photo = await models.Photo.findOne({ _id: photoId, ownerId: user.id, ...live }).lean<PhotoLean>();
      if (!photo) throw notFound();
      await discard(photo);
      await renumber(user.id);
    },

    /**
     * Adds signed photo URLs to profile views for one viewer. Only `visible` photos; callers have
     * already excluded blocked and hidden profiles. Without a URL secret, photos are left empty.
     */
    async decorate<T extends { id: string; displayName: string; photos: unknown[] }>(
      views: T[],
      viewerId: string,
    ): Promise<T[]> {
      if (!config.urlSecret || views.length === 0) return views;
      const rows = await models.Photo.find({
        ownerId: trusted({ $in: views.map((v) => v.id) }),
        status: 'visible',
        ...live,
      }).lean<PhotoLean[]>();
      const byOwner = new Map<string, PhotoLean[]>();
      for (const p of rows) byOwner.set(p.ownerId, [...(byOwner.get(p.ownerId) ?? []), p]);
      return views.map((v) => ({
        ...v,
        photos: (byOwner.get(v.id) ?? []).sort(byPosition).map((p, i) => ref(p, i, v.displayName, viewerId)),
      }));
    },

    /**
     * GET /photos/:photoId/:size. Checked without a bearer token: the signature names the viewer, and
     * a block either way, a hidden photo or a hidden profile since it was signed all give 404.
     */
    async open(input: {
      photoId: string;
      size: PhotoSize;
      exp: number;
      sig: string;
      viewer: string;
    }): Promise<Readable> {
      const verdict = verifyPhotoSignature(secret(), input, nowSeconds());
      if (verdict === 'invalid') throw AppError.forbidden('This link is not valid.');
      if (verdict === 'expired') throw AppError.forbidden('This link has expired.');
      const photo = await models.Photo.findOne({ _id: input.photoId, ...live }).lean<PhotoLean>();
      if (!photo || photo.status === 'hidden') throw notFound();
      const own = photo.ownerId === input.viewer;
      if (!own) {
        if (photo.status !== 'visible') throw notFound();
        const [showable, blocked] = await Promise.all([
          models.Profile.exists({ _id: photo.ownerId, ...profiles.showableFilter() }),
          models.Block.exists({
            $or: [
              { blockerId: input.viewer, blockedId: photo.ownerId },
              { blockerId: photo.ownerId, blockedId: input.viewer },
            ],
          }),
        ]);
        if (!showable || blocked) throw notFound();
      }
      return storage.stream(input.size === 'full' ? photo.fullFileId : photo.thumbFileId);
    },

    /** Before a report blocks the member: keep their current photos as evidence. Returns the ids. */
    async retainForReport(ownerId: string): Promise<string[]> {
      const rows = await models.Photo.find({ ownerId, ...live }, '_id').lean<{ _id: string }[]>();
      if (rows.length) {
        await models.Photo.updateMany(
          { _id: trusted({ $in: rows.map((r) => r._id) }) },
          { $set: { retainedForReport: true } },
        );
      }
      return rows.map((r) => r._id);
    },

    /** Account deletion: everything goes, except photos kept as report evidence (hidden). */
    async deleteAllFor(ownerId: string) {
      const rows = await models.Photo.find({ ownerId, ...live }).lean<PhotoLean[]>();
      for (const p of rows) await discard(p);
    },

    /** Manual take-down (`npm run photos:hide`), until moderation tools exist. */
    async hide(photoId: string) {
      const result = await models.Photo.updateOne({ _id: photoId }, { $set: { status: 'hidden' } });
      if (result.matchedCount === 0) throw notFound();
      logger.info({ photoId }, 'Photo hidden by an operator');
    },
  };
}

export type PhotosService = ReturnType<typeof createPhotosService>;
