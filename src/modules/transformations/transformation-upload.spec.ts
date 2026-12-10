import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import { Controller, Post, Req } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { FastifyRequest } from 'fastify';

import { registerMultipart } from '@/core/http/multipart';
import {
  MAX_TRANSFORMATION_FIELD_BYTES,
  readTransformationUpload,
} from './transformation-upload';

const MAX_FILE_BYTES = 16;
const RULES = {
  maxFileBytes: MAX_FILE_BYTES,
  fields: ['targetFormat', 'save'],
};

/** Collects the stream in memory: the test stand-in for a temporary file. */
async function collect(file: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of file) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** What every sink saw, to prove a stopped upload fails the sink too. */
const sinkOutcomes: string[] = [];

async function recordingSink(file: Readable): Promise<Buffer> {
  try {
    const data = await collect(file);
    sinkOutcomes.push('done');
    return data;
  } catch (error) {
    sinkOutcomes.push('failed');
    throw error;
  }
}

@Controller()
class EchoController {
  @Post('convert')
  async convert(@Req() request: FastifyRequest) {
    const upload = await readTransformationUpload(
      request,
      RULES,
      recordingSink,
    );
    return {
      data: upload.file.toString(),
      size: upload.size,
      mimetype: upload.mimetype,
      extension: upload.extension,
      fields: upload.fields,
    };
  }

  @Post('no-fields')
  async noFields(@Req() request: FastifyRequest) {
    const upload = await readTransformationUpload(
      request,
      { maxFileBytes: MAX_FILE_BYTES, fields: [] },
      collect,
    );
    return { size: upload.size };
  }

  @Post('broken-sink')
  async brokenSink(@Req() request: FastifyRequest) {
    await readTransformationUpload(request, RULES, (file) => {
      file.resume();
      return Promise.reject(new Error('disk is full'));
    });
  }
}

const BOUNDARY = 'test-boundary-1234';

interface Part {
  name: string;
  /** A file part when set; a plain text field otherwise. */
  filename?: string;
  type?: string;
  data: Buffer | string;
}

/** A `multipart/form-data` body built by hand, so every case is explicit. */
function multipart(parts: Part[], { close = true } = {}) {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition =
      part.filename !== undefined
        ? `form-data; name="${part.name}"; filename="${part.filename}"`
        : `form-data; name="${part.name}"`;
    const type = part.type ? `\r\nContent-Type: ${part.type}` : '';
    chunks.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: ${disposition}${type}\r\n\r\n`,
      ),
      Buffer.from(part.data),
      Buffer.from('\r\n'),
    );
  }
  if (close) {
    chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  }
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
  };
}

const file = (
  data: Buffer | string = 'a,b\n1,2',
  filename = 'data.csv',
): Part => ({
  name: 'file',
  filename,
  type: 'text/csv',
  data,
});

const field = (name: string, data: string): Part => ({ name, data });

/**
 * A real Nest + Fastify app with the same multipart setup as `main.ts`:
 * the limits are busboy's, so only a real parser can prove them.
 */
describe('readTransformationUpload', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [EchoController],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    await registerMultipart(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(() => app.close());

  beforeEach(() => {
    sinkOutcomes.length = 0;
  });

  const post = (
    url: string,
    body: { payload: Buffer | string; headers: Record<string, string> },
  ) => app.inject({ method: 'POST', url, ...body });

  it('streams the file to the sink and returns the allowed fields', async () => {
    const response = await post(
      '/convert',
      multipart([file(), field('targetFormat', 'json'), field('save', 'true')]),
    );

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      data: 'a,b\n1,2',
      size: 7,
      mimetype: 'text/csv',
      extension: 'csv',
      fields: { targetFormat: 'json', save: 'true' },
    });
  });

  it('accepts the fields before the file and leaves out unsent ones', async () => {
    const response = await post(
      '/convert',
      multipart([field('targetFormat', 'yaml'), file()]),
    );

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ fields: { targetFormat: 'yaml' } });
  });

  it.each([
    ['DATA.CSV', 'csv'],
    ['archive.tar.gz', 'gz'],
    ['../../etc/passwd.json', 'json'],
    ['no-extension', null],
    ['weird.ext!', null],
    ['', null],
  ])('keeps only a safe extension of %j', async (filename, extension) => {
    const response = await post('/convert', multipart([file('x', filename)]));

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ extension });
  });

  it('accepts a file of exactly the limit', async () => {
    const response = await post(
      '/convert',
      multipart([file(Buffer.alloc(MAX_FILE_BYTES, 97))]),
    );

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ size: MAX_FILE_BYTES });
  });

  it('is 413 for one byte more, and the sink sees a failed stream', async () => {
    const response = await post(
      '/convert',
      multipart([file(Buffer.alloc(MAX_FILE_BYTES + 1, 97))]),
    );

    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ code: 'payload_too_large' });
    expect(sinkOutcomes).toEqual(['failed']);
  });

  it.each<[string, Part[]]>([
    ['no parts', []],
    ['a text field only', [field('targetFormat', 'json')]],
    ['an empty file', [file('')]],
    ['two files', [file(), file()]],
    ['a file under another name', [{ ...file(), name: 'upload' }]],
    ['an unknown field', [file(), field('note', 'hi')]],
    [
      'a repeated field',
      [file(), field('save', 'true'), field('save', 'false')],
    ],
    [
      'a field over the value limit',
      [
        file(),
        field('targetFormat', 'x'.repeat(MAX_TRANSFORMATION_FIELD_BYTES + 1)),
      ],
    ],
    [
      'a field sent as JSON',
      [file(), { name: 'save', type: 'application/json', data: 'true' }],
    ],
    ['a __proto__ field', [file(), field('__proto__', 'x')]],
  ])('is 400 for %s', async (_case, parts) => {
    const response = await post('/convert', multipart(parts));

    expect(response.statusCode).toBe(400);
  });

  it('is 400 for any field when the operation allows none', async () => {
    const response = await post(
      '/no-fields',
      multipart([file(), field('save', 'true')]),
    );

    expect(response.statusCode).toBe(400);
  });

  /** Sends the body in small pieces, so busboy parses it as it arrives. */
  const slowly = (payload: Buffer) =>
    Readable.from(
      (async function* () {
        for (let i = 0; i < payload.length; i += 8) {
          await sleep(1);
          yield payload.subarray(i, i + 8);
        }
      })(),
    );

  it('streams a body that arrives in pieces', async () => {
    const body = multipart([file(), field('targetFormat', 'json')]);
    const response = await app.inject({
      method: 'POST',
      url: '/convert',
      headers: body.headers,
      payload: slowly(body.payload),
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ data: 'a,b\n1,2', size: 7 });
  });

  it('is 413 when the limit is crossed while the body arrives', async () => {
    const body = multipart([file(Buffer.alloc(MAX_FILE_BYTES * 4, 97))]);
    const response = await app.inject({
      method: 'POST',
      url: '/convert',
      headers: body.headers,
      payload: slowly(body.payload),
    });

    expect(response.statusCode).toBe(413);
    expect(sinkOutcomes).toEqual(['failed']);
  });

  it('is 400 for a body cut short', async () => {
    const response = await post(
      '/convert',
      multipart([file()], { close: false }),
    );

    expect(response.statusCode).toBe(400);
  });

  it('is 415 when the body is not multipart', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/convert',
      payload: { file: 'x' },
    });

    expect(response.statusCode).toBe(415);
    expect(response.json()).toMatchObject({ code: 'unsupported_media_type' });
  });

  it('passes a sink error on as a server error, not a 400', async () => {
    const response = await post('/broken-sink', multipart([file()]));

    expect(response.statusCode).toBe(500);
  });

  it('never puts the original name in an error', async () => {
    const response = await post(
      '/convert',
      multipart([file('', 'secret-name.csv')]),
    );

    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('secret-name');
  });
});
