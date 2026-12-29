import { randomUUID } from 'node:crypto';
import {
  access,
  mkdir,
  open,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { sizeCheckedStream } from './size-checked-stream';
import type {
  SizedStream,
  StorageAdapter,
  StorageDeleteResult,
  StorageListResult,
  StorageObjectInfo,
  StorageReadResult,
  StorageWriteData,
  StorageWriteResult,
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
      let size: number;
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          await handle.close();
          return { status: 'not_found' };
        }
        size = info.size;
      } catch {
        await handle.close();
        return { status: 'unavailable' };
      }
      // The stream closes the handle when it ends, fails or is destroyed.
      return { status: 'found', stream: handle.createReadStream(), size };
    } catch (error) {
      return this.missingOrUnavailable(error);
    }
  }

  /**
   * Writes to a temporary file next to the target, then renames it. A rename
   * in one folder is atomic, so a parallel `read()` sees either no file or
   * the whole file, and a crash mid-write leaves only a `.tmp` file, never
   * a broken object under the real key. A stream is renamed only if it had
   * exactly its `size`.
   */
  async write(
    key: string,
    data: StorageWriteData,
  ): Promise<StorageWriteResult> {
    if (!Buffer.isBuffer(data)) {
      // The stream may fail before `writeStream` listens to it, and an error
      // nobody listens to would crash the process. It is seen there anyway.
      data.stream.on('error', () => undefined);
    }
    try {
      return await this.writeAtomically(key, data);
    } finally {
      if (!Buffer.isBuffer(data)) {
        data.stream.destroy();
      }
    }
  }

  private async writeAtomically(
    key: string,
    data: StorageWriteData,
  ): Promise<StorageWriteResult> {
    const filePath = this.resolveKey(key);
    // A key outside the root can't be stored. Our keys are generated, so
    // this is a bug; the caller treats it like any other failed write.
    if (!filePath) {
      return { status: 'unavailable' };
    }
    // Without this check, `mkdir({ recursive: true })` would quietly create
    // a missing (unmounted, misconfigured) root, and files would land in a
    // folder nobody reads.
    if (!(await this.rootExists())) {
      return { status: 'unavailable' };
    }

    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      // Keys may have a folder prefix, e.g. `avatars/<id>.webp`.
      await mkdir(path.dirname(filePath), { recursive: true });
      // `wx`: fail instead of overwriting, in case the name is ever reused.
      if (Buffer.isBuffer(data)) {
        await writeFile(tmpPath, data, { flag: 'wx' });
      } else {
        await this.writeStream(tmpPath, data);
      }
      await rename(tmpPath, filePath);
      return { status: 'written' };
    } catch {
      // Best effort: the temp file may not exist if the write never started.
      await unlink(tmpPath).catch(() => undefined);
      return { status: 'unavailable' };
    }
  }

  /**
   * Fails unless exactly `data.size` bytes were written. The file is opened
   * first: a stream that fails at once can't leave a file created after the
   * caller's cleanup.
   */
  private async writeStream(
    filePath: string,
    data: SizedStream,
  ): Promise<void> {
    const handle = await open(filePath, 'wx');
    // The write stream closes the handle when it ends, fails or is destroyed.
    await pipeline(sizeCheckedStream(data), handle.createWriteStream());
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
   * Walks only the folder the prefix names (`avatars/` → `<root>/avatars`)
   * and returns its files with their modification time. Keys always use
   * `/`, whatever the OS separator is, so they match `users.photo_key`.
   *
   * Leftover `.tmp` files from a crashed `write()` are listed too: they are
   * objects no profile points to, so the orphan sweep removes them as well.
   */
  async list(prefix: string): Promise<StorageListResult> {
    if (!(await this.rootExists())) {
      return { status: 'unavailable' };
    }

    const folder = prefix.slice(0, prefix.lastIndexOf('/') + 1);
    const folderPath = folder ? this.resolveKey(folder) : this.root;
    if (!folderPath) {
      return { status: 'listed', objects: [] };
    }

    try {
      const entries = await readdir(folderPath, {
        recursive: true,
        withFileTypes: true,
      });
      const objects: StorageObjectInfo[] = [];
      for (const entry of entries) {
        if (!entry.isFile()) {
          continue;
        }
        const filePath = path.join(entry.parentPath, entry.name);
        const key = path
          .relative(this.root, filePath)
          .split(path.sep)
          .join('/');
        if (!key.startsWith(prefix)) {
          continue;
        }
        const info = await this.statIfExists(filePath);
        if (info) {
          objects.push({ key, lastModified: info.mtime });
        }
      }
      return { status: 'listed', objects };
    } catch (error) {
      // No folder yet (no photo was ever uploaded) is an empty list, as
      // long as the root itself is there.
      const missing = await this.missingOrUnavailable(error);
      return missing.status === 'not_found'
        ? { status: 'listed', objects: [] }
        : missing;
    }
  }

  /**
   * `null` when the file was deleted between `readdir` and `stat` (the
   * cleanup worker runs in parallel). Other errors are thrown.
   */
  private async statIfExists(
    filePath: string,
  ): Promise<{ mtime: Date } | null> {
    try {
      return await stat(filePath);
    } catch (error) {
      if (isMissingFile(error)) {
        return null;
      }
      throw error;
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
