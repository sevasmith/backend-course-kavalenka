import { Controller, Post, ValidationPipe } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { IsString } from 'class-validator';

import { StrictBody } from './strict-json-body';

class NameDto {
  @IsString()
  name!: string;
}

@Controller()
class EchoController {
  @Post()
  create(@StrictBody(NameDto) body: NameDto) {
    return { isDto: body instanceof NameDto, body };
  }

  @Post('strip')
  strip(@StrictBody(NameDto, { unknownFields: 'strip' }) body: NameDto) {
    return { isDto: body instanceof NameDto, body };
  }
}

/**
 * A real Nest + Fastify app with the same global pipe and `rawBody` as
 * `main.ts`: the global pipe must not strip unknown fields first.
 */
describe('@StrictBody()', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [EchoController],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false, rawBody: true },
    );
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(() => app.close());

  const post = (payload: string, contentType = 'application/json', url = '/') =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': contentType },
      payload,
    });

  it('returns the validated DTO', async () => {
    const res = await post('{"name":"Ann"}');

    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ isDto: true, body: { name: 'Ann' } });
  });

  it.each([
    ['an unknown field', '{"name":"Ann","role":"admin"}'],
    ['a repeated key', '{"name":"Ann","name":"Bob"}'],
    ['an array', '[{"name":"Ann"}]'],
    ['a failed rule', '{"name":1}'],
  ])('rejects %s with 400', async (_case, payload) => {
    const res = await post(payload);

    expect(res.statusCode).toBe(400);
  });

  it('rejects a body that is not JSON with 415', async () => {
    const res = await post('name=Ann', 'text/plain');

    expect(res.statusCode).toBe(415);
    expect(res.json()).toMatchObject({
      message: 'Content-Type must be application/json',
    });
  });

  it('rejects a missing body with 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/' });

    expect(res.statusCode).toBe(400);
  });

  describe("with { unknownFields: 'strip' }", () => {
    const strip = (payload: string, contentType?: string) =>
      post(payload, contentType, '/strip');

    it('removes an unknown field', async () => {
      const res = await strip('{"name":"Ann","role":"admin"}');

      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual({ isDto: true, body: { name: 'Ann' } });
    });

    it.each([
      ['a repeated key', '{"name":"Ann","name":"Bob"}'],
      ['a repeated unknown key', '{"name":"Ann","x":1,"x":2}'],
      ['an array', '[{"name":"Ann"}]'],
      ['a failed rule', '{"name":1,"role":"admin"}'],
      ['a missing known field', '{"role":"admin"}'],
    ])('still rejects %s with 400', async (_case, payload) => {
      expect((await strip(payload)).statusCode).toBe(400);
    });

    it('still rejects a body that is not JSON with 415', async () => {
      expect((await strip('name=Ann', 'text/plain')).statusCode).toBe(415);
    });
  });
});
