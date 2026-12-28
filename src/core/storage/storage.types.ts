import type { Readable } from 'node:stream';

/**
 * DI token of the active `StorageAdapter`. Callers inject the interface and
 * never know whether `local-storage` or `s3-storage` is behind it.
 */
export const STORAGE_ADAPTER = Symbol('STORAGE_ADAPTER');

/**
 * The S3 client waits for a slow server with no limit by default. Fail fast
 * instead, so the API can answer 503 while the client is still waiting.
 * Applies to connecting and, separately, to the time from the start of a
 * request to its response headers. For an upload that includes sending the
 * body, so `write()` uses `s3WriteTimeoutMs` instead.
 */
export const S3_TIMEOUT_MS = 5000;

/** The slowest upload we still wait for: 1 MiB/s, about 8 Mbit/s. */
export const S3_MIN_UPLOAD_BYTES_PER_SECOND = 1024 * 1024;

/**
 * Time limit of one upload try: the usual limit plus the time the body needs
 * at the slowest accepted speed. A small avatar still fails after about 5 s,
 * because a user waits for it (1.5); a 50 MiB transformation result, saved
 * in the background (2.4), gets 55 s.
 */
export function s3WriteTimeoutMs(bytes: number): number {
  return (
    S3_TIMEOUT_MS + Math.ceil((bytes / S3_MIN_UPLOAD_BYTES_PER_SECOND) * 1000)
  );
}

/**
 * Tries per S3 call, the first one included. The SDK default is 3, which
 * with the timeout above keeps a user waiting 15 s before a 503. One retry
 * still rides out a single dropped connection; worst case is about 10 s.
 * An upload from a stream has only one try: see `S3StorageAdapter.write()`.
 */
export const S3_MAX_ATTEMPTS = 2;

/**
 * The result of `StorageAdapter.read()` (1.4, "The Photo Storage Boundary").
 *
 * - `found`: the object exists; `stream` yields its bytes. The caller must
 *   consume or destroy the stream, or the file handle / connection leaks.
 *   `size` is the object's real size in bytes, when the storage reports it,
 *   so a caller that knows the expected size can spot a broken object.
 * - `not_found`: there is no object under this key.
 * - `unavailable`: storage could not answer (disk error, network, auth).
 *
 * A result type instead of exceptions, so every caller has to handle all
 * three cases, and none of them can leak a path or bucket name in an error.
 */
export type StorageReadResult =
  | { status: 'found'; stream: Readable; size?: number }
  | { status: 'not_found' }
  | { status: 'unavailable' };

/**
 * The result of `StorageAdapter.delete()`. The course docs use the same
 * three results as `read()`: `found` means the object existed and is now
 * deleted.
 */
export type StorageDeleteResult =
  | { status: 'found' }
  | { status: 'not_found' }
  | { status: 'unavailable' };

/**
 * A file to store without loading it into memory (2.4). `size` is the exact
 * number of bytes `stream` must yield: storage has to know it before the
 * first byte, and it proves that nothing was cut off.
 */
export interface SizedStream {
  stream: Readable;
  size: number;
}

/** What `StorageAdapter.write()` stores: small data whole, a file as a stream. */
export type StorageWriteData = Buffer | SizedStream;

/**
 * The result of `StorageAdapter.write()`.
 *
 * - `written`: the whole object is stored under the key. A reader never
 *   sees a half-written object.
 * - `unavailable`: storage could not store it (disk error, network, auth,
 *   or a key the adapter refuses), or the stream failed or did not have its
 *   `size`. No new object is left under the key.
 *
 * The caller (photo upload, 1.5) answers 503 for `unavailable` and must not
 * point `users.photo_key` at the key.
 */
export type StorageWriteResult =
  | { status: 'written' }
  | { status: 'unavailable' };

/** One stored object, as `StorageAdapter.list()` reports it. */
export interface StorageObjectInfo {
  key: string;
  /** When the object was last written, by the storage's own clock. */
  lastModified: Date;
}

/**
 * The result of `StorageAdapter.list()`.
 *
 * - `listed`: every object whose key starts with the prefix. An empty list
 *   means there are none.
 * - `unavailable`: storage could not answer. Never treated as "empty".
 *
 * Used only by the orphan sweep (1.5), which runs in the background, so
 * the whole list is collected in memory. A bucket with millions of avatars
 * would need a page-by-page version instead.
 */
export type StorageListResult =
  | { status: 'listed'; objects: StorageObjectInfo[] }
  | { status: 'unavailable' };

/**
 * The file storage boundary (task.md, "File storage layer"). The rest of the
 * app knows only an opaque key, never a path, bucket or URL, so the backend
 * (`local-storage` or `s3-storage`) can change without touching the HTTP
 * contract.
 *
 * Implementations never throw for storage problems: they return a result.
 */
export interface StorageAdapter {
  read(key: string): Promise<StorageReadResult>;
  /**
   * Stores `data` under `key`, replacing an object with the same key. Keys
   * are random (1.5), so a replace happens only when a write is repeated.
   *
   * A stream is always consumed or destroyed when this returns, so the caller
   * must open a new one to try again.
   */
  write(key: string, data: StorageWriteData): Promise<StorageWriteResult>;
  delete(key: string): Promise<StorageDeleteResult>;
  /** All objects whose key starts with `prefix`, e.g. `avatars/`. */
  list(prefix: string): Promise<StorageListResult>;
}
