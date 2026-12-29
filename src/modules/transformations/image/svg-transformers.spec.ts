import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';

import sharp from 'sharp';

import type { ConfigService } from '@/core/config/config.service';
import { TransformationRunner } from '../transformation-runner';
import { TransformationType } from '../transformation.types';
import type { Transformer, TransformerResult } from '../transformer.types';
import type { ImageParams } from './image-options';
import { svgToJpeg, svgToPng } from './svg-transformers';

const JPEG_PARAMS = { quality: 100, background: '#ffffff' };
const RESULT_LIMIT = 50 * 1024 * 1024;

const RED = [255, 0, 0];
const BLUE = [0, 0, 255];
const WHITE = [255, 255, 255];
const EMPTY = [0, 0, 0, 0];

/** A red square in the top left quarter of the picture. */
const QUARTER = '<rect width="10" height="10" fill="red"/>';

function svg(attributes: string, body = QUARTER): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${body}</svg>`;
}

async function run(
  transformer: Transformer<never>,
  input: string,
  params: ImageParams = {},
): Promise<{ result: TransformerResult; data: Buffer }> {
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  const result = await (transformer as Transformer<unknown>).transform(
    Readable.from([Buffer.from(input)]),
    params,
    output,
    { maxOutputBytes: RESULT_LIMIT },
  );
  return { result, data: Buffer.concat(chunks) };
}

async function sizeOf(data: Buffer): Promise<number[]> {
  const { width, height } = await sharp(data).metadata();
  return [width, height];
}

/** JPEG is lossy, so a color is compared with a small tolerance. */
async function expectColor(
  data: Buffer,
  [x, y]: [number, number],
  expected: number[],
) {
  const { data: raw, info } = await sharp(data)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const start = (y * info.width + x) * info.channels;
  for (const [index, channel] of expected.entries()) {
    expect(Math.abs(raw[start + index] - channel)).toBeLessThanOrEqual(5);
  }
}

describe('SVG transformers', () => {
  it.each([
    ['png', svgToPng],
    ['jpeg', svgToJpeg],
  ])('svg → %s is loadable from its own module', (target, transformer) => {
    expect(transformer).toMatchObject({
      type: TransformationType.IMAGE,
      source: 'svg',
      target,
      modulePath: require.resolve('./svg-transformers'),
    });
  });

  it('writes a PNG that keeps the transparency', async () => {
    const { result, data } = await run(svgToPng, svg('width="20" height="20"'));

    expect(result).toEqual({
      outcome: 'success',
      contentType: 'image/png',
      extension: 'png',
      size: data.length,
      width: 20,
      height: 20,
    });
    expect((await sharp(data).metadata()).format).toBe('png');
    expect(await sizeOf(data)).toEqual([20, 20]);
    await expectColor(data, [5, 5], [...RED, 255]);
    await expectColor(data, [15, 15], EMPTY);
  });

  it('writes a JPEG with the background', async () => {
    const source = svg('width="32" height="32"');

    const white = await run(svgToJpeg, source, JPEG_PARAMS);
    const blue = await run(svgToJpeg, source, {
      ...JPEG_PARAMS,
      background: '#0000ff',
    });

    expect(white.result).toMatchObject({
      outcome: 'success',
      contentType: 'image/jpeg',
      extension: 'jpeg',
      width: 32,
      height: 32,
    });
    expect((await sharp(white.data).metadata()).format).toBe('jpeg');
    await expectColor(white.data, [3, 3], RED);
    await expectColor(white.data, [28, 28], WHITE);
    await expectColor(blue.data, [28, 28], BLUE);
  });

  describe('the size', () => {
    it.each<[string, string, ImageParams, number[]]>([
      ['both sides', 'width="20" height="20"', { width: 7, height: 9 }, [7, 9]],
      ['one side', 'width="20" height="10"', { width: 100 }, [100, 50]],
      ['its own size', 'width="1in" height="20"', {}, [96, 20]],
      ['only a viewBox', 'viewBox="0 0 30 20"', {}, [30, 20]],
      ['a size in CSS', 'style="width:60px;height:30px"', {}, [60, 30]],
      [
        'half of a CSS size',
        'style="width:60px;height:30px"',
        { width: 20 },
        [20, 10],
      ],
      ['none at all', '', {}, [1024, 1024]],
    ])('%s', async (_, attributes, params, expected) => {
      const { result, data } = await run(svgToPng, svg(attributes), params);
      expect(await sizeOf(data)).toEqual(expected);
      expect(result).toMatchObject({
        width: expected[0],
        height: expected[1],
      });
    });

    it('makes the shapes grow with the picture, with sharp edges', async () => {
      // No viewBox: without our own the square would stay 10 px wide.
      const { data } = await run(svgToPng, svg('width="20" height="20"'), {
        width: 400,
      });

      await expectColor(data, [198, 198], [...RED, 255]);
      await expectColor(data, [201, 201], EMPTY);
    });

    it('fits and centers a drawing with another aspect ratio', async () => {
      const source = svg('viewBox="0 0 10 10"');
      const wide = { width: 40, height: 20 };

      const png = await run(svgToPng, source, wide);
      await expectColor(png.data, [5, 10], EMPTY);
      await expectColor(png.data, [20, 10], [...RED, 255]);
      await expectColor(png.data, [35, 10], EMPTY);
    });

    it('stretches it when the SVG itself asks for that', async () => {
      const { data } = await run(
        svgToPng,
        svg('viewBox="0 0 10 10" preserveAspectRatio="none"'),
        { width: 40, height: 20 },
      );
      await expectColor(data, [1, 10], [...RED, 255]);
      await expectColor(data, [38, 10], [...RED, 255]);
    });

    it.each([
      ['a style attribute', 'style="width:300px;height:300px"', ''],
      [
        'a style sheet',
        'style="fill:red"',
        '<style>svg{width:300px !important;height:9000px !important}</style>',
      ],
    ])('the client’s size wins over %s', async (_, attribute, style) => {
      const { data } = await run(svgToPng, svg(attribute, style + QUARTER), {
        width: 20,
        height: 20,
      });
      expect(await sizeOf(data)).toEqual([20, 20]);
    });

    it('a style sheet can not get past the checked size', async () => {
      const { data } = await run(
        svgToPng,
        svg(
          'width="20" height="20"',
          '<style>svg{width:9000px !important}</style>',
        ),
      );
      expect(await sizeOf(data)).toEqual([20, 20]);
    });

    it('refuses a CSS size over the limit', async () => {
      const { result } = await run(
        svgToPng,
        svg('width="20" height="20" style="width:9000px"'),
      );
      expect(result).toEqual({ outcome: 'error', code: 'bad_request' });
    });
  });

  it('cleans the SVG before drawing it', async () => {
    const hidden = Buffer.from(svg('width="20" height="20"')).toString(
      'base64',
    );
    const { data } = await run(
      svgToPng,
      svg(
        'width="20" height="20" onload="a()"',
        '<script>a()</script>' +
          `<image width="20" height="20" href="data:image/svg+xml;base64,${hidden}"/>`,
      ),
    );
    await expectColor(data, [5, 5], EMPTY);
  });

  describe('refuses with bad_request and writes nothing', () => {
    it.each<[string, string, ImageParams]>([
      ['broken XML', '<svg><g></svg>', {}],
      ['a DTD', `<!DOCTYPE svg>${svg('width="20" height="20"')}`, {}],
      ['a size over the limit', svg('width="5000" height="10"'), {}],
      [
        'a side that gets too long',
        svg('viewBox="0 0 10 20"'),
        { width: 4096 },
      ],
      [
        'broken CSS that hides our size',
        svg(
          'width="20" height="20" style="width:5000px !important;x:("',
          QUARTER,
        ),
        {},
      ],
    ])('%s', async (_, source, params) => {
      const { result, data } = await run(svgToPng, source, params);
      expect(result).toEqual({ outcome: 'error', code: 'bad_request' });
      expect(data).toHaveLength(0);
    });
  });

  it('runs in a real worker process', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'svg-transformers-'));
    const settings: Record<string, number> = {
      TRANSFORMATION_TIMEOUT_MS: 30_000,
      TRANSFORMATION_WORKER_POOL_SIZE: 1,
      TRANSFORMATION_MAX_WAITING: 1,
      TRANSFORMATION_WORKER_MAX_HEAP_MB: 512,
    };
    const runner = new TransformationRunner({
      get: (key: string) => settings[key],
    } as unknown as ConfigService);
    const outputPath = path.join(dir, 'output');

    try {
      await writeFile(path.join(dir, 'input'), svg('width="20" height="20"'));
      await expect(
        runner.run({
          modulePath: svgToJpeg.modulePath,
          source: 'svg',
          target: 'jpeg',
          inputPath: path.join(dir, 'input'),
          outputPath,
          maxOutputBytes: RESULT_LIMIT,
          params: { ...JPEG_PARAMS, width: 50 },
        }),
      ).resolves.toMatchObject({ outcome: 'success', extension: 'jpeg' });
      expect(await sizeOf(await readFile(outputPath))).toEqual([50, 50]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 40_000);
});
