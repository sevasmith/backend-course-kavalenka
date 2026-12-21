import { createReadStream } from 'node:fs';
import { mkdir, open, rm, unlink } from 'node:fs/promises';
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

/**
 * The private waiting area of saved results (2.4).
 *
 * With `save=true` the result is copied here, under its saved-result key,
 * before the response starts: `<TRANSFORMATION_SAVE_PENDING_DIR>/<key>`.
 * The background save worker later reads the copy, writes it to storage
 * and deletes it. The per-request workspace (`TransformationTempArea`) is
 * no use for this: it is deleted as soon as the response is sent.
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
   * stream. With `found`, the caller must consume or destroy the stream.
   */
  async read(key: string): Promise<StorageReadResult> {
    const target = this.pathOf(key);
    try {
      const handle = await open(target, 'r');
      return { status: 'found', stream: handle.createReadStream() };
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
    const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown';
    if (code === 'ENOENT') {
      return { status: 'not_found' };
    }
    // Only the code: the error message holds the path.
    this.logger.warn(
      `Pending transformation copy ${action} failed, code=${code}`,
    );
    return { status: 'unavailable' };
  }
}
