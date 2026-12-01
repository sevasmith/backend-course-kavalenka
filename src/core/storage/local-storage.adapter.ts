import { access, open, unlink } from 'node:fs/promises';
import path from 'node:path';

import type {
  StorageAdapter,
  StorageDeleteResult,
  StorageReadResult,
} from './storage.types';

/** Errors that mean "no such file" rather than "storage is broken". */
const MISSING_FILE_CODES = new Set(['ENOENT', 'ENOTDIR']);

const isMissingFile = (error: unknown): boolean =>
  MISSING_FILE_CODES.has((error as NodeJS.ErrnoException)?.code ?? '');

/**
 * `local-storage`: keeps objects as files in one folder. Only for local
 * development and test stands (task.md): the files live on one machine, so
 * several API instances would not see each other's objects.
 *
 * A key maps to `<root>/<key>`. Keys come from our own database, but the
 * adapter still refuses any key that would point outside the root folder
 * (`../`, an absolute path), so a bad row can never read or delete other
 * files on the server.
 */
export class LocalStorageAdapter implements StorageAdapter {
  private readonly root: string;

  constructor(rootDir: string) {
    this.root = path.resolve(rootDir);
  }

  async read(key: string): Promise<StorageReadResult> {
    const filePath = this.resolveKey(key);
    if (!filePath) {
      return { status: 'not_found' };
    }

    try {
      // Open first, then stream from the open handle. `createReadStream(path)`
      // opens the file lazily and reports a missing file only later, as a
      // stream error, when the HTTP response may have already started.
      const handle = await open(filePath, 'r');
      try {
        if (!(await handle.stat()).isFile()) {
          await handle.close();
          return { status: 'not_found' };
        }
      } catch {
        await handle.close();
        return { status: 'unavailable' };
      }
      // The stream closes the handle when it ends, fails or is destroyed.
      return { status: 'found', stream: handle.createReadStream() };
    } catch (error) {
      return this.missingOrUnavailable(error);
    }
  }

  async delete(key: string): Promise<StorageDeleteResult> {
    const filePath = this.resolveKey(key);
    if (!filePath) {
      return { status: 'not_found' };
    }

    try {
      await unlink(filePath);
      return { status: 'found' };
    } catch (error) {
      return this.missingOrUnavailable(error);
    }
  }

  /**
   * The absolute path for a key, or `null` when the key is empty or would
   * leave the root folder. Such a key cannot name an object in this
   * storage, so callers get `not_found`.
   */
  private resolveKey(key: string): string | null {
    if (!key || key.includes('\0') || path.isAbsolute(key)) {
      return null;
    }
    const filePath = path.resolve(this.root, key);
    return filePath.startsWith(this.root + path.sep) ? filePath : null;
  }

  /**
   * A missing file is `not_found`, unless the root folder itself is gone:
   * then the storage is misconfigured or unmounted, and every key would look
   * missing, so it is `unavailable`. Any other error is `unavailable` too.
   */
  private async missingOrUnavailable(
    error: unknown,
  ): Promise<{ status: 'not_found' } | { status: 'unavailable' }> {
    if (isMissingFile(error) && (await this.rootExists())) {
      return { status: 'not_found' };
    }
    return { status: 'unavailable' };
  }

  private async rootExists(): Promise<boolean> {
    try {
      await access(this.root);
      return true;
    } catch {
      return false;
    }
  }
}
