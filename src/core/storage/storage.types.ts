import type { Readable } from 'node:stream';

/**
 * The result of `StorageAdapter.read()` (1.4, "The Photo Storage Boundary").
 *
 * - `found`: the object exists; `stream` yields its bytes. The caller must
 *   consume or destroy the stream, or the file handle / connection leaks.
 * - `not_found`: there is no object under this key.
 * - `unavailable`: storage could not answer (disk error, network, auth).
 *
 * A result type instead of exceptions, so every caller has to handle all
 * three cases, and none of them can leak a path or bucket name in an error.
 */
export type StorageReadResult =
  | { status: 'found'; stream: Readable }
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
 * The file storage boundary (task.md, "File storage layer"). The rest of the
 * app knows only an opaque key, never a path, bucket or URL, so the backend
 * (`local-storage` or `s3-storage`) can change without touching the HTTP
 * contract.
 *
 * Implementations never throw for storage problems: they return a result.
 */
export interface StorageAdapter {
  read(key: string): Promise<StorageReadResult>;
  delete(key: string): Promise<StorageDeleteResult>;
}
