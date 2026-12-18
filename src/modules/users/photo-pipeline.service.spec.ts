import { crc32 } from 'node:zlib';

import {
  BadRequestException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import sharp from 'sharp';

import {
  generatePhotoKey,
  isAnimatedPng,
  PhotoPipelineService,
} from './photo-pipeline.service';
import { PHOTO_MAX_OUTPUT_BYTES } from './photo-pipeline.types';

/** A solid-colour image of the given size, encoded by sharp. */
function image(
  width: number,
  height: number,
  format: 'jpeg' | 'png' | 'webp' | 'gif',
): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: '#3366cc' },
  })
    .toFormat(format)
    .toBuffer();
}

/** Inserts an `acTL` chunk right after `IHDR`, which makes a PNG an APNG. */
function toApng(png: Buffer): Buffer {
  const ihdrEnd = 8 + 4 + 4 + 13 + 4;
  const body = Buffer.alloc(8); // num_frames = 2, num_plays = 0
  body.writeUInt32BE(2, 0);
  const typeAndBody = Buffer.concat([Buffer.from('acTL', 'ascii'), body]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndBody));
  return Buffer.concat([
    png.subarray(0, ihdrEnd),
    length,
    typeAndBody,
    crc,
    png.subarray(ihdrEnd),
  ]);
}

describe('PhotoPipelineService', () => {
  const pipeline = new PhotoPipelineService();

  describe('accepted images', () => {
    it.each([
      ['jpeg', 'image/jpeg'],
      ['png', 'image/png'],
      ['webp', 'image/webp'],
    ] as const)('turns a %s into one WebP', async (format, mime) => {
      const result = await pipeline.normalize(
        await image(200, 100, format),
        mime,
      );

      const out = await sharp(result.data).metadata();
      expect(out.format).toBe('webp');
      expect(out.pages ?? 1).toBe(1);
      // Smaller than 1024×1024: kept as it is, never enlarged.
      expect([out.width, out.height]).toEqual([200, 100]);
    });

    it('scales a big image down to fit 1024×1024, keeping the aspect ratio', async () => {
      const result = await pipeline.normalize(
        await image(2000, 1000, 'png'),
        'image/png',
      );

      const out = await sharp(result.data).metadata();
      expect([out.width, out.height]).toEqual([1024, 512]);
    });

    it('accepts the size limits exactly (64 and 4096 px)', async () => {
      await expect(
        pipeline.normalize(await image(64, 4096, 'png'), 'image/png'),
      ).resolves.toBeDefined();
    });

    it('applies the EXIF orientation and removes all metadata', async () => {
      // 200×100 pixels with "rotate 90°" in EXIF, a GPS tag and an ICC profile.
      const input = await sharp({
        create: { width: 200, height: 100, channels: 3, background: '#fff' },
      })
        .jpeg()
        .withMetadata({ orientation: 6 })
        .withExifMerge({ IFD3: { GPSLatitudeRef: 'N' } })
        .withIccProfile('p3')
        .toBuffer();
      const inputMeta = await sharp(input).metadata();
      expect(inputMeta.orientation).toBe(6);
      expect(inputMeta.icc).toBeDefined();

      const result = await pipeline.normalize(input, 'image/jpeg');

      const out = await sharp(result.data).metadata();
      // The rotation is now in the pixels: 100 wide, 200 tall.
      expect([out.width, out.height]).toEqual([100, 200]);
      expect(out.orientation).toBeUndefined();
      expect(out.exif).toBeUndefined();
      expect(out.icc).toBeUndefined();
      expect(out.xmp).toBeUndefined();
    });

    it('scales a tall image down to fit 1024×1024 too', async () => {
      const result = await pipeline.normalize(
        await image(1000, 4096, 'jpeg'),
        'image/jpeg',
      );

      const out = await sharp(result.data).metadata();
      expect(out.height).toBe(1024);
      expect(out.width).toBe(250);
    });

    it('accepts the largest allowed image, 4096×4096', async () => {
      const result = await pipeline.normalize(
        await image(4096, 4096, 'webp'),
        'image/webp',
      );

      const out = await sharp(result.data).metadata();
      expect([out.width, out.height]).toEqual([1024, 1024]);
      expect(result.data.length).toBeLessThanOrEqual(PHOTO_MAX_OUTPUT_BYTES);
    });

    it('removes EXIF from a PNG too', async () => {
      const input = await sharp({
        create: { width: 100, height: 100, channels: 3, background: '#000' },
      })
        .png()
        .withMetadata()
        .withExif({ IFD0: { Copyright: 'secret', Artist: 'Ann' } })
        .toBuffer();
      expect((await sharp(input).metadata()).exif).toBeDefined();

      const result = await pipeline.normalize(input, 'image/png');

      expect((await sharp(result.data).metadata()).exif).toBeUndefined();
    });

    it('accepts a MIME type with parameters and in upper case', async () => {
      await expect(
        pipeline.normalize(
          await image(100, 100, 'png'),
          'Image/PNG; charset=binary',
        ),
      ).resolves.toBeDefined();
    });

    it('returns a new random key with no user data in it', async () => {
      const data = await image(100, 100, 'png');
      const a = await pipeline.normalize(data, 'image/png');
      const b = await pipeline.normalize(data, 'image/png');

      expect(a.key).toMatch(/^avatars\/[0-9a-f]{32}\.webp$/);
      expect(a.key).not.toBe(b.key);
    });
  });

  describe('415: not a supported format, or the checks disagree', () => {
    it.each(['image/gif', 'image/svg+xml', 'image/avif', 'text/plain', ''])(
      'refuses the declared type %p',
      async (mime) => {
        await expect(
          pipeline.normalize(await image(100, 100, 'png'), mime),
        ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
      },
    );

    it('refuses a GIF sent as image/png', async () => {
      await expect(
        pipeline.normalize(await image(100, 100, 'gif'), 'image/png'),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
    });

    it('refuses an SVG sent as image/png', async () => {
      const svg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>alert(1)</script></svg>',
      );
      await expect(pipeline.normalize(svg, 'image/png')).rejects.toBeInstanceOf(
        UnsupportedMediaTypeException,
      );
    });

    it('refuses a PNG sent as image/jpeg', async () => {
      await expect(
        pipeline.normalize(await image(100, 100, 'png'), 'image/jpeg'),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
    });

    it('refuses an empty file', async () => {
      await expect(
        pipeline.normalize(Buffer.alloc(0), 'image/png'),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
    });
  });

  describe('400: corrupted, animated or the wrong size', () => {
    it('refuses a truncated JPEG', async () => {
      const jpeg = await image(300, 300, 'jpeg');
      await expect(
        pipeline.normalize(jpeg.subarray(0, jpeg.length / 2), 'image/jpeg'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a PNG signature followed by garbage', async () => {
      const data = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from('not really a png'),
      ]);
      await expect(
        pipeline.normalize(data, 'image/png'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses an animated WebP', async () => {
      // Two different frames: libwebp merges identical ones into one.
      const frame = (background: string) =>
        sharp({ create: { width: 100, height: 100, channels: 3, background } })
          .png()
          .toBuffer();
      const frames = await Promise.all([frame('red'), frame('blue')]);
      const animated = await sharp(frames, { join: { animated: true } })
        .webp()
        .toBuffer();

      await expect(pipeline.normalize(animated, 'image/webp')).rejects.toThrow(
        'Animated images are not allowed',
      );
    });

    it('refuses an animated PNG (APNG)', async () => {
      const apng = toApng(await image(100, 100, 'png'));

      await expect(pipeline.normalize(apng, 'image/png')).rejects.toThrow(
        'Animated images are not allowed',
      );
    });

    describe('the 2 MiB output limit', () => {
      afterEach(() => jest.restoreAllMocks());

      // A real photo never gets that big at 1024×1024, so the encoder's
      // output is replaced with a buffer of the size under test.
      const encodeTo = (bytes: number) =>
        jest
          .spyOn(sharp.prototype, 'toBuffer')
          .mockResolvedValueOnce(Buffer.alloc(bytes) as never);

      it('refuses a WebP over 2 MiB', async () => {
        const input = await image(100, 100, 'png');
        encodeTo(PHOTO_MAX_OUTPUT_BYTES + 1);

        await expect(pipeline.normalize(input, 'image/png')).rejects.toThrow(
          'Image is too large after conversion',
        );
      });

      it('accepts a WebP of exactly 2 MiB', async () => {
        const input = await image(100, 100, 'png');
        encodeTo(PHOTO_MAX_OUTPUT_BYTES);

        await expect(
          pipeline.normalize(input, 'image/png'),
        ).resolves.toMatchObject({ data: { length: PHOTO_MAX_OUTPUT_BYTES } });
      });
    });

    it('refuses a WebP header followed by garbage', async () => {
      const data = Buffer.concat([
        Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'ascii'),
        Buffer.from('not really a webp'),
      ]);
      await expect(
        pipeline.normalize(data, 'image/webp'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each([
      [63, 100],
      [100, 63],
      [4097, 64],
      [64, 4097],
    ])('refuses %i×%i pixels', async (width, height) => {
      await expect(
        pipeline.normalize(await image(width, height, 'png'), 'image/png'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});

describe('PhotoPipelineService without sharp', () => {
  /** The service as it is when `sharp`'s native binary can't be loaded. */
  function pipelineWithoutSharp(): PhotoPipelineService {
    let Service: typeof PhotoPipelineService | undefined;
    jest.isolateModules(() => {
      jest.doMock('sharp', () => {
        throw new Error('Could not load the sharp module: /usr/lib/secret.so');
      });
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const loaded = require('./photo-pipeline.service') as {
        PhotoPipelineService: typeof PhotoPipelineService;
      };
      Service = loaded.PhotoPipelineService;
    });
    return new Service!();
  }

  it('answers 503 service_unavailable, not 400, and hides the library message', async () => {
    const png = await image(100, 100, 'png');
    // Loading the file must not need `sharp`: only a photo upload does.
    const pipeline = pipelineWithoutSharp();

    // The isolated module has its own `@nestjs/common`, so no `instanceof`.
    const error = (await pipeline
      .normalize(png, 'image/png')
      .catch((thrown: unknown) => thrown)) as {
      getStatus(): number;
      getResponse(): unknown;
    };
    expect(error.getStatus()).toBe(503);
    expect(error.getResponse()).toEqual({
      code: 'service_unavailable',
      message: 'Photo processing is temporarily unavailable',
    });
    expect(JSON.stringify(error.getResponse())).not.toContain('secret');
  });

  it('still refuses a wrong format with 415 before it needs sharp', async () => {
    const pipeline = pipelineWithoutSharp();
    const error = (await pipeline
      .normalize(Buffer.from('GIF89a'), 'image/png')
      .catch((thrown: unknown) => thrown)) as { getStatus(): number };
    expect(error.getStatus()).toBe(415);
  });
});

describe('isAnimatedPng', () => {
  it('stops at a chunk that runs past the end of the data', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(1000, 0);
    header.write('tEXt', 4, 'ascii');
    expect(isAnimatedPng(Buffer.concat([png, header]))).toBe(false);
  });
});

describe('generatePhotoKey', () => {
  it('has 128 random bits (32 hex characters)', () => {
    const keys = new Set(Array.from({ length: 100 }, generatePhotoKey));
    expect(keys.size).toBe(100);
  });
});
