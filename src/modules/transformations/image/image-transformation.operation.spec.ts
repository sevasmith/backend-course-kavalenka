import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { HttpException } from '@nestjs/common';
import sharp from 'sharp';

import type { ConfigService } from '@/core/config/config.service';
import type { Config } from '@/core/config/config.types';
import type { ReceivedUpload } from '../transformation.service';
import { TransformationType } from '../transformation.types';
import {
  type ImageField,
  ImageTransformationOperation,
} from './image-transformation.operation';
import type { ImageSourceFormat } from './image-source-format';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

describe('ImageTransformationOperation', () => {
  const limits: Partial<Config> = {
    TRANSFORMATION_IMAGE_PNG_MAX_BYTES: 10_000,
    TRANSFORMATION_IMAGE_JPEG_MAX_BYTES: 30_000,
    TRANSFORMATION_IMAGE_SVG_MAX_BYTES: 20_000,
    TRANSFORMATION_IMAGE_RESULT_MAX_BYTES: 50_000,
  };
  const config = {
    get: (key: keyof Config) => limits[key],
  } as unknown as ConfigService;
  const operation = new ImageTransformationOperation(config);

  let dir: string;
  const paths = {} as Record<ImageSourceFormat, string>;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'image-operation-'));
    const image = sharp({
      create: { width: 2, height: 2, channels: 3, background: '#3366cc' },
    });
    const files = {
      png: await image.clone().png().toBuffer(),
      jpeg: await image.clone().jpeg().toBuffer(),
      svg: Buffer.from(SVG),
    };
    for (const format of ['png', 'jpeg', 'svg'] as const) {
      paths[format] = path.join(dir, format);
      await writeFile(paths[format], files[format]);
    }
  });

  afterAll(() => rm(dir, { recursive: true, force: true }));

  /** A real `source` file with these text fields and `overrides` applied. */
  const received = (
    source: ImageSourceFormat,
    fields: Partial<Record<ImageField, string>>,
    overrides: Partial<ReceivedUpload<ImageField>['upload']> = {},
  ): ReceivedUpload<ImageField> => ({
    upload: {
      file: undefined,
      size: 100,
      mimetype: 'application/octet-stream',
      extension: source,
      fields,
      ...overrides,
    },
    inputPath: paths[source],
  });

  /** The status and `code` `prepare` rejects with. */
  const failure = async (upload: ReceivedUpload<ImageField>) => {
    const error = await operation.prepare(upload).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (!(error instanceof HttpException)) {
      throw new Error('expected an HttpException');
    }
    const { code } = error.getResponse() as { code: string };
    return { status: error.getStatus(), code };
  };

  const BAD_REQUEST = { status: 400, code: 'bad_request' };
  const TOO_LARGE = { status: 413, code: 'payload_too_large' };
  const UNSUPPORTED = { status: 415, code: 'unsupported_media_type' };

  describe('rules for the upload reader', () => {
    it('is an image operation with the result limit from config', () => {
      expect(operation.type).toBe(TransformationType.IMAGE);
      expect(operation.maxOutputBytes).toBe(50_000);
    });

    it('allows only targetFormat, options and save', () => {
      expect(operation.upload.fields).toEqual([
        'targetFormat',
        'options',
        'save',
      ]);
    });

    it('lets the reader stop at the largest input limit', () => {
      expect(operation.upload.maxFileBytes).toBe(30_000);
    });
  });

  describe('the four directions', () => {
    const jpegDefaults = { quality: 85, background: '#ffffff' };

    it.each([
      ['png', 'jpeg', jpegDefaults],
      ['jpeg', 'png', {}],
      ['svg', 'png', {}],
      ['svg', 'jpeg', jpegDefaults],
    ] as const)(
      'accepts %s → %s and fills in the defaults',
      async (source, target, params) => {
        await expect(
          operation.prepare(received(source, { targetFormat: target })),
        ).resolves.toEqual({ source, target, params, save: false });
      },
    );

    it('passes the options of the direction to the transformer', async () => {
      const options = { quality: 40, background: '#FF0000', width: 64 };
      const prepared = await operation.prepare(
        received('svg', {
          targetFormat: 'jpeg',
          options: JSON.stringify(options),
        }),
      );
      expect(prepared.params).toEqual(options);
    });

    it.each([
      ['false', false],
      ['true', true],
    ])('reads save=%s as %s', async (save, expected) => {
      const prepared = await operation.prepare(
        received('png', { targetFormat: 'jpeg', save }),
      );
      expect(prepared.save).toBe(expected);
    });
  });

  describe('415 unsupported_media_type', () => {
    it.each([
      ['png', 'svg'],
      ['jpeg', 'svg'],
      ['svg', 'svg'],
      ['png', 'png'],
      ['jpeg', 'jpeg'],
      ['png', 'webp'],
      ['png', 'jpg'],
      ['png', 'JPEG'],
    ] as const)('refuses %s → %s', async (source, targetFormat) => {
      expect(await failure(received(source, { targetFormat }))).toEqual(
        UNSUPPORTED,
      );
    });

    it('refuses an unsupported pair before looking at its options', async () => {
      const upload = received('png', { targetFormat: 'svg', options: '{' });
      expect(await failure(upload)).toEqual(UNSUPPORTED);
    });

    it('refuses a JPEG renamed to .png', async () => {
      const upload = received(
        'jpeg',
        { targetFormat: 'jpeg' },
        { extension: 'png' },
      );
      expect(await failure(upload)).toEqual(UNSUPPORTED);
    });
  });

  it('413: checks the limit of the detected format, not the largest one', async () => {
    // The reader let it through (limit 30 000), but a PNG may have 10 000.
    const size = 10_001;
    expect(
      await failure(received('png', { targetFormat: 'jpeg' }, { size })),
    ).toEqual(TOO_LARGE);
    await expect(
      operation.prepare(received('jpeg', { targetFormat: 'png' }, { size })),
    ).resolves.toBeDefined();
  });

  describe('400 bad_request', () => {
    it.each([undefined, ''])('refuses targetFormat=%p', async (value) => {
      expect(await failure(received('png', { targetFormat: value }))).toEqual(
        BAD_REQUEST,
      );
    });

    it.each([
      ['jpeg', 'png', '{"quality":80}'],
      ['png', 'jpeg', '{"width":10}'],
      ['png', 'jpeg', '{"quality":101}'],
      ['png', 'jpeg', 'not json'],
    ] as const)(
      'refuses %s → %s with options %s',
      async (source, targetFormat, options) => {
        expect(
          await failure(received(source, { targetFormat, options })),
        ).toEqual(BAD_REQUEST);
      },
    );

    it.each(['TRUE', '1', ''])('refuses save=%p', async (save) => {
      expect(
        await failure(received('png', { targetFormat: 'jpeg', save })),
      ).toEqual(BAD_REQUEST);
    });
  });
});
