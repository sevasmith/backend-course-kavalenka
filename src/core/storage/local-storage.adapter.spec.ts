import { createReadStream } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { LocalStorageAdapter } from './local-storage.adapter';

const readAll = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
};

describe('LocalStorageAdapter', () => {
  let tmp: string;
  let root: string;
  let adapter: LocalStorageAdapter;

  beforeEach(async () => {
    // `root` sits inside `tmp`, so a file next to it is "outside the root".
    tmp = await mkdtemp(path.join(os.tmpdir(), 'local-storage-'));
    root = path.join(tmp, 'root');
    await mkdir(root);
    adapter = new LocalStorageAdapter(root);
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  describe('read', () => {
    it('streams the bytes of an existing object', async () => {
      const bytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0xff]);
      await writeFile(path.join(root, 'photo.webp'), bytes);

      const result = await adapter.read('photo.webp');

      expect(result.status).toBe('found');
      if (result.status === 'found') {
        expect(result.size).toBe(bytes.length);
        expect(await readAll(result.stream)).toEqual(bytes);
      }
    });

    it('reads a key with a folder prefix', async () => {
      await mkdir(path.join(root, 'avatars'));
      await writeFile(path.join(root, 'avatars', 'a.webp'), 'x');

      const result = await adapter.read('avatars/a.webp');

      expect(result.status).toBe('found');
      if (result.status === 'found') {
        result.stream.destroy();
      }
    });

    it('returns not_found for a missing object', async () => {
      expect(await adapter.read('missing.webp')).toEqual({
        status: 'not_found',
      });
    });

    it('returns not_found when a key part is a file, not a folder', async () => {
      await writeFile(path.join(root, 'file'), 'x');

      expect(await adapter.read('file/photo.webp')).toEqual({
        status: 'not_found',
      });
    });

    it('returns not_found for a folder', async () => {
      await mkdir(path.join(root, 'avatars'));

      expect(await adapter.read('avatars')).toEqual({ status: 'not_found' });
    });

    it.each([
      ['a parent path', '../secret.txt'],
      ['a nested parent path', 'avatars/../../secret.txt'],
      ['an absolute path', '/etc/passwd'],
      ['the root itself', '.'],
      ['an empty key', ''],
      ['a NUL byte', 'photo\0.webp'],
    ])('never reads outside the root: %s', async (_case, key) => {
      await writeFile(path.join(tmp, 'secret.txt'), 'secret');

      expect(await adapter.read(key)).toEqual({ status: 'not_found' });
    });

    it('does not escape into a sibling folder with the same prefix', async () => {
      // `<tmp>/root-other` starts with the string `<tmp>/root`.
      await mkdir(path.join(tmp, 'root-other'));
      await writeFile(path.join(tmp, 'root-other', 'x.webp'), 'x');

      expect(await adapter.read('../root-other/x.webp')).toEqual({
        status: 'not_found',
      });
    });

    it('returns unavailable when the root folder is missing', async () => {
      const broken = new LocalStorageAdapter(path.join(tmp, 'no-such-dir'));

      expect(await broken.read('photo.webp')).toEqual({
        status: 'unavailable',
      });
    });

    it('returns unavailable when the file cannot be opened', async () => {
      const file = path.join(root, 'locked.webp');
      await writeFile(file, 'x', { mode: 0o000 });

      const result = await adapter.read('locked.webp');

      // Root ignores file permissions, so this check is meaningless there.
      if (process.getuid?.() !== 0) {
        expect(result).toEqual({ status: 'unavailable' });
      }
    });
  });

  describe('write', () => {
    const bytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0xff]);

    it('stores the bytes so read() returns them', async () => {
      expect(await adapter.write('photo.webp', bytes)).toEqual({
        status: 'written',
      });

      const result = await adapter.read('photo.webp');
      expect(result.status).toBe('found');
      if (result.status === 'found') {
        expect(await readAll(result.stream)).toEqual(bytes);
      }
    });

    it('creates the folders of a key with a prefix', async () => {
      await adapter.write('avatars/2026/a.webp', bytes);

      expect(
        await readFile(path.join(root, 'avatars', '2026', 'a.webp')),
      ).toEqual(bytes);
    });

    it('replaces an object with the same key', async () => {
      await adapter.write('photo.webp', Buffer.from('old'));

      await adapter.write('photo.webp', bytes);

      expect(await readFile(path.join(root, 'photo.webp'))).toEqual(bytes);
    });

    it('leaves no temporary file behind', async () => {
      await adapter.write('photo.webp', bytes);

      expect(await readdir(root)).toEqual(['photo.webp']);
    });

    it.each([
      ['a parent path', '../secret.txt'],
      ['an absolute path', path.join(os.tmpdir(), 'abs.webp')],
      ['the root itself', '.'],
      ['an empty key', ''],
      ['a NUL byte', 'photo\0.webp'],
    ])('never writes outside the root: %s', async (_case, key) => {
      expect(await adapter.write(key, bytes)).toEqual({
        status: 'unavailable',
      });
      expect(await readdir(tmp)).toEqual(['root']);
    });

    it('returns unavailable and does not create a missing root', async () => {
      const missing = path.join(tmp, 'no-such-dir');
      const broken = new LocalStorageAdapter(missing);

      expect(await broken.write('photo.webp', bytes)).toEqual({
        status: 'unavailable',
      });
      expect(await readdir(tmp)).not.toContain('no-such-dir');
    });

    it('returns unavailable and cleans up when the write fails', async () => {
      // Root ignores file permissions, so this check is meaningless there.
      if (process.getuid?.() === 0) {
        return;
      }
      await chmod(root, 0o500);
      try {
        expect(await adapter.write('photo.webp', bytes)).toEqual({
          status: 'unavailable',
        });
      } finally {
        await chmod(root, 0o700);
      }
      expect(await readdir(root)).toEqual([]);
    });
  });

  describe('write, from a stream', () => {
    /** A real file stream: the adapter must leave no file open. */
    const openSource = async (content: string) => {
      const file = path.join(tmp, 'source');
      await writeFile(file, content);
      const stream = createReadStream(file, { highWaterMark: 1024 });
      const closed = new Promise<void>((resolve) =>
        stream.once('close', resolve),
      );
      return { stream, closed };
    };

    it('stores exactly the bytes of the stream and closes it', async () => {
      const content = 'x'.repeat(10_000);
      const { stream, closed } = await openSource(content);

      expect(
        await adapter.write('results/a', { stream, size: content.length }),
      ).toEqual({ status: 'written' });

      await closed;
      expect(await readFile(path.join(root, 'results', 'a'), 'utf8')).toBe(
        content,
      );
      expect(await readdir(path.join(root, 'results'))).toEqual(['a']);
    });

    it.each([
      ['shorter than its size', 10_001],
      ['longer than its size', 9_999],
    ])(
      'keeps the old object and no temporary file for a stream %s',
      async (_case, size) => {
        await adapter.write('a', Buffer.from('old'));
        const { stream, closed } = await openSource('x'.repeat(10_000));

        expect(await adapter.write('a', { stream, size })).toEqual({
          status: 'unavailable',
        });

        await closed;
        expect(await readdir(root)).toEqual(['a']);
        expect(await readFile(path.join(root, 'a'), 'utf8')).toBe('old');
      },
    );

    it('leaves nothing when the stream breaks in the middle or at once', async () => {
      let reads = 0;
      const middle = new Readable({
        read() {
          reads += 1;
          if (reads === 1) {
            this.push('x');
          } else {
            this.destroy(new Error('EIO'));
          }
        },
      });
      expect(await adapter.write('a', { stream: middle, size: 10 })).toEqual({
        status: 'unavailable',
      });

      // Before the adapter opened its file: must not be an unhandled error.
      const atOnce = new Readable({ read: () => undefined });
      const writing = adapter.write('a', { stream: atOnce, size: 10 });
      atOnce.destroy(new Error('EIO'));
      expect(await writing).toEqual({ status: 'unavailable' });

      expect(await readdir(root)).toEqual([]);
    });

    it.each([
      ['the key is refused', '../a'],
      ['the target can not be written', 'file/a'],
    ])('closes the stream when %s', async (_case, key) => {
      await writeFile(path.join(root, 'file'), 'not a folder');
      const { stream, closed } = await openSource('x');

      expect(await adapter.write(key, { stream, size: 1 })).toEqual({
        status: 'unavailable',
      });
      await closed;
    });
  });

  describe('delete', () => {
    it('deletes an existing object', async () => {
      await writeFile(path.join(root, 'photo.webp'), 'x');

      expect(await adapter.delete('photo.webp')).toEqual({ status: 'found' });
      expect(await readdir(root)).toEqual([]);
    });

    it('returns not_found for a missing object', async () => {
      expect(await adapter.delete('missing.webp')).toEqual({
        status: 'not_found',
      });
    });

    it('is safe to repeat', async () => {
      await writeFile(path.join(root, 'photo.webp'), 'x');

      await adapter.delete('photo.webp');

      expect(await adapter.delete('photo.webp')).toEqual({
        status: 'not_found',
      });
    });

    it('never deletes outside the root', async () => {
      const secret = path.join(tmp, 'secret.txt');
      await writeFile(secret, 'secret');

      expect(await adapter.delete('../secret.txt')).toEqual({
        status: 'not_found',
      });
      expect(await readdir(tmp)).toContain('secret.txt');
    });

    it('returns unavailable when the root folder is missing', async () => {
      const broken = new LocalStorageAdapter(path.join(tmp, 'no-such-dir'));

      expect(await broken.delete('photo.webp')).toEqual({
        status: 'unavailable',
      });
    });
  });

  describe('list', () => {
    it('lists files under the prefix with / keys and their mtime', async () => {
      await mkdir(path.join(root, 'avatars', 'nested'), { recursive: true });
      await writeFile(path.join(root, 'avatars', 'a.webp'), 'x');
      await writeFile(path.join(root, 'avatars', 'nested', 'b.webp'), 'x');
      await writeFile(path.join(root, 'other.webp'), 'x');
      const old = new Date('2026-01-01T00:00:00Z');
      await utimes(path.join(root, 'avatars', 'a.webp'), old, old);

      const result = await adapter.list('avatars/');

      expect(result.status).toBe('listed');
      if (result.status === 'listed') {
        const byKey = new Map(
          result.objects.map((o) => [o.key, o.lastModified]),
        );
        expect([...byKey.keys()].sort()).toEqual([
          'avatars/a.webp',
          'avatars/nested/b.webp',
        ]);
        expect(byKey.get('avatars/a.webp')).toEqual(old);
      }
    });

    it('is an empty list when the prefix folder does not exist yet', async () => {
      expect(await adapter.list('avatars/')).toEqual({
        status: 'listed',
        objects: [],
      });
    });

    it('never lists outside the root', async () => {
      await writeFile(path.join(tmp, 'secret.txt'), 'secret');

      expect(await adapter.list('../')).toEqual({
        status: 'listed',
        objects: [],
      });
    });

    it('returns unavailable when the root folder is missing', async () => {
      const broken = new LocalStorageAdapter(path.join(tmp, 'no-such-dir'));

      expect(await broken.list('avatars/')).toEqual({ status: 'unavailable' });
    });

    it('returns unavailable when the folder cannot be read', async () => {
      await mkdir(path.join(root, 'avatars'));
      await chmod(path.join(root, 'avatars'), 0o000);

      try {
        expect(await adapter.list('avatars/')).toEqual({
          status: 'unavailable',
        });
      } finally {
        await chmod(path.join(root, 'avatars'), 0o755);
      }
    });
  });
});
