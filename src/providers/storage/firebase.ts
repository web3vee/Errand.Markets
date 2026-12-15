import 'server-only';
import { getStorage } from 'firebase-admin/storage';
import type { ObjectStore } from '../types';
import { firebaseAdmin } from '../firebase';

/**
 * Cloud Storage for Firebase, used from the server only (Admin SDK; bypasses Storage security rules).
 * Keep the bucket's rules at "deny all" for clients: nothing reads it directly except through
 * the short-lived signed URLs made here. NOT YET RUN against a real Firebase project.
 */
export class FirebaseObjectStore implements ObjectStore {
  readonly key = 'firebase';
  readonly sandbox = false;
  constructor(private readonly bucketName?: string) {}
  private bucket() {
    return getStorage(firebaseAdmin()).bucket(this.bucketName);
  }
  async put(path: string, bytes: Uint8Array, contentType: string) {
    const file = this.bucket().file(path);
    // ifGenerationMatch: 0 → fail instead of overwriting an existing object (same as upsert: false).
    await file.save(Buffer.from(bytes), { contentType, resumable: false, metadata: { cacheControl: 'private, max-age=3600' }, preconditionOpts: { ifGenerationMatch: 0 } });
  }
  async get(path: string) {
    const file = this.bucket().file(path);
    try {
      const [[data], [meta]] = await Promise.all([file.download(), file.getMetadata()]);
      return { bytes: new Uint8Array(data), contentType: meta.contentType || 'application/octet-stream' };
    } catch (e) {
      if ((e as { code?: number }).code === 404) return null;
      throw e;
    }
  }
  async delete(path: string) {
    await this.bucket().file(path).delete({ ignoreNotFound: true });
  }
  async signedUrl(path: string, ttlSeconds: number) {
    try {
      const [url] = await this.bucket().file(path).getSignedUrl({ version: 'v4', action: 'read', expires: Date.now() + ttlSeconds * 1000 });
      return url;
    } catch {
      return null;
    }
  }
}
