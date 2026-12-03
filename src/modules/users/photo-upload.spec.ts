import { Controller, Put, Req } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { FastifyRequest } from 'fastify';

import {
  MAX_UPLOAD_FILE_BYTES,
  registerMultipart,
} from '@/core/http/multipart';
import { readPhotoUpload } from './photo-upload';

@Controller()
class EchoController {
  @Put()
  async upload(@Req() request: FastifyRequest) {
    const upload = await readPhotoUpload(request);
    return { size: upload.data.length, mimetype: upload.mimetype };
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
    const disposition = part.filename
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

const photo = (size = 10, name = 'file'): Part => ({
  name,
  filename: 'me.jpg',
  type: 'image/jpeg',
  data: Buffer.alloc(size, 1),
});

/**
 * A real Nest + Fastify app with the same multipart setup as `main.ts`:
 * the limits are busboy's, so only a real parser can prove them.
 */
describe('readPhotoUpload', () => {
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

  const put = (body: {
    payload: Buffer | string;
    headers: Record<string, string>;
  }) => app.inject({ method: 'PUT', url: '/', ...body });

  it('returns the one file and its declared type', async () => {
    const response = await put(multipart([photo(10)]));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ size: 10, mimetype: 'image/jpeg' });
  });

  it('accepts a file of exactly 5 MiB', async () => {
    const response = await put(multipart([photo(MAX_UPLOAD_FILE_BYTES)]));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ size: MAX_UPLOAD_FILE_BYTES });
  });

  it('is 413 for one byte more', async () => {
    const response = await put(multipart([photo(MAX_UPLOAD_FILE_BYTES + 1)]));

    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ code: 'payload_too_large' });
  });

  it.each<[string, Part[]]>([
    ['no parts', []],
    ['a text field only', [{ name: 'file', data: 'hello' }]],
    ['a file and a text field', [photo(), { name: 'note', data: 'hi' }]],
    ['a text field before the file', [{ name: 'note', data: 'hi' }, photo()]],
    ['two files', [photo(), photo()]],
    ['a file under another name', [photo(10, 'avatar')]],
  ])('is 400 for %s', async (_, parts) => {
    const response = await put(multipart(parts));

    expect(response.statusCode).toBe(400);
  });

  it('is 400 for a body cut short (no closing boundary)', async () => {
    const response = await put(multipart([photo()], { close: false }));

    expect(response.statusCode).toBe(400);
  });

  it('is 415 when the request is not multipart', async () => {
    const response = await put({
      payload: JSON.stringify({ file: 'abc' }),
      headers: { 'content-type': 'application/json' },
    });

    expect(response.statusCode).toBe(415);
    expect(response.json()).toMatchObject({ code: 'unsupported_media_type' });
  });

  it('never echoes the file name in an error', async () => {
    const response = await put(
      multipart([{ ...photo(), filename: 'secret-name.jpg' }, photo()]),
    );

    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('secret-name');
  });
});
