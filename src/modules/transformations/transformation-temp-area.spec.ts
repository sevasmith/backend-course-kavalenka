import { chmod, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';
import { ResultTooLargeError } from './limited-file-write-stream';
import {
  TransformationTempArea,
  type TempWorkspace,
} from './transformation-temp-area';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('TransformationTempArea', () => {
  let base: string;
  let root: string;
  let area: TransformationTempArea;

  beforeEach(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), 'transformation-tmp-'));
    // A nested root, so the test also proves it is created at startup.
    root = path.join(base, 'nested', 'tmp');
    const config = {
      get: () => root,
    } as unknown as ConfigService;
    area = new TransformationTempArea(config);
    await area.onModuleInit();
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const listRoot = () => readdir(root);

  describe('onModuleInit', () => {
    it('creates the root folder, private to the app user', async () => {
      const info = await stat(root);

      expect(info.isDirectory()).toBe(true);
      expect(info.mode & 0o777).toBe(0o700);
    });

    it('accepts a root that already exists', async () => {
      await expect(area.onModuleInit()).resolves.toBeUndefined();
    });
  });

  describe('createWorkspace', () => {
    it('makes a folder with a random name per attempt', async () => {
      const first = await area.createWorkspace();
      const second = await area.createWorkspace();

      const names = await listRoot();
      expect(names).toHaveLength(2);
      for (const name of names) {
        expect(name).toMatch(UUID_PATTERN);
      }
      expect(first.inputPath).not.toBe(second.inputPath);
      expect(path.basename(first.inputPath)).toBe('input');
      expect(path.basename(first.outputPath)).toBe('output');
    });

    it('is 503 when the root is gone, and does not recreate it', async () => {
      await rm(root, { recursive: true });

      await expect(area.createWorkspace()).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  describe('TempWorkspace', () => {
    let workspace: TempWorkspace;

    beforeEach(async () => {
      workspace = await area.createWorkspace();
    });

    describe('writeInput', () => {
      it('writes the stream to a private input file', async () => {
        await workspace.writeInput(Readable.from([Buffer.from('a,b\n1,2')]));

        expect(await readFile(workspace.inputPath, 'utf8')).toBe('a,b\n1,2');
        expect((await stat(workspace.inputPath)).mode & 0o777).toBe(0o600);
      });

      it('rejects when the source stream fails', async () => {
        const broken = new Readable({
          read() {
            this.destroy(new Error('connection reset'));
          },
        });

        await expect(workspace.writeInput(broken)).rejects.toThrow(
          'connection reset',
        );
      });

      it('never overwrites an existing input', async () => {
        await workspace.writeInput(Readable.from([Buffer.from('first')]));

        await expect(
          workspace.writeInput(Readable.from([Buffer.from('second')])),
        ).rejects.toMatchObject({ code: 'EEXIST' });
        expect(await readFile(workspace.inputPath, 'utf8')).toBe('first');
      });
    });

    describe('openOutput', () => {
      it('writes a result up to exactly the limit', async () => {
        const output = workspace.openOutput(6);

        await pipeline(
          Readable.from([Buffer.from('abc'), Buffer.from('def')]),
          output,
        );

        expect(await readFile(workspace.outputPath, 'utf8')).toBe('abcdef');
        expect(output.bytes).toBe(6);
        expect(output.limitExceeded).toBe(false);
      });

      it('fails with ResultTooLargeError on the byte over the limit', async () => {
        const output = workspace.openOutput(5);

        await expect(
          pipeline(
            Readable.from([Buffer.from('abc'), Buffer.from('def')]),
            output,
          ),
        ).rejects.toBeInstanceOf(ResultTooLargeError);
        expect(output.limitExceeded).toBe(true);
        // The chunk that crossed the limit never reached the disk.
        expect(await readFile(workspace.outputPath, 'utf8')).toBe('abc');
      });

      it('fails with the disk error when the file cannot be opened', async () => {
        await workspace.cleanup();
        const output = workspace.openOutput(10);

        await expect(
          pipeline(Readable.from([Buffer.from('x')]), output),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        expect(output.limitExceeded).toBe(false);
      });
    });

    describe('checkResult', () => {
      const writeOutput = (data: string) =>
        pipeline(Readable.from([Buffer.from(data)]), workspace.openOutput(100));

      it('returns the real size of a complete result', async () => {
        await writeOutput('{"a":"1"}');

        await expect(workspace.checkResult(100)).resolves.toEqual({ size: 9 });
      });

      it('is 413 for a result over the limit', async () => {
        await writeOutput('0123456789');

        await expect(workspace.checkResult(9)).rejects.toBeInstanceOf(
          PayloadTooLargeException,
        );
      });

      it('rejects when there is no result at all', async () => {
        await expect(workspace.checkResult(100)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      });
    });

    describe('cleanup', () => {
      it('deletes the input, the output and the folder', async () => {
        await workspace.writeInput(Readable.from([Buffer.from('in')]));
        await pipeline(
          Readable.from([Buffer.from('out')]),
          workspace.openOutput(10),
        );

        await workspace.cleanup();

        expect(await listRoot()).toEqual([]);
      });

      it('deletes a half-written result after an error', async () => {
        const output = workspace.openOutput(2);
        await pipeline(
          Readable.from([Buffer.from('ab'), Buffer.from('c')]),
          output,
        ).catch(() => undefined);

        await workspace.cleanup();

        expect(await listRoot()).toEqual([]);
      });

      it('never throws when the folder cannot be deleted', async () => {
        await workspace.writeInput(Readable.from([Buffer.from('in')]));
        // A read-only root: its entries can't be removed.
        await chmod(root, 0o500);
        try {
          await expect(workspace.cleanup()).resolves.toBeUndefined();
        } finally {
          await chmod(root, 0o700);
        }
      });

      it('can run twice and leaves other attempts alone', async () => {
        const other = await area.createWorkspace();

        await workspace.cleanup();
        await workspace.cleanup();

        expect(await listRoot()).toEqual([
          path.basename(path.dirname(other.inputPath)),
        ]);
      });
    });
  });
});
