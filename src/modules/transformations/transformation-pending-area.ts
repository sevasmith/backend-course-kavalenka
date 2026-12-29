import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import type {
  StorageDeleteResult,
  StorageReadResult,
} from '@/core/storage/storage.types';
import { createPrivateWriteStream } from './limited-file-write-stream';
import { isSavedResultKey, SAVED_RESULT_KEY_PREFIX } from './saved-result-key';

/** Only the app's own user may open the folders. */
const DIR_MODE = 0o700;

/** The copies in this folder. `unavailable`: the folder can't be read now. */
export type PendingCopyList =
  | { status: 'listed'; keys: string[] }
  | { status: 'unavailable' };

/**
 * The private waiting area of saved results (2.4).
 *
 * With `save=true` the result is copied here, under its saved-result key,
 * before the response starts: `<TRANSFORMATION_SAVE_PENDING_DIR>/<key>`.
 * The background save worker later reads the copy, writes it to storage
 * and deletes it. The per-request workspace (`TransformationTempArea`) is
 * no use for this: it is deleted as soon as the response is sent.
 *
 * The folder belongs to one instance: its save worker saves only the copies
 * it finds here (`listKeys`), and no other instance needs to see them.
 *
 * Keys come from the server (`generateSavedResultKey`) and are checked
 * before they become paths, so the area never reads or deletes a file
 * outside its folder. Paths never go to the client or the logs.
 *
 * Read and delete use the storage result types, so the worker and the
 * eraser handle a missing copy and a broken disk the same way as storage.
 */
@Injectable()
export class TransformationPendingArea implements OnModuleInit {
  private readonly logger = new Logger(TransformationPendingArea.name);
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = path.resolve(config.get('TRANSFORMATION_SAVE_PENDING_DIR'));
  }

  /**
   * The keys of all copies in the folder, in no particular order. Names only,
   * so even a very full folder is cheap to list.
   *
   * A listed copy may still be being written: `put()` writes under the final
   * name. It has no row yet, so the save worker does not touch it. Files with
   * another name are not ours: they are never listed, saved or deleted.
   */
  async listKeys(): Promise<PendingCopyList> {
    try {
      const entries = await readdir(
        path.join(this.root, SAVED_RESULT_KEY_PREFIX),
        { withFileTypes: true },
      );
      return {
        status: 'listed',
        keys: entries
          .filter((entry) => entry.isFile())
          .map((entry) => `${SAVED_RESULT_KEY_PREFIX}${entry.name}`)
          .filter(isSavedResultKey),
      };
    } catch (error) {
      this.warn(error, 'list');
      return { status: 'unavailable' };
    }
  }

  /** How long ago the copy was last written, ms; `null` if it can't be read. */
  async ageMs(key: string): Promise<number | null> {
    const target = this.pathOf(key);
    try {
      return Date.now() - (await stat(target)).mtimeMs;
    } catch {
      return null;
    }
  }

  /** Creates the folders at startup; the app doesn't start without them. */
  async onModuleInit(): Promise<void> {
    await mkdir(path.join(this.root, SAVED_RESULT_KEY_PREFIX), {
      recursive: true,
      mode: DIR_MODE,
    });
  }

  /**
   * Copies the file at `sourcePath` (the workspace's `output`) under `key`.
   * Never overwrites: a key is used once. On any failure the partial copy
   * is removed and the error is thrown, so the caller can record `error`
   * instead of `pending`.
   */
  async put(key: string, sourcePath: string): Promise<void> {
    const target = this.pathOf(key);
    try {
      await pipeline(
        createReadStream(sourcePath),
        createPrivateWriteStream(target),
      );
    } catch (error) {
      // `EEXIST` means the file is not ours: leave it.
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        await rm(target, { force: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * Opens the copy under `key`. The file is opened before returning, so a
   * missing copy is `not_found` here and not an error in the middle of the
   * stream. With `found`, the caller must consume or destroy the stream, and
   * `size` is the size of the file on disk.
   */
  async read(key: string): Promise<StorageReadResult> {
    const target = this.pathOf(key);
    try {
      const handle = await open(target, 'r');
      try {
        const { size } = await handle.stat();
        return { status: 'found', stream: handle.createReadStream(), size };
      } catch (error) {
        await handle.close();
        throw error;
      }
    } catch (error) {
      return this.failure(error, 'read');
    }
  }

  /** Deletes the copy under `key`. A missing copy is `not_found`, not an error. */
  async delete(key: string): Promise<StorageDeleteResult> {
    const target = this.pathOf(key);
    try {
      await unlink(target);
      return { status: 'found' };
    } catch (error) {
      return this.failure(error, 'delete');
    }
  }

  private pathOf(key: string): string {
    if (!isSavedResultKey(key)) {
      // Keys come only from `generateSavedResultKey`: another value is a bug.
      throw new Error('Not a saved-result key');
    }
    return path.join(this.root, key);
  }

  private failure(
    error: unknown,
    action: 'read' | 'delete',
  ): { status: 'not_found' } | { status: 'unavailable' } {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { status: 'not_found' };
    }
    this.warn(error, action);
    return { status: 'unavailable' };
  }

  /** Only the code: the error message holds the path. */
  private warn(error: unknown, action: 'list' | 'read' | 'delete'): void {
    const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown';
    this.logger.warn(
      `Pending transformation copy ${action} failed, code=${code}`,
    );
  }
}
