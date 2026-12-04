import type { Clock } from '../../lib/clock.js';
import { systemClock } from '../../lib/clock.js';
import type { StorageProvider, StoredObjectInfo } from './storage.provider.js';

/** In-memory storage for development and tests. URLs point at a non-routable `.invalid` host. */
export function createMockStorageProvider(clock: Clock = systemClock) {
  const objects = new Map<string, StoredObjectInfo>();
  const expiry = (seconds: number) => new Date(clock.now().getTime() + seconds * 1000);

  const provider: StorageProvider & { putForTest(info: StoredObjectInfo): void } = {
    createSignedUpload(objectKey, constraints) {
      return Promise.resolve({
        objectKey,
        url: `https://storage.mock.invalid/upload/${encodeURIComponent(objectKey)}`,
        method: 'PUT',
        headers: { 'Content-Type': constraints.contentType },
        expiresAt: expiry(constraints.expiresInSeconds),
      });
    },
    headObject(objectKey) {
      return Promise.resolve(objects.get(objectKey) ?? null);
    },
    createSignedDownload(objectKey, expiresInSeconds) {
      return Promise.resolve({
        url: `https://storage.mock.invalid/download/${encodeURIComponent(objectKey)}`,
        expiresAt: expiry(expiresInSeconds),
      });
    },
    deleteObject(objectKey) {
      objects.delete(objectKey);
      return Promise.resolve();
    },
    putForTest(info) {
      objects.set(info.objectKey, info);
    },
  };
  return provider;
}
