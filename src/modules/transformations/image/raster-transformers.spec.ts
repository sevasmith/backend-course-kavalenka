import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';

import sharp, { type Color } from 'sharp';

import type { ConfigService } from '@/core/config/config.service';
import { TransformationRunner } from '../transformation-runner';
import { runJob } from '../transformation-process';
import { TransformationType } from '../transformation.types';
import type { Transformer, TransformerResult } from '../transformer.types';
import type { JpegParams } from './image-options';
import { jpegToPng, pngToJpeg } from './raster-transformers';

const JPEG_PARAMS: JpegParams = { quality: 85, background: '#ffffff' };
const RESULT_LIMIT = 50 * 1024 * 1024;

const RED = { r: 255, g: 0, b: 0 };
const BLUE = { r: 0, g: 0, b: 255 };
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };

function solid(width: number, height: number, background: Color) {
  return sharp({ create: { width, height, channels: 4, background } });
}

/** A picture that does not compress to nothing, unlike one solid color. */
function noise(side: number) {
  return sharp({
    create: {
      width: side,
      height: side,
      channels: 3,
      background: '#000000',
      noise: { type: 'gaussian', mean: 128, sigma: 50 },
    },
  });
}

async function run<T>(
  transformer: Transformer<T>,
  input: Buffer,
  params: T,
): Promise<{ result: TransformerResult; data: Buffer }> {
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  const result = await transformer.transform(
    Readable.from([input]),
    params,
    output,
    { maxOutputBytes: RESULT_LIMIT },
  );
  return { result, data: Buffer.concat(chunks) };
}

/** The channels of one pixel. */
async function pixel(data: Buffer, x: number, y: number): Promise<number[]> {
  const { data: raw, info } = await sharp(data)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const start = (y * info.width + x) * info.channels;
  return [...raw.subarray(start, start + info.channels)];
}

/** JPEG is lossy, so a color is compared with a small tolerance. */
async function expectColor(
  data: Buffer,
  [x, y]: [number, number],
  { r, g, b }: { r: number; g: number; b: number },
) {
  const actual = await pixel(data, x, y);
  for (const [index, channel] of [r, g, b].entries()) {
    expect(Math.abs(actual[index] - channel)).toBeLessThanOrEqual(5);
  }
}

const BAD_REQUEST = { outcome: 'error', code: 'bad_request' };

describe('raster transformers', () => {
  it.each([
    ['png', 'jpeg', pngToJpeg as Transformer<unknown>],
    ['jpeg', 'png', jpegToPng],
  ])(
    '%s → %s is an image transformer loadable from its own module',
    (source, target, transformer) => {
      expect(transformer).toMatchObject({
        type: TransformationType.IMAGE,
        source,
        target,
        modulePath: require.resolve('./raster-transformers'),
      });
    },
  );

  describe('PNG → JPEG', () => {
    it('writes a JPEG of the same size', async () => {
      const png = await solid(30, 20, RED).png().toBuffer();

      const { result, data } = await run(pngToJpeg, png, JPEG_PARAMS);

      expect(result).toEqual({
        outcome: 'success',
        contentType: 'image/jpeg',
        extension: 'jpeg',
        size: data.length,
        width: 30,
        height: 20,
      });
      expect(await sharp(data).metadata()).toMatchObject({
        format: 'jpeg',
        width: 30,
        height: 20,
      });
      await expectColor(data, [0, 0], RED);
    });

    it('puts the background under transparent pixels', async () => {
      const png = await solid(8, 8, TRANSPARENT).png().toBuffer();

      const white = await run(pngToJpeg, png, JPEG_PARAMS);
      const blue = await run(pngToJpeg, png, {
        ...JPEG_PARAMS,
        background: '#0000ff',
      });

      await expectColor(white.data, [0, 0], { r: 255, g: 255, b: 255 });
      await expectColor(blue.data, [0, 0], BLUE);
    });

    it('mixes half-transparent pixels with the background', async () => {
      const png = await solid(8, 8, { ...RED, alpha: 0.5 })
        .png()
        .toBuffer();

      const { data } = await run(pngToJpeg, png, JPEG_PARAMS);

      await expectColor(data, [0, 0], { r: 255, g: 127, b: 127 });
    });

    it('keeps the background color under a greyscale PNG', async () => {
      const png = await solid(8, 8, TRANSPARENT)
        .toColourspace('b-w')
        .png()
        .toBuffer();
      expect((await sharp(png).metadata()).channels).toBe(2);

      const { data } = await run(pngToJpeg, png, {
        ...JPEG_PARAMS,
        background: '#ff0000',
      });

      await expectColor(data, [0, 0], RED);
    });

    it('uses the quality', async () => {
      const png = await noise(64).png().toBuffer();

      const low = await run(pngToJpeg, png, { ...JPEG_PARAMS, quality: 10 });
      const high = await run(pngToJpeg, png, { ...JPEG_PARAMS, quality: 95 });

      expect(low.data.length).toBeLessThan(high.data.length);
    });
  });

  describe('JPEG → PNG', () => {
    it('writes a PNG of the same size', async () => {
      const jpeg = await solid(30, 20, BLUE).jpeg().toBuffer();

      const { result, data } = await run(jpegToPng, jpeg, {});

      expect(result).toEqual({
        outcome: 'success',
        contentType: 'image/png',
        extension: 'png',
        size: data.length,
        width: 30,
        height: 20,
      });
      expect(await sharp(data).metadata()).toMatchObject({
        format: 'png',
        width: 30,
        height: 20,
      });
      await expectColor(data, [0, 0], BLUE);
    });

    it('applies the EXIF orientation to the pixels', async () => {
      // Red on the left, blue on the right; 6 = "rotate 90° clockwise".
      const jpeg = await solid(32, 16, BLUE)
        .composite([
          {
            input: await solid(16, 16, RED).png().toBuffer(),
            left: 0,
            top: 0,
          },
        ])
        .withMetadata({ orientation: 6 })
        .jpeg({ chromaSubsampling: '4:4:4' })
        .toBuffer();

      const { result, data } = await run(jpegToPng, jpeg, {});

      const metadata = await sharp(data).metadata();
      expect(metadata).toMatchObject({ width: 16, height: 32 });
      // The reported size is the turned one, as written.
      expect(result).toMatchObject({ width: 16, height: 32 });
      expect(metadata.orientation).toBeUndefined();
      // The left side is now the top.
      await expectColor(data, [8, 2], RED);
      await expectColor(data, [8, 29], BLUE);
    });
  });

  it.each([
    ['PNG → JPEG', 'png', pngToJpeg as Transformer<unknown>],
    ['JPEG → PNG', 'jpeg', jpegToPng],
  ] as const)(
    '%s drops EXIF, GPS and the color profile',
    async (_, format, transformer) => {
      const input = await solid(16, 16, RED)
        .withExif({
          IFD0: { Copyright: 'secret-author' },
          IFD3: { GPSLatitude: '51/1 30/1 0/1' },
        })
        .withIccProfile('p3')
        .toFormat(format)
        .toBuffer();
      const before = await sharp(input).metadata();
      expect(before.exif).toBeDefined();
      expect(before.icc).toBeDefined();

      const { data } = await run(transformer, input, JPEG_PARAMS);

      const after = await sharp(data).metadata();
      expect(after.exif).toBeUndefined();
      expect(after.icc).toBeUndefined();
      expect(data.includes('secret-author')).toBe(false);
    },
  );

  describe('refuses with bad_request and writes nothing', () => {
    async function expectRefused(
      transformer: Transformer<unknown>,
      input: Buffer,
    ) {
      const { result, data } = await run(transformer, input, JPEG_PARAMS);
      expect(result).toEqual(BAD_REQUEST);
      expect(data).toHaveLength(0);
    }
    const png = pngToJpeg as Transformer<unknown>;

    it('a JPEG cut in the middle', async () => {
      const jpeg = await noise(64).jpeg().toBuffer();
      await expectRefused(
        jpegToPng,
        jpeg.subarray(0, Math.floor(jpeg.length / 2)),
      );
    });

    it('a PNG with broken pixel data', async () => {
      const data = await noise(64).png().toBuffer();
      const middle = Math.floor(data.length / 2);
      data.fill(0, middle, middle + 50);
      await expectRefused(png, data);
    });

    it('only a signature', async () => {
      await expectRefused(jpegToPng, Buffer.from([0xff, 0xd8, 0xff]));
    });

    it('a side over 4096 px, even with few pixels', async () => {
      await expectRefused(png, await solid(4097, 1, RED).png().toBuffer());
      await expectRefused(png, await solid(1, 4097, RED).png().toBuffer());
    });

    it('a pixel bomb: a tiny file with too many pixels', async () => {
      const bomb = await solid(8000, 8000, RED)
        .png({ compressionLevel: 9 })
        .toBuffer();
      expect(bomb.length).toBeLessThan(1024 * 1024);
      await expectRefused(png, bomb);
    });

    it('a format other than its own, SVG included', async () => {
      await expectRefused(png, await solid(8, 8, RED).jpeg().toBuffer());
      await expectRefused(
        png,
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>',
        ),
      );
    });
  });

  it('accepts a side of exactly 4096 px', async () => {
    const png = await solid(4096, 1, RED).png().toBuffer();
    const { result } = await run(pngToJpeg, png, JPEG_PARAMS);
    expect(result.outcome).toBe('success');
  });

  it('throws when the input or the output fails: not the client’s fault', async () => {
    const png = await solid(8, 8, RED).png().toBuffer();
    const brokenInput = new Readable({
      read() {
        this.destroy(new Error('disk'));
      },
    });
    const brokenOutput = new Writable({
      write: (_chunk, _encoding, callback) => callback(new Error('disk')),
    });
    const limits = { maxOutputBytes: RESULT_LIMIT };

    await expect(
      pngToJpeg.transform(brokenInput, JPEG_PARAMS, new Writable(), limits),
    ).rejects.toThrow('disk');
    await expect(
      pngToJpeg.transform(
        Readable.from([png]),
        JPEG_PARAMS,
        brokenOutput,
        limits,
      ),
    ).rejects.toThrow('disk');
  });

  describe('as a job', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), 'raster-transformers-'));
      await writeFile(
        path.join(dir, 'input'),
        await solid(8, 8, RED).png().toBuffer(),
      );
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const job = (maxOutputBytes: number) => ({
      modulePath: pngToJpeg.modulePath,
      source: 'png',
      target: 'jpeg',
      inputPath: path.join(dir, 'input'),
      outputPath: path.join(dir, 'output'),
      maxOutputBytes,
      params: JPEG_PARAMS,
    });

    it('returns payload_too_large for a result over the limit', async () => {
      await expect(runJob(job(10))).resolves.toEqual({
        kind: 'done',
        result: { outcome: 'error', code: 'payload_too_large' },
      });
    });

    it('runs in a real worker process', async () => {
      const settings: Record<string, number> = {
        TRANSFORMATION_TIMEOUT_MS: 30_000,
        TRANSFORMATION_WORKER_POOL_SIZE: 1,
        TRANSFORMATION_MAX_WAITING: 1,
        TRANSFORMATION_WORKER_MAX_HEAP_MB: 512,
      };
      const runner = new TransformationRunner({
        get: (key: string) => settings[key],
      } as unknown as ConfigService);

      // The final size survives the trip from the process, for the log.
      await expect(runner.run(job(RESULT_LIMIT))).resolves.toMatchObject({
        outcome: 'success',
        extension: 'jpeg',
        width: 8,
        height: 8,
      });
      const output = await readFile(path.join(dir, 'output'));
      expect((await sharp(output).metadata()).format).toBe('jpeg');
    }, 40_000);
  });
});
