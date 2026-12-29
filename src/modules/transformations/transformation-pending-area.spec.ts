import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  mkdir,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';

import { Logger } from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';
import { generateSavedResultKey } from './saved-result-key';
import { TransformationPendingArea } from './transformation-pending-area';

async function readAll(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

describe('TransformationPendingArea', () => {
  let base: string;
  let root: string;
  let source: string;
  let area: TransformationPendingArea;

  beforeEach(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), 'transformation-pending-'));
    // A nested root, so the test also proves it is created at startup.
    root = path.join(base, 'nested', 'pending');
    source = path.join(base, 'output');
    await writeFile(source, '{"a":"1"}');
    const config = { get: () => root } as unknown as ConfigService;
    area = new TransformationPendingArea(config);
    await area.onModuleInit();
  });

  afterEach(async () => {
    await chmod(path.join(root, 'transformations'), 0o700).catch(
      () => undefined,
    );
    await rm(base, { recursive: true, force: true });
  });

  const copies = () => readdir(path.join(root, 'transformations'));

  describe('onModuleInit', () => {
    it('creates the folder of the key prefix, private to the app user', async () => {
      const info = await stat(path.join(root, 'transformations'));

      expect(info.isDirectory()).toBe(true);
      expect(info.mode & 0o777).toBe(0o700);
    });

    it('accepts folders that already exist', async () => {
      await expect(area.onModuleInit()).resolves.toBeUndefined();
    });
  });

  describe('put', () => {
    it('copies the file under its key, private to the app user', async () => {
      const key = generateSavedResultKey();

      await area.put(key, source);

      const copy = path.join(root, key);
      expect(await readFile(copy, 'utf8')).toBe('{"a":"1"}');
      expect((await stat(copy)).mode & 0o777).toBe(0o600);
      // A copy, not a move: the workspace still streams the original.
      expect(await readFile(source, 'utf8')).toBe('{"a":"1"}');
    });

    it('never overwrites a copy under the same key', async () => {
      const key = generateSavedResultKey();
      await area.put(key, source);
      await writeFile(source, 'other');

      await expect(area.put(key, source)).rejects.toMatchObject({
        code: 'EEXIST',
      });
      expect(await readFile(path.join(root, key), 'utf8')).toBe('{"a":"1"}');
    });

    it('rejects and leaves nothing when the source is missing', async () => {
      await expect(
        area.put(generateSavedResultKey(), path.join(base, 'missing')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await copies()).toEqual([]);
    });

    it('rejects when the folder cannot be written', async () => {
      await chmod(path.join(root, 'transformations'), 0o500);

      await expect(
        area.put(generateSavedResultKey(), source),
      ).rejects.toMatchObject({ code: 'EACCES' });
    });

    it('refuses a value that is not a saved-result key', async () => {
      await expect(
        area.put('transformations/../escape', source),
      ).rejects.toThrow('Not a saved-result key');
      await expect(stat(path.join(root, 'escape'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
  });

  describe('listKeys', () => {
    it('lists the copies and nothing else in the folder', async () => {
      const keys = [generateSavedResultKey(), generateSavedResultKey()];
      for (const key of keys) {
        await area.put(key, source);
      }
      const folder = path.join(root, 'transformations');
      await writeFile(path.join(folder, '.DS_Store'), 'x');
      await writeFile(path.join(root, `${keys[0]}.tmp`), 'x');
      await mkdir(path.join(folder, 'a'.repeat(32)));

      const result = await area.listKeys();

      expect(result.status).toBe('listed');
      expect(result.status === 'listed' && result.keys.sort()).toEqual(
        keys.sort(),
      );
    });

    it('is unavailable when the folder is gone, and logs no path', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      await rm(path.join(root, 'transformations'), { recursive: true });

      await expect(area.listKeys()).resolves.toEqual({ status: 'unavailable' });

      expect(warn.mock.calls).toEqual([
        ['Pending transformation copy list failed, code=ENOENT'],
      ]);
      warn.mockRestore();
    });
  });

  describe('ageMs', () => {
    it('is the time since the last write', async () => {
      const key = generateSavedResultKey();
      await area.put(key, source);
      expect(await area.ageMs(key)).toBeLessThan(60_000);

      const hourAgo = new Date(Date.now() - 3_600_000);
      await utimes(path.join(root, key), hourAgo, hourAgo);
      const age = await area.ageMs(key);
      expect(age).toBeGreaterThanOrEqual(3_600_000);
      expect(age).toBeLessThan(3_660_000);
    });

    it('is null for a missing copy', async () => {
      await expect(area.ageMs(generateSavedResultKey())).resolves.toBeNull();
    });
  });

  describe('read', () => {
    it('streams the copy under its key', async () => {
      const key = generateSavedResultKey();
      await area.put(key, source);

      const result = await area.read(key);

      expect(result.status).toBe('found');
      if (result.status === 'found') {
        expect(result.size).toBe(9);
        expect(await readAll(result.stream)).toBe('{"a":"1"}');
      }
    });

    it('is not_found for a missing copy', async () => {
      await expect(area.read(generateSavedResultKey())).resolves.toEqual({
        status: 'not_found',
      });
    });

    it('is unavailable when the copy cannot be opened', async () => {
      const key = generateSavedResultKey();
      await area.put(key, source);
      await chmod(path.join(root, key), 0o000);

      await expect(area.read(key)).resolves.toEqual({ status: 'unavailable' });
    });

    it('refuses a value that is not a saved-result key', async () => {
      await expect(
        area.read('avatars/0123456789abcdef0123456789abcdef.webp'),
      ).rejects.toThrow('Not a saved-result key');
    });
  });

  describe('delete', () => {
    it('deletes the copy and leaves the others', async () => {
      const key = generateSavedResultKey();
      const other = generateSavedResultKey();
      await area.put(key, source);
      await area.put(other, source);

      await expect(area.delete(key)).resolves.toEqual({ status: 'found' });

      expect(await copies()).toEqual([path.basename(other)]);
    });

    it('is not_found for a missing copy, so it can run twice', async () => {
      const key = generateSavedResultKey();
      await area.put(key, source);
      await area.delete(key);

      await expect(area.delete(key)).resolves.toEqual({ status: 'not_found' });
    });

    it('is unavailable when the copy cannot be deleted', async () => {
      const key = generateSavedResultKey();
      await area.put(key, source);
      // A read-only folder: its entries can't be removed.
      await chmod(path.join(root, 'transformations'), 0o500);

      await expect(area.delete(key)).resolves.toEqual({
        status: 'unavailable',
      });
    });

    it('refuses a value that is not a saved-result key', async () => {
      await expect(area.delete('../output')).rejects.toThrow(
        'Not a saved-result key',
      );
      expect(await readFile(source, 'utf8')).toBe('{"a":"1"}');
    });
  });
});
