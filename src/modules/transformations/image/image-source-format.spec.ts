import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { HttpException } from '@nestjs/common';
import sharp from 'sharp';

import {
  detectImageSourceFormat,
  type ImageUpload,
  SVG_HEAD_BYTES,
} from './image-source-format';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

describe('detectImageSourceFormat', () => {
  const limits = { png: 10_000, jpeg: 20_000, svg: 200_000 };
  const files = {} as Record<'png' | 'jpeg' | 'webp' | 'svg', Buffer>;
  let dir: string;
  let inputPath: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'image-source-'));
    inputPath = path.join(dir, 'input');
    for (const format of ['png', 'jpeg', 'webp'] as const) {
      files[format] = await sharp({
        create: { width: 2, height: 2, channels: 3, background: '#3366cc' },
      })
        .toFormat(format)
        .toBuffer();
    }
    files.svg = Buffer.from(SVG);
  });

  afterAll(() => rm(dir, { recursive: true, force: true }));

  /** Saves the bytes as the temporary input file and checks them. */
  const detect = async (
    content: Buffer,
    extension: string | null,
    overrides: Partial<ImageUpload['upload']> = {},
  ) => {
    await writeFile(inputPath, content);
    return detectImageSourceFormat(
      {
        upload: {
          extension,
          mimetype: 'application/octet-stream',
          size: content.length,
          ...overrides,
        },
        inputPath,
      },
      limits,
    );
  };

  /** The status and `code` the check refuses with. */
  const failure = async (result: Promise<unknown>) => {
    const error = await result.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (!(error instanceof HttpException)) {
      throw new Error('expected an HttpException');
    }
    const { code } = error.getResponse() as { code: string };
    return { status: error.getStatus(), code };
  };

  const UNSUPPORTED = { status: 415, code: 'unsupported_media_type' };

  describe('accepted files', () => {
    it.each([
      ['png', 'image/png', 'png'],
      ['jpg', 'image/jpeg', 'jpeg'],
      ['jpeg', 'image/jpeg', 'jpeg'],
      ['jpeg', 'image/jpg', 'jpeg'],
      ['svg', 'image/svg+xml', 'svg'],
      ['svg', 'IMAGE/SVG+XML; charset=utf-8', 'svg'],
      ['png', 'application/octet-stream', 'png'],
      ['svg', '', 'svg'],
      // What the multipart parser reports for a part without a Content-Type.
      ['png', 'text/plain', 'png'],
      ['svg', 'text/plain', 'svg'],
    ] as const)(
      '.%s sent as "%s" is %s',
      async (extension, mimetype, format) => {
        await expect(
          detect(files[format], extension, { mimetype }),
        ).resolves.toBe(format);
      },
    );

    it('leaves a broken PNG with the right signature to the library', async () => {
      const broken = files.png.subarray(0, 20);
      await expect(detect(broken, 'png')).resolves.toBe('png');
    });
  });

  describe('415', () => {
    it.each([null, 'gif', 'webp', 'constructor'])(
      'for the extension %s',
      async (extension) => {
        expect(await failure(detect(files.png, extension))).toEqual(
          UNSUPPORTED,
        );
      },
    );

    it.each([
      ['png', 'image/jpeg'],
      ['jpeg', 'image/png'],
      ['svg', 'text/html'],
    ] as const)('for a .%s sent as %s', async (format, mimetype) => {
      expect(
        await failure(detect(files[format], format, { mimetype })),
      ).toEqual(UNSUPPORTED);
    });

    it.each([
      ['png', 'jpg'],
      ['jpeg', 'png'],
      ['webp', 'png'],
      ['svg', 'png'],
      ['png', 'svg'],
    ] as const)('for a %s renamed to .%s', async (content, extension) => {
      expect(await failure(detect(files[content], extension))).toEqual(
        UNSUPPORTED,
      );
    });

    it('for a renamed file sent without a type', async () => {
      expect(
        await failure(detect(files.jpeg, 'png', { mimetype: 'text/plain' })),
      ).toEqual(UNSUPPORTED);
    });

    it('when the svg root is not in the part that is read', async () => {
      const comment = `<!--${' '.repeat(SVG_HEAD_BYTES)}-->`;
      expect(await failure(detect(Buffer.from(comment + SVG), 'svg'))).toEqual(
        UNSUPPORTED,
      );
    });
  });

  describe('413', () => {
    it.each(['png', 'jpeg', 'svg'] as const)(
      "checks a %s against its own format's limit",
      async (format) => {
        await expect(
          detect(files[format], format, { size: limits[format] }),
        ).resolves.toBe(format);
        expect(
          await failure(
            detect(files[format], format, { size: limits[format] + 1 }),
          ),
        ).toEqual({ status: 413, code: 'payload_too_large' });
      },
    );
  });

  it('answers 503 when the temporary file can not be read', async () => {
    const result = detectImageSourceFormat(
      {
        upload: { extension: 'png', mimetype: 'image/png', size: 10 },
        inputPath: path.join(dir, 'missing'),
      },
      limits,
    );
    expect(await failure(result)).toEqual({
      status: 503,
      code: 'service_unavailable',
    });
  });
});
