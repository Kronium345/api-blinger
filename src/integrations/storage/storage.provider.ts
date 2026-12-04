import { notConfigured } from '../provider-errors.js';

/**
 * Private object storage port. Objects use random keys; uploads use constrained, short-lived signed
 * URLs; downloads are signed only after visibility checks. The server never fetches arbitrary URLs.
 */
export interface UploadConstraints {
  contentType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic';
  maxBytes: number;
  expiresInSeconds: number;
}

export interface SignedUpload {
  objectKey: string;
  url: string;
  method: 'PUT' | 'POST';
  headers: Record<string, string>;
  fields?: Record<string, string>;
  expiresAt: Date;
}

export interface StoredObjectInfo {
  objectKey: string;
  bytes: number;
  contentType: string;
  checksumSha256: string | undefined;
}

export interface StorageProvider {
  createSignedUpload(objectKey: string, constraints: UploadConstraints): Promise<SignedUpload>;
  /** Returns null if the object does not exist. Never trust client claims of completion. */
  headObject(objectKey: string): Promise<StoredObjectInfo | null>;
  createSignedDownload(
    objectKey: string,
    expiresInSeconds: number,
  ): Promise<{ url: string; expiresAt: Date }>;
  deleteObject(objectKey: string): Promise<void>;
}

export const disabledStorageProvider: StorageProvider = {
  createSignedUpload: () => Promise.reject(notConfigured('storage')),
  headObject: () => Promise.reject(notConfigured('storage')),
  createSignedDownload: () => Promise.reject(notConfigured('storage')),
  deleteObject: () => Promise.reject(notConfigured('storage')),
};
