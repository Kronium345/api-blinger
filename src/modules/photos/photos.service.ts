import type { Readable } from 'node:stream';
import { trusted, type mongo } from 'mongoose';
import type { Models } from '../../database/models.js';
import type { Clock } from '../../lib/clock.js';
import { AppError, ErrorCode } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { ProfilesService } from '../profiles/profiles.service.js';
import type { CurrentUser } from '../users/users.service.js';
import { processImage } from './image-pipeline.js';
import type { FaceCounter } from './face-counter.js';
import { PHOTO_LIMIT, type FaceCheckResult, type PhotoStatus } from './photo.model.js';
import type { PhotoStorage } from './photo-storage.js';
import { expiryFor, signPhotoPath, verifyPhotoSignature, type PhotoSize } from './photo-url.js';

/** What other members get: signed, short-lived URLs (relative to the API origin). */
/** The signed-link viewer for moderators (plan 14); member ids are UUIDs, so it can't collide. */
export const MODERATION_VIEWER = 'moderation';

export interface PhotoRef {
  id: string;
  url: string;
  thumbUrl: string;
  alt: string;
}
/** The owner's own view, including photos not (yet) shown to others. */
export interface MyPhoto extends PhotoRef {
  status: PhotoStatus;
  /** Whether it can be the main photo: `solo` (or `unchecked`, from before the check) can. */
  faceCheck: FaceCheckResult;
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
  faceCheck: FaceCheckResult;
  retainedForReport: boolean;
  createdAt: Date;
}

const live = { deletedAt: null };
const byPosition = (a: PhotoLean, b: PhotoLean) =>
  a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime();
const disabled = () => AppError.featureDisabled('Photos are not available right now.');
const notFound = () => AppError.notFound('This photo was not found.');
/** Can be photo 1: one clear face, or not checked yet (photos from before the check). */
const canBeMain = (p: Pick<PhotoLean, 'faceCheck'>) => p.faceCheck === 'solo' || p.faceCheck === 'unchecked';
const mainPhotoRefused = (found: 'none' | 'multiple') =>
  new AppError(
    422,
    ErrorCode.MAIN_PHOTO_FACE,
    found === 'none'
      ? 'We couldn’t find a clear face. Your main photo needs to show just you, face visible.'
      : 'Your main photo needs to show just you. You can add this one as another photo once you have a main photo.',
    { details: { found } },
  );
const faceCheckUnavailable = () =>
  new AppError(
    503,
    ErrorCode.FACE_CHECK_UNAVAILABLE,
    'We couldn’t check this photo just now. Try again in a moment.',
  );

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

/**
 * Profile photos: upload (re-encoded, metadata removed), reorder, delete, signed serving. Photos are
 * never used for matching, ranking, AI or inference about anyone; logs carry ids and sizes only. The one
 * automated check is the main photo face count (plan 12): photo 1 must show exactly one clear face.
 */
export function createPhotosService(deps: {
  models: Models;
  storage: PhotoStorage;
  profiles: ProfilesService;
  clock: Clock;
  logger: Logger;
  config: { urlSecret: string | undefined; defaultStatus: 'visible' | 'pending'; urlTtlSeconds: number };
  /** null when FACE_CHECK=off: every photo is `unchecked` and any photo can be the main one. */
  faceCounter: FaceCounter | null;
}) {
  const { models, storage, profiles, clock, logger, config, faceCounter } = deps;

  /** Counts faces; `failed` when the counter is on but couldn't run (never logs anything about the photo). */
  async function checkFaces(jpeg: Buffer): Promise<{ result: FaceCheckResult; failed: boolean }> {
    if (!faceCounter) return { result: 'unchecked', failed: false };
    try {
      return { result: await faceCounter.count(jpeg), failed: false };
    } catch (error) {
      logger.error({ err: error }, 'Face check failed');
      return { result: 'unchecked', failed: true };
    }
  }

  /** Photo 1 must pass: refuse anything that isn't one clear face. */
  function requireMain(check: { result: FaceCheckResult; failed: boolean }) {
    if (check.failed) throw faceCheckUnavailable();
    if (check.result === 'none' || check.result === 'multiple') throw mainPhotoRefused(check.result);
  }

  /** Re-checks a stored photo (from before the check, or after a failure) and saves the result. */
  async function recheck(p: PhotoLean): Promise<{ result: FaceCheckResult; failed: boolean }> {
    if (p.faceCheck !== 'unchecked' || !faceCounter) return { result: p.faceCheck, failed: false };
    const check = await checkFaces(await readAll(storage.stream(p.fullFileId)));
    if (!check.failed) await models.Photo.updateOne({ _id: p._id }, { $set: { faceCheck: check.result } });
    return check;
  }

  /**
   * After photo 1 is deleted or taken down (or found not to be solo): the first photo that can be the
   * main one moves to slot 1 and the rest keep their order. If none can, the order stays and other
   * members see no photos until the member adds or moves one (see `decorate`).
   */
  async function promoteMain(ownerId: string) {
    const rows = await ownPhotos(ownerId);
    const first = rows[0];
    if (!first || canBeMain(first)) return;
    const next = rows.find((p) => p.faceCheck === 'solo');
    if (!next) return;
    const order = [next, ...rows.filter((p) => p._id !== next._id)];
    await Promise.all(
      order.flatMap((p, position) =>
        p.position === position ? [] : [models.Photo.updateOne({ _id: p._id }, { $set: { position } })],
      ),
    );
  }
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
      faceCheck: p.faceCheck,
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
      // Photo 1 must show exactly one clear face; slots 2–6 take anything. A refused photo isn't stored.
      const faces = await checkFaces(image.full);
      if (count === 0) requireMain(faces);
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
            faceCheck: faces.result,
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
      // A new photo 1 must show exactly one clear face (photos from before the check are checked now).
      const newMain = rows.find((p) => p._id === photoIds[0]);
      if (newMain && newMain._id !== rows[0]?._id) {
        requireMain(await recheck(newMain));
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
      await promoteMain(user.id);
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
      return views.map((v) => {
        const photos = (byOwner.get(v.id) ?? []).sort(byPosition);
        // No main photo of just them: others see the abstract art until they add or move one.
        const shown = photos[0] && canBeMain(photos[0]) ? photos : [];
        return { ...v, photos: shown.map((p, i) => ref(p, i, v.displayName, viewerId)) };
      });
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
      if (input.viewer === MODERATION_VIEWER) {
        // Moderators (signed by the CLI only) see any photo, hidden or kept as report evidence.
        const any = await models.Photo.findOne({ _id: input.photoId }).lean<
          PhotoLean & { retainedForReport?: boolean; deletedAt?: Date | null }
        >();
        if (!any || (any.deletedAt && !any.retainedForReport)) throw notFound();
        return storage.stream(input.size === 'full' ? any.fullFileId : any.thumbFileId);
      }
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

    /** Plan 14: signed links (paths) for moderators, 1 hour, for any photo including hidden ones. */
    async moderationLinks(photoIds: string[]) {
      const rows = await models.Photo.find({ _id: trusted({ $in: photoIds }) })
        .select('_id ownerId position status reviewedAt deletedAt createdAt')
        .lean<(PhotoLean & { reviewedAt?: Date; createdAt: Date; deletedAt?: Date | null })[]>();
      const exp = expiryFor(nowSeconds(), config.urlTtlSeconds);
      return rows.map((p) => ({
        id: p._id,
        ownerId: p.ownerId,
        position: p.position,
        status: p.deletedAt ? ('deleted' as const) : p.status,
        reviewed: Boolean(p.reviewedAt),
        uploadedAt: p.createdAt,
        url: signPhotoPath(secret(), p._id, 'full', exp, MODERATION_VIEWER),
      }));
    },

    /** Plan 14 review queue: live, not hidden, never reviewed, oldest first. */
    async unreviewed(limit: number) {
      const rows = await models.Photo.find(
        { ...live, status: trusted({ $ne: 'hidden' }), reviewedAt: null },
        '_id',
      )
        .sort({ createdAt: 1 })
        .limit(limit)
        .lean<{ _id: string }[]>();
      return rows.map((r) => r._id);
    },

    async countUnreviewed() {
      return models.Photo.countDocuments({ ...live, status: trusted({ $ne: 'hidden' }), reviewedAt: null });
    },

    async markReviewed(photoIds: string[]) {
      const result = await models.Photo.updateMany(
        { _id: trusted({ $in: photoIds }), reviewedAt: null },
        { $set: { reviewedAt: clock.now() } },
      );
      return result.modifiedCount;
    },

    /**
     * An overturned removal (plan 14): the photo is shown again, last in order, if the member hasn't
     * deleted it and still has room. Returns whether it came back.
     */
    async restore(photoId: string): Promise<boolean> {
      const photo = await models.Photo.findOne({ _id: photoId, ...live, status: 'hidden' }).lean<PhotoLean>();
      if (!photo) return false;
      const current = await ownPhotos(photo.ownerId);
      if (current.length >= PHOTO_LIMIT) return false;
      await models.Photo.updateOne(
        { _id: photoId },
        { $set: { status: 'visible', position: current.length, reviewedAt: clock.now() } },
      );
      await renumber(photo.ownerId);
      await promoteMain(photo.ownerId);
      return true;
    },

    /** Manual take-down (`npm run photos:hide`, and moderation's remove action). */
    async hide(photoId: string) {
      const photo = await models.Photo.findOneAndUpdate({ _id: photoId }, { $set: { status: 'hidden' } })
        .select('ownerId')
        .lean<{ ownerId: string }>();
      if (!photo) throw notFound();
      logger.info({ photoId }, 'Photo hidden by an operator');
      await renumber(photo.ownerId);
      await promoteMain(photo.ownerId);
    },

    /**
     * `npm run photos:check-faces`: checks every photo still `unchecked`, one at a time, then applies
     * the main photo rule to each member whose photos changed. Safe to run again.
     */
    async checkUnchecked(): Promise<{ checked: number; failed: number }> {
      if (!faceCounter) return { checked: 0, failed: 0 };
      const rows = await models.Photo.find({
        faceCheck: 'unchecked',
        status: trusted({ $ne: 'hidden' }),
        ...live,
      }).lean<PhotoLean[]>();
      const owners = new Set<string>();
      let failed = 0;
      for (const p of rows) {
        const check = await recheck(p);
        if (check.failed) failed += 1;
        else owners.add(p.ownerId);
      }
      for (const ownerId of owners) {
        // A first photo now known not to be solo is treated like a deleted main photo.
        const first = (await ownPhotos(ownerId))[0];
        if (first && !canBeMain(first)) await promoteMain(ownerId);
      }
      return { checked: rows.length - failed, failed };
    },
  };
}

export type PhotosService = ReturnType<typeof createPhotosService>;
