import { Readable } from 'node:stream';
import type { Connection } from 'mongoose';
import { mongo } from 'mongoose';

/**
 * Where photo bytes live. GridFS today (private, in the existing database); the same interface can
 * front a private S3/R2 bucket later without changing routes or services.
 */
export interface PhotoStorage {
  put(name: string, bytes: Buffer): Promise<mongo.ObjectId>;
  stream(id: mongo.ObjectId): Readable;
  delete(id: mongo.ObjectId): Promise<void>;
}

export function createGridFsPhotoStorage(connection: Connection): PhotoStorage {
  const bucket = () => {
    const db = connection.db;
    if (!db) throw new Error('database is not connected');
    return new mongo.GridFSBucket(db, { bucketName: 'photos' });
  };
  return {
    put: (name, bytes) =>
      new Promise((resolve, reject) => {
        const upload = bucket().openUploadStream(name, { metadata: { contentType: 'image/jpeg' } });
        Readable.from(bytes)
          .pipe(upload)
          .on('error', reject)
          .on('finish', () => {
            resolve(upload.id);
          });
      }),
    stream: (id) => bucket().openDownloadStream(id),
    async delete(id) {
      await bucket()
        .delete(id)
        .catch((error: unknown) => {
          // Already gone is fine (idempotent delete).
          if (!(error instanceof Error && /FileNotFound|not found/i.test(error.message))) throw error;
        });
    },
  };
}
