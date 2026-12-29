import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import sharp, { type Color } from 'sharp';
import request from 'supertest';
import { DataSource } from 'typeorm';

import type { ConfigService } from '../src/core/config/config.service';
import { TokenService } from '../src/modules/auth/token.service';
import type { TransformationJob } from '../src/modules/transformations/transformation-process';
import { TransformationRunner } from '../src/modules/transformations/transformation-runner';
import type { TransformerResult } from '../src/modules/transformations/transformer.types';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * `POST /api/images/convert` and `GET /api/images/convert/formats` end to end
 * (2.2 plan, task 15): what only shows over HTTP, on the real app and the
 * real worker processes. The transformers' details (every size rule, every
 * dangerous SVG construct, every corrupted file) are in the unit specs
 * next to them; here each case is checked once through the whole chain:
 * guards, upload, checks, worker process, history row, headers.
 *
 * Small input and result limits, so the 413 cases need only a few KiB,
 * and a second runner with a 4 s limit and one slot for the 504 case: a
 * slow SVG really starts drawing in its own process, the process is
 * killed, and the slot serves the next request.
 *
 * Every test image is made here with `sharp`, so no binaries are committed.
 */
const DB_NAME = 'app_e2e_image_transformations';
const TRUSTED_ORIGIN = 'https://app.example.com';

/** In the SVG texts and broken uploads; must never come back or be logged. */
const MARKER = 'TOP-SECRET-MARKER-42';

/** In the original file names; must never reach a log line either. */
const NAME_MARKER = 'secret-original-name-77';

/** Small limits, so the 413 cases are cheap. PNG is the largest one. */
const PNG_MAX_BYTES = 64 * 1024;
const JPEG_MAX_BYTES = 16 * 1024;
const SVG_MAX_BYTES = 16 * 1024;
const RESULT_MAX_BYTES = 64 * 1024;

/** The time limit of the runner used for the 504 case. */
const SHORT_TIMEOUT_MS = 4_000;

/**
 * About 2 KB and 4096 × 4096, so it passes every check, but its filters
 * take far longer than any limit here, all in native code (librsvg).
 */
const SLOW_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="4096" height="4096">' +
  '<filter id="slow" x="0" y="0" width="1" height="1">' +
  '<feTurbulence baseFrequency="0.9" numOctaves="100"/>'.repeat(40) +
  '</filter>' +
  '<rect width="4096" height="4096" filter="url(#slow)"/></svg>';

/**
 * The real runner; `timeOut` switches to one with a short limit and one
 * slot. Remembers the processes the short one started, so a test can
 * check they were killed.
 */
class SwitchableRunner {
  timeOut = false;
  readonly started: ChildProcess[] = [];

  constructor(
    private readonly normal: TransformationRunner,
    readonly fast: TransformationRunner,
  ) {}

  run(job: TransformationJob): Promise<TransformerResult> {
    if (!this.timeOut) {
      return this.normal.run(job);
    }
    const running = this.fast.run(job);
    // A free slot starts the process synchronously inside `run()`.
    this.started.push(...this.fast['processes']);
    return running;
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([
      this.normal.onModuleDestroy(),
      this.fast.onModuleDestroy(),
    ]);
  }
}

const createRunner = (timeoutMs: number, processes: number) => {
  const values: Record<string, number> = {
    TRANSFORMATION_TIMEOUT_MS: timeoutMs,
    TRANSFORMATION_WORKER_POOL_SIZE: processes,
    TRANSFORMATION_MAX_WAITING: 10,
    TRANSFORMATION_WORKER_MAX_HEAP_MB: 512,
  };
  return new TransformationRunner({
    get: (key: string) => values[key],
  } as unknown as ConfigService);
};

interface HistoryRow {
  type: string;
  source_format: string;
  target_format: string;
  status: string;
  error_code: string | null;
  output_size: number | null;
}

// --- test images --------------------------------------------------------------

const RED = { r: 255, g: 0, b: 0 };
const BLUE = { r: 0, g: 0, b: 255 };
const GREEN = { r: 0, g: 255, b: 0 };
const WHITE = { r: 255, g: 255, b: 255 };
const OPAQUE_RED = { ...RED, alpha: 1 };
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };

const solid = (width: number, height: number, background: Color) =>
  sharp({ create: { width, height, channels: 4, background } });

/** A picture that does not compress to nothing, unlike one solid color. */
const noise = (side: number) =>
  sharp({
    create: {
      width: side,
      height: side,
      channels: 3,
      background: '#000000',
      noise: { type: 'gaussian', mean: 128, sigma: 50 },
    },
  });

/** 20 × 10: the left half opaque red, the right half fully transparent. */
const halfTransparentPng = () =>
  solid(20, 10, TRANSPARENT)
    .composite([
      {
        input: {
          create: {
            width: 10,
            height: 10,
            channels: 4,
            background: OPAQUE_RED,
          },
        },
        left: 0,
        top: 0,
      },
    ])
    .png()
    .toBuffer();

const XMLNS = 'xmlns="http://www.w3.org/2000/svg"';

/** An SVG root with `attributes` around a red square in its top left 10 × 10. */
const svg = (attributes: string, body = '') =>
  `<svg ${XMLNS} ${attributes}>` +
  `<rect width="10" height="10" fill="red"/>${body}</svg>`;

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
  expected: number[],
) {
  const actual = await pixel(data, x, y);
  expect(actual).toHaveLength(expected.length);
  for (const [index, channel] of expected.entries()) {
    expect(Math.abs(actual[index] - channel)).toBeLessThanOrEqual(6);
  }
}

const rgb = ({ r, g, b }: { r: number; g: number; b: number }) => [r, g, b];

describe('Image transformations (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let filesDir: string;
  let tmpRoot: string;
  let runner: SwitchableRunner;

  /** Active, `user` role (gets `transformations@convert` at bootstrap). */
  let aliceId: string;
  let blockedId: string;
  /** Active, created after the bootstrap: no role, no permission. */
  let noRoleId: string;

  let emailCounter = 0;
  const insertUser = async (status = 'active'): Promise<string> => {
    emailCounter += 1;
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ($1, 'not-a-real-hash', $2) RETURNING id`,
      [`user-${emailCounter}@image-transformations.e2e.test`, status],
    );
    return rows[0].id;
  };

  beforeAll(async () => {
    filesDir = mkdtempSync(join(tmpdir(), 'image-transformations-e2e-'));
    tmpRoot = join(filesDir, 'area');
    mkdirSync(join(filesDir, 'storage'));
    runner = new SwitchableRunner(
      createRunner(30_000, 2),
      createRunner(SHORT_TIMEOUT_MS, 1),
    );
    db = await createTestDatabase(DB_NAME);
    const adminId = await insertUser();
    aliceId = await insertUser();
    blockedId = await insertUser('blocked');

    ({ app } = await createTestApp(
      {
        POSTGRES_DB: DB_NAME,
        RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
        TRUSTED_ORIGINS: TRUSTED_ORIGIN,
        // One test sends `save=true`: its file must not land in the project.
        STORAGE_DRIVER: 'local',
        STORAGE_LOCAL_DIR: join(filesDir, 'storage'),
        TRANSFORMATION_SAVE_PENDING_DIR: join(filesDir, 'pending'),
        TRANSFORMATION_TMP_DIR: tmpRoot,
        TRANSFORMATION_IMAGE_PNG_MAX_BYTES: String(PNG_MAX_BYTES),
        TRANSFORMATION_IMAGE_JPEG_MAX_BYTES: String(JPEG_MAX_BYTES),
        TRANSFORMATION_IMAGE_SVG_MAX_BYTES: String(SVG_MAX_BYTES),
        TRANSFORMATION_IMAGE_RESULT_MAX_BYTES: String(RESULT_MAX_BYTES),
        THROTTLE_GLOBAL_LIMIT: '1000',
      },
      [],
      [{ token: TransformationRunner, value: runner }],
    ));

    noRoleId = await insertUser();
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
    rmSync(filesDir, { recursive: true, force: true });
  });

  /** Every Nest log line (any level) of the current test, with its extra args. */
  let logLines: string[] = [];

  beforeEach(() => {
    logLines = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logLines.push(args.map(String).join(' '));
        });
    }
  });

  afterEach(() => {
    runner.timeOut = false;
    // Whatever the outcome of the test: nothing private in any log line.
    for (const line of logLines) {
      expect(line).not.toContain(MARKER);
      expect(line).not.toContain(NAME_MARKER);
      expect(line).not.toContain('<svg');
      expect(line).not.toContain(tmpRoot);
      expect(line).not.toContain(tmpdir());
      expect(line).not.toContain('access_token');
      expect(line).not.toMatch(/eyJ[\w-]+\.[\w-]+\./); // a JWT
      expect(line).not.toMatch(/form-data|Content-Disposition/i); // multipart
    }
    jest.restoreAllMocks();
  });

  // --- helpers --------------------------------------------------------------

  const http = () => request(app.getHttpServer());

  const tokenOf = (userId: string) => app.get(TokenService).signAccess(userId);

  interface Upload {
    content: string | Buffer;
    filename: string;
    contentType?: string;
    fields?: Record<string, string>;
  }

  const convert = (
    userId: string,
    { content, filename, contentType, fields = {} }: Upload,
  ) => {
    let req = http()
      .post('/api/images/convert')
      .set('Cookie', `access_token=${tokenOf(userId)}`);
    for (const [name, value] of Object.entries(fields)) {
      req = req.field(name, value);
    }
    return req.attach(
      'file',
      Buffer.isBuffer(content) ? content : Buffer.from(content),
      { filename, contentType: contentType ?? 'application/octet-stream' },
    );
  };

  /** Collects the body as raw bytes, whatever its Content-Type. */
  const binary = (
    res: request.Response,
    callback: (err: Error | null, body: Buffer) => void,
  ) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => callback(null, Buffer.concat(chunks)));
  };

  /** Alice converts a file; the body is kept as bytes. */
  const convertRaw = (upload: Upload) =>
    convert(aliceId, upload).buffer(true).parse(binary);

  const bodyOf = (res: request.Response): Buffer => res.body as Buffer;

  /** `options` as the client sends it: a JSON text field. */
  const withOptions = (targetFormat: string, options?: object) => ({
    targetFormat,
    ...(options && { options: JSON.stringify(options) }),
  });

  /**
   * The status, the `task.md` code, and nothing private in the body: not
   * the file's marker, the temporary path, the JWT, a cookie or a stack.
   */
  const expectError = (
    res: request.Response,
    status: number,
    code: string,
    userId = aliceId,
  ) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['content-disposition']).toBeUndefined();

    const body = res.text;
    expect(body).not.toContain(MARKER);
    expect(body).not.toContain(NAME_MARKER);
    expect(body).not.toContain('<svg');
    expect(body).not.toContain(tmpRoot);
    expect(body).not.toContain(tmpdir());
    expect(body).not.toContain(tokenOf(userId));
    expect(body).not.toContain('access_token');
    expect(body).not.toMatch(/\bat .+:\d+:\d+/); // a stack frame
    expect(body).not.toMatch(/stack/i);
  };

  const historyOf = (userId: string): Promise<HistoryRow[]> =>
    db.query(
      `SELECT type, source_format, target_format, status, error_code, output_size
         FROM transformations
        WHERE user_id = $1 ORDER BY created_at DESC, id DESC`,
      [userId],
    );

  const latestHistory = async (userId = aliceId) =>
    (await historyOf(userId))[0];

  /** A 200 image download with every header of §1.3.1 and its history row. */
  const expectImage = async (
    res: request.Response,
    source: string,
    target: 'png' | 'jpeg',
  ) => {
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(res.headers['content-type']).toBe(`image/${target}`);
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="converted.${target}"`,
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-length']).toBe(String(body.length));

    const metadata = await sharp(body).metadata();
    expect(metadata.format).toBe(target);
    // Re-encoded without the original metadata.
    expect(metadata.exif).toBeUndefined();
    expect(metadata.icc).toBeUndefined();

    expect(await latestHistory()).toEqual({
      type: 'image',
      source_format: source,
      target_format: target,
      status: 'success',
      error_code: null,
      output_size: body.length,
    });
    return { body, metadata };
  };

  /** Refused by the library: recorded as an attempt with the safe code. */
  const expectRecordedError = async (
    res: request.Response,
    status: number,
    code: string,
  ) => {
    expectError(res, status, code);
    expect(await latestHistory()).toMatchObject({
      type: 'image',
      status: 'error',
      error_code: code,
      output_size: null,
    });
  };

  /** Refused before the library: no history row (2.0). */
  const expectRefusedEarly = async (
    send: () => Promise<request.Response>,
    status: number,
    code: string,
  ) => {
    const before = (await historyOf(aliceId)).length;
    expectError(await send(), status, code);
    expect(await historyOf(aliceId)).toHaveLength(before);
  };

  // --- 200: the four directions ---------------------------------------------

  describe('200: the four directions', () => {
    it('png → jpeg flattens the transparency onto the white default', async () => {
      const res = await convertRaw({
        content: await halfTransparentPng(),
        filename: `${NAME_MARKER}.png`,
        contentType: 'image/png',
        fields: withOptions('jpeg'),
      });

      const { body, metadata } = await expectImage(res, 'png', 'jpeg');
      expect(metadata).toMatchObject({ width: 20, height: 10 });
      expect(metadata.hasAlpha).toBe(false);
      await expectColor(body, [2, 5], rgb(RED));
      await expectColor(body, [17, 5], rgb(WHITE));
    });

    it('png → jpeg uses the background and quality from options', async () => {
      const png = await halfTransparentPng();
      const green = await convertRaw({
        content: png,
        filename: 'picture.png',
        fields: withOptions('jpeg', { background: '#00ff00', quality: 100 }),
      });

      const { body } = await expectImage(green, 'png', 'jpeg');
      await expectColor(body, [2, 5], rgb(RED));
      await expectColor(body, [17, 5], rgb(GREEN));

      const detailed = await noise(64).png().toBuffer();
      const low = await convertRaw({
        content: detailed,
        filename: 'picture.png',
        fields: withOptions('jpeg', { quality: 10 }),
      });
      const high = await convertRaw({
        content: detailed,
        filename: 'picture.png',
        fields: withOptions('jpeg', { quality: 100 }),
      });
      expect(bodyOf(low).length).toBeLessThan(bodyOf(high).length);
    });

    it('jpeg → png applies the EXIF orientation and drops EXIF and GPS', async () => {
      // Red on the left, blue on the right; 6 = "rotate 90° clockwise".
      const jpeg = await solid(32, 16, BLUE)
        .composite([
          { input: await solid(16, 16, RED).png().toBuffer(), left: 0, top: 0 },
        ])
        .withExif({
          IFD0: { Copyright: MARKER },
          IFD3: { GPSMapDatum: 'SECRET-GPS-DATUM', GPSLatitudeRef: 'N' },
        })
        .withMetadata({ orientation: 6 })
        .jpeg({ chromaSubsampling: '4:4:4' })
        .toBuffer();
      const before = await sharp(jpeg).metadata();
      expect(before.orientation).toBe(6);
      expect(jpeg.includes('SECRET-GPS-DATUM')).toBe(true);

      const res = await convertRaw({
        content: jpeg,
        filename: 'photo.jpg',
        contentType: 'image/jpeg',
        fields: withOptions('png'),
      });

      const { body, metadata } = await expectImage(res, 'jpeg', 'png');
      // Turned: 16 × 32, and no orientation tag left to turn it again.
      expect(metadata).toMatchObject({ width: 16, height: 32 });
      expect(metadata.orientation).toBeUndefined();
      await expectColor(body, [8, 2], rgb(RED));
      await expectColor(body, [8, 29], rgb(BLUE));
      expect(body.includes('SECRET-GPS-DATUM')).toBe(false);
      expect(body.includes(MARKER)).toBe(false);
    });

    it('accepts .jpeg as well as .jpg', async () => {
      const res = await convertRaw({
        content: await solid(8, 8, BLUE).jpeg().toBuffer(),
        filename: 'photo.jpeg',
        fields: withOptions('png'),
      });

      await expectImage(res, 'jpeg', 'png');
    });

    it('svg → png keeps the transparency and a single side keeps the ratio', async () => {
      const res = await convertRaw({
        content: svg('width="20" height="10"', `<!-- ${MARKER} -->`),
        filename: `${NAME_MARKER}.svg`,
        contentType: 'image/svg+xml',
        fields: withOptions('png', { width: 40 }),
      });

      const { body, metadata } = await expectImage(res, 'svg', 'png');
      expect(metadata).toMatchObject({ width: 40, height: 20 });
      // The square grew with the picture; the rest stays transparent.
      await expectColor(body, [5, 5], [...rgb(RED), 255]);
      await expectColor(body, [30, 15], [0, 0, 0, 0]);
      expect(body.includes(MARKER)).toBe(false);
    });

    it('svg → jpeg gets the background, quality and both sides', async () => {
      const res = await convertRaw({
        content: svg('width="20" height="20"'),
        filename: 'drawing.svg',
        fields: withOptions('jpeg', {
          width: 40,
          height: 40,
          background: '#00ff00',
          quality: 95,
        }),
      });

      const { body, metadata } = await expectImage(res, 'svg', 'jpeg');
      expect(metadata).toMatchObject({ width: 40, height: 40 });
      await expectColor(body, [5, 5], rgb(RED));
      await expectColor(body, [30, 30], rgb(GREEN));
    });

    it('logs the final width and height of a success', async () => {
      const res = await convertRaw({
        content: svg('width="20" height="10"'),
        filename: `${NAME_MARKER}.svg`,
        fields: withOptions('png', { height: 30 }),
      });
      expect(res.status).toBe(200);

      const audit = logLines.filter((line) =>
        line.startsWith('transformation.attempt '),
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatch(
        /type=image sourceFormat=svg targetFormat=png inputSize=\d+ outputSize=\d+ width=60 height=30 result=success/,
      );
    });
  });

  // --- the size of an SVG ---------------------------------------------------

  describe('the size of an SVG', () => {
    it.each<[string, string, object | undefined, [number, number]]>([
      ['its own size', 'width="30" height="20"', undefined, [30, 20]],
      ['only a viewBox', 'viewBox="0 0 30 20"', undefined, [30, 20]],
      ['none at all → 1024 × 1024', '', undefined, [1024, 1024]],
      [
        'both sides from options',
        'width="30" height="20"',
        { width: 7, height: 9 },
        [7, 9],
      ],
      [
        'one side keeps the ratio',
        'width="30" height="20"',
        { height: 40 },
        [60, 40],
      ],
      [
        'a huge SVG drawn small',
        'width="100000" height="50000"',
        { width: 100 },
        [100, 50],
      ],
    ])('%s', async (_, attributes, options, [width, height]) => {
      const res = await convertRaw({
        content: svg(attributes),
        filename: 'drawing.svg',
        fields: withOptions('png', options),
      });

      const { metadata } = await expectImage(res, 'svg', 'png');
      expect(metadata).toMatchObject({ width, height });
    });

    it('allows exactly 4096 px per side', async () => {
      const res = await convertRaw({
        content: svg('width="4096" height="1"'),
        filename: 'drawing.svg',
        fields: withOptions('png'),
      });

      const { metadata } = await expectImage(res, 'svg', 'png');
      expect(metadata).toMatchObject({ width: 4096, height: 1 });
    });

    it.each<[string, string, object | undefined]>([
      ['its own size', 'width="5000" height="10"', undefined],
      ['a size from the viewBox', 'viewBox="0 0 10 5000"', undefined],
      [
        'one side that makes the other too big',
        'width="1" height="100"',
        { width: 100 },
      ],
    ])(
      '400 for a result over 4096 px from %s, recorded',
      async (_, attributes, options) => {
        await expectRecordedError(
          await convert(aliceId, {
            content: svg(attributes),
            filename: 'drawing.svg',
            fields: withOptions('png', options),
          }),
          400,
          'bad_request',
        );
      },
    );
  });

  // --- dangerous files --------------------------------------------------------

  describe('dangerous and broken files', () => {
    let server: Server;
    let requests: number;

    beforeAll(async () => {
      requests = 0;
      server = createServer((_request, response) => {
        requests += 1;
        response.end();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
    });

    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    it('removes a script, handlers, foreignObject and external links, and draws the rest', async () => {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const dangerous = svg(
        'width="20" height="20" onload="alert(1)"',
        `<script>alert('${MARKER}')</script>` +
          `<foreignObject width="20" height="20"><p>${MARKER}</p></foreignObject>` +
          `<style>@import url("${url}/a.css");</style>` +
          `<image href="${url}/a.png" x="10" width="10" height="20"/>` +
          `<image href="file:///etc/passwd" x="10" width="10" height="20"/>` +
          `<rect x="0" y="10" width="10" height="10" fill="blue" onclick="alert(2)"/>`,
      );

      const res = await convertRaw({
        content: dangerous,
        filename: 'drawing.svg',
        fields: withOptions('png'),
      });

      const { body } = await expectImage(res, 'svg', 'png');
      // The shapes are there; the place of the external images stays empty.
      await expectColor(body, [2, 15], [...rgb(BLUE), 255]);
      await expectColor(body, [15, 5], [0, 0, 0, 0]);
      expect(body.includes(MARKER)).toBe(false);
      // Nothing was loaded from the network.
      expect(requests).toBe(0);
    });

    it.each([
      [
        'a DTD',
        `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">${svg('width="20" height="20"')}`,
      ],
      [
        'an external entity (XXE)',
        `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>${svg('width="20" height="20"', `<text>&x;${MARKER}</text>`)}`,
      ],
      [
        'broken XML',
        `<svg ${XMLNS} width="20" height="20"><g><text>${MARKER}</svg>`,
      ],
    ])('400 for an SVG with %s, recorded', async (_, content) => {
      await expectRecordedError(
        await convert(aliceId, {
          content,
          filename: 'drawing.svg',
          fields: withOptions('png'),
        }),
        400,
        'bad_request',
      );
    });

    it('400 for a pixel bomb: a tiny PNG that declares 25 million pixels', async () => {
      const bomb = await sharp({
        create: {
          width: 5000,
          height: 5000,
          channels: 3,
          background: '#ff0000',
        },
      })
        .png({ palette: true, compressionLevel: 9 })
        .toBuffer();
      expect(bomb.length).toBeLessThan(PNG_MAX_BYTES);

      await expectRecordedError(
        await convert(aliceId, {
          content: bomb,
          filename: 'bomb.png',
          fields: withOptions('jpeg'),
        }),
        400,
        'bad_request',
      );
    });

    it('400 for a PNG side over 4096 px, even with few pixels', async () => {
      await expectRecordedError(
        await convert(aliceId, {
          content: await solid(4097, 1, OPAQUE_RED).png().toBuffer(),
          filename: 'wide.png',
          fields: withOptions('jpeg'),
        }),
        400,
        'bad_request',
      );
    });

    it.each([
      [
        'a JPEG cut in the middle',
        async () => {
          const jpeg = await noise(64).jpeg().toBuffer();
          return jpeg.subarray(0, Math.floor(jpeg.length / 2));
        },
        'photo.jpg',
        'png',
      ],
      [
        'a PNG with broken pixel data',
        async () => {
          const png = await noise(32).png().toBuffer();
          const middle = Math.floor(png.length / 2);
          return Buffer.concat([
            png.subarray(0, middle),
            Buffer.from(MARKER),
            png.subarray(middle + MARKER.length),
          ]);
        },
        'picture.png',
        'jpeg',
      ],
    ])('400 for %s, recorded', async (_, make, filename, target) => {
      await expectRecordedError(
        await convert(aliceId, {
          content: await make(),
          filename,
          fields: withOptions(target),
        }),
        400,
        'bad_request',
      );
    });

    it.each([
      ['a JPEG renamed to .png', 'jpeg', 'picture.png', undefined],
      ['a PNG renamed to .jpg', 'png', 'photo.jpg', undefined],
      ['an SVG renamed to .png', 'svg', 'picture.png', undefined],
      ['a PNG renamed to .svg', 'png', 'drawing.svg', undefined],
      ['a PNG sent as image/jpeg', 'png', 'picture.png', 'image/jpeg'],
      ['an unsupported extension', 'png', 'picture.gif', undefined],
    ])(
      '415 for %s, before the library',
      async (_, kind, filename, contentType) => {
        const content =
          kind === 'svg'
            ? Buffer.from(svg('width="8" height="8"'))
            : await solid(8, 8, OPAQUE_RED)
                .toFormat(kind as 'png' | 'jpeg')
                .toBuffer();

        await expectRefusedEarly(
          () =>
            convert(aliceId, {
              content,
              filename,
              contentType,
              fields: withOptions(filename.endsWith('.png') ? 'jpeg' : 'png'),
            }),
          415,
          'unsupported_media_type',
        );
      },
    );
  });

  // --- directions and options -------------------------------------------------

  describe('directions and options, before the library', () => {
    let png: Buffer;

    beforeAll(async () => {
      png = await solid(8, 8, OPAQUE_RED).png().toBuffer();
    });

    const pngTo = (fields: Record<string, string>) => () =>
      convert(aliceId, { content: png, filename: 'picture.png', fields });

    it.each(['png', 'svg', 'webp'])('415 for png → %s', async (target) => {
      await expectRefusedEarly(
        pngTo({ targetFormat: target }),
        415,
        'unsupported_media_type',
      );
    });

    it.each<[string, Record<string, string>]>([
      ['no targetFormat', {}],
      [
        'width for a PNG source',
        { targetFormat: 'jpeg', options: '{"width":10}' },
      ],
      ['an unknown option', { targetFormat: 'jpeg', options: '{"dpi":300}' }],
      [
        'quality over 100',
        { targetFormat: 'jpeg', options: '{"quality":101}' },
      ],
      [
        'a background that is not #RRGGBB',
        { targetFormat: 'jpeg', options: '{"background":"white"}' },
      ],
      [
        'options that are not JSON',
        { targetFormat: 'jpeg', options: `{${MARKER}` },
      ],
      ['an unknown field', { targetFormat: 'jpeg', extra: 'x' }],
      ['save that is not true/false', { targetFormat: 'jpeg', save: 'yes' }],
    ])('400 for %s', async (_, fields) => {
      await expectRefusedEarly(pngTo(fields), 400, 'bad_request');
    });

    it.each([
      ['quality', '{"quality":80}'],
      ['background', '{"background":"#000000"}'],
    ])('400 for %s with a PNG target (jpeg → png)', async (_, options) => {
      const jpeg = await solid(8, 8, BLUE).jpeg().toBuffer();
      await expectRefusedEarly(
        () =>
          convert(aliceId, {
            content: jpeg,
            filename: 'photo.jpg',
            fields: { targetFormat: 'png', options },
          }),
        400,
        'bad_request',
      );
    });

    it('400 for an SVG width over 4096 in options', async () => {
      await expectRefusedEarly(
        () =>
          convert(aliceId, {
            content: svg('width="20" height="20"'),
            filename: 'drawing.svg',
            fields: withOptions('png', { width: 4097 }),
          }),
        400,
        'bad_request',
      );
    });

    it('accepts save=false and save=true', async () => {
      for (const save of ['false', 'true']) {
        const res = await convertRaw({
          content: png,
          filename: 'picture.png',
          fields: { targetFormat: 'jpeg', save },
        });
        await expectImage(res, 'png', 'jpeg');
      }
    });
  });

  // --- 401 / 403 ------------------------------------------------------------

  describe('401 and 403, before the file is parsed', () => {
    it('401 without a session', async () => {
      const res = await http()
        .post('/api/images/convert')
        .field('targetFormat', 'jpeg')
        .attach('file', Buffer.from(MARKER), 'picture.png');

      expectError(res, 401, 'invalid_session');
    });

    it('401 for a user who is not active', async () => {
      expectError(
        await convert(blockedId, {
          content: Buffer.from(MARKER),
          filename: 'picture.png',
          fields: withOptions('jpeg'),
        }),
        401,
        'invalid_session',
        blockedId,
      );
    });

    it('403 permission_denied without transformations@convert, even for a broken file', async () => {
      expectError(
        await convert(noRoleId, {
          content: `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg>&x;${MARKER}`,
          filename: 'drawing.svg',
          fields: { targetFormat: 'png', options: '{broken' },
        }),
        403,
        'permission_denied',
        noRoleId,
      );
      expect(await historyOf(noRoleId)).toHaveLength(0);
    });

    it('403 permission_denied, not 413, for a file over every limit (the body is never read)', async () => {
      const big = await noise(200).png().toBuffer();
      expect(big.length).toBeGreaterThan(PNG_MAX_BYTES);

      expectError(
        await convert(noRoleId, {
          content: big,
          filename: 'picture.png',
          fields: withOptions('jpeg'),
        }),
        403,
        'permission_denied',
        noRoleId,
      );
      expect(await historyOf(noRoleId)).toHaveLength(0);
    });

    it('403 csrf_rejected from an untrusted origin', async () => {
      expectError(
        await convert(aliceId, {
          content: Buffer.from(MARKER),
          filename: 'picture.png',
          fields: withOptions('jpeg'),
        }).set('Origin', 'https://evil.example'),
        403,
        'csrf_rejected',
      );
    });

    it('writes no attempt line for a refusal before the handler', async () => {
      await convert(noRoleId, {
        content: Buffer.from(MARKER),
        filename: `${NAME_MARKER}.png`,
        fields: withOptions('jpeg'),
      });

      expect(
        logLines.filter((line) => line.startsWith('transformation.attempt ')),
      ).toEqual([]);
    });
  });

  // --- 413 ------------------------------------------------------------------

  describe('413 payload_too_large', () => {
    it("refuses a JPEG over its own limit, though under the PNG's", async () => {
      const jpeg = await noise(200).jpeg({ quality: 90 }).toBuffer();
      expect(jpeg.length).toBeGreaterThan(JPEG_MAX_BYTES);
      expect(jpeg.length).toBeLessThan(PNG_MAX_BYTES);

      await expectRefusedEarly(
        () =>
          convert(aliceId, {
            content: jpeg,
            filename: 'photo.jpg',
            fields: withOptions('png'),
          }),
        413,
        'payload_too_large',
      );
    });

    it('refuses a file over the largest input limit while uploading', async () => {
      const png = await noise(200).png().toBuffer();
      expect(png.length).toBeGreaterThan(PNG_MAX_BYTES);

      await expectRefusedEarly(
        () =>
          convert(aliceId, {
            content: png,
            filename: 'picture.png',
            fields: withOptions('jpeg'),
          }),
        413,
        'payload_too_large',
      );
    });

    it('refuses a result over the result limit and records it', async () => {
      // A 300-byte SVG that draws 300 × 300 px of noise: a PNG of ~300 KiB.
      const content =
        `<svg ${XMLNS} width="300" height="300">` +
        '<filter id="n"><feTurbulence baseFrequency="0.9" numOctaves="2"/></filter>' +
        '<rect width="300" height="300" filter="url(#n)"/></svg>';

      await expectRecordedError(
        await convert(aliceId, {
          content,
          filename: 'noise.svg',
          fields: withOptions('png'),
        }),
        413,
        'payload_too_large',
      );
    });
  });

  // --- 504 ------------------------------------------------------------------

  describe('504 gateway_timeout', () => {
    it('stops a slow SVG on time, kills its process and frees the slot', async () => {
      runner.timeOut = true;
      const startedAt = Date.now();

      const res = await convert(aliceId, {
        content: SLOW_SVG,
        filename: 'slow.svg',
        fields: withOptions('png'),
      });

      await expectRecordedError(res, 504, 'gateway_timeout');
      expect(Date.now() - startedAt).toBeLessThan(SHORT_TIMEOUT_MS + 2_000);

      // The work really stopped: the process got SIGKILL and is gone.
      expect(runner.started).toHaveLength(1);
      const [child] = runner.started;
      expect(child.signalCode).toBe('SIGKILL');
      // Signal 0 only asks whether the process exists.
      expect(() => process.kill(child.pid!, 0)).toThrow('ESRCH');
      expect(runner.fast['processes'].size).toBe(0);

      // The only slot serves the next request.
      const next = await convertRaw({
        content: await solid(8, 8, OPAQUE_RED).png().toBuffer(),
        filename: 'picture.png',
        fields: withOptions('jpeg'),
      });
      await expectImage(next, 'png', 'jpeg');
    });
  });

  // --- the formats list -------------------------------------------------------

  describe('GET /api/images/convert/formats', () => {
    it('lists exactly the four directions of §1.3.4, in its order', async () => {
      const res = await http()
        .get('/api/images/convert/formats')
        .set('Cookie', `access_token=${tokenOf(aliceId)}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual([
        { source: 'png', target: ['jpeg'] },
        { source: 'jpeg', target: ['png'] },
        { source: 'svg', target: ['png', 'jpeg'] },
      ]);
    });

    it('leaves the text list of 2.1 as it was', async () => {
      const res = await http()
        .get('/api/convert/formats')
        .set('Cookie', `access_token=${tokenOf(aliceId)}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual([
        { source: 'csv', target: ['json', 'xml', 'yaml'] },
        { source: 'json', target: ['csv', 'xml', 'yaml'] },
        { source: 'xml', target: ['csv', 'json', 'yaml'] },
        { source: 'yaml', target: ['csv', 'json', 'xml'] },
      ]);
    });

    it('404 without the /api prefix, here and for the conversion', async () => {
      const cookie = `access_token=${tokenOf(aliceId)}`;
      const responses = [
        await http().post('/images/convert').set('Cookie', cookie),
        await http().get('/images/convert/formats').set('Cookie', cookie),
      ];

      expect(responses.map(({ status }) => status)).toEqual([404, 404]);
    });

    it('401 without a session', async () => {
      expectError(
        await http().get('/api/images/convert/formats'),
        401,
        'invalid_session',
      );
    });

    it('403 without transformations@convert', async () => {
      expectError(
        await http()
          .get('/api/images/convert/formats')
          .set('Cookie', `access_token=${tokenOf(noRoleId)}`),
        403,
        'permission_denied',
        noRoleId,
      );
    });
  });

  it('leaves nothing in the temporary area after all these attempts', () => {
    // Each attempt deletes its own folder in every outcome, the 504 too.
    expect(readdirSync(tmpRoot)).toEqual([]);
  });
});
