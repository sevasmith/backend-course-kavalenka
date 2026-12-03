import { Controller, Patch, ValidationPipe } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateUserBody } from './update-user-body';

@Controller()
class EchoController {
  @Patch()
  update(@UpdateUserBody() body: UpdateUserDto) {
    return { isDto: body instanceof UpdateUserDto, body };
  }
}

/**
 * A real Nest + Fastify app with the same global pipe and `rawBody` as
 * `main.ts`, so the test also proves the global pipe doesn't strip unknown
 * fields before `UpdateUserBodyPipe` sees them.
 */
describe('@UpdateUserBody()', () => {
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

  const patch = (payload: string, contentType = 'application/json') =>
    app.inject({
      method: 'PATCH',
      url: '/',
      headers: { 'content-type': contentType },
      payload,
    });

  describe('accepts', () => {
    it.each([
      ['displayName only', { displayName: 'Ann' }],
      ['displayName: null (clears it)', { displayName: null }],
      ['email only', { email: 'a@example.com' }],
      ['status active', { status: 'active' }],
      ['status blocked', { status: 'blocked' }],
      [
        'all three fields',
        { displayName: 'Ann', email: 'a@example.com', status: 'blocked' },
      ],
    ])('%s', async (_name, body) => {
      const response = await patch(JSON.stringify(body));

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ isDto: true, body });
    });

    it('normalizes the values', async () => {
      const response = await patch(
        JSON.stringify({ displayName: '  José ', email: ' A+x@Ex.COM ' }),
      );

      expect(response.json()).toEqual({
        isDto: true,
        body: { displayName: 'José', email: 'a+x@ex.com' },
      });
    });
  });

  describe('rejects with 400', () => {
    it.each([
      ['an empty object', '{}'],
      ['an array', '[{"displayName":"Ann"}]'],
      ['a string', '"Ann"'],
      ['null', 'null'],
      ['a repeated key', '{"displayName":"a","displayName":"b"}'],
      [
        'a repeated key in another form',
        '{"email":"a@x.io","\\u0065mail":"b@x.io"}',
      ],
      ['an unknown field', '{"displayName":"Ann","foo":1}'],
      [
        'more than 3 fields',
        '{"displayName":"Ann","email":"a@x.io","status":"active","role":"admin"}',
      ],
      [
        'an allowed field repeated among 3 keys',
        '{"displayName":"a","email":"a@x.io","displayName":"b"}',
      ],
      ['a repeated key in a nested object', '{"displayName":{"a":1,"a":2}}'],
      ['__proto__', '{"__proto__":{"displayName":"Ann"}}'],
      ['malformed JSON', '{"displayName":"Ann"'],
      ['id', '{"id":"x"}'],
      ['photoUrl', '{"photoUrl":"x"}'],
      ['password', '{"password":"secret12"}'],
      ['passwordHash', '{"passwordHash":"x"}'],
      ['roles', '{"roles":["admin"]}'],
      ['createdAt', '{"createdAt":"2026-01-01"}'],
      ['updatedAt', '{"updatedAt":"2026-01-01"}'],
      ['email: null', '{"email":null}'],
      ['status: null', '{"status":null}'],
      ['an invalid email', '{"email":"not-an-email"}'],
      ['status pending', '{"status":"pending"}'],
      ['status deleted', '{"status":"deleted"}'],
      ['status in another case', '{"status":"Active"}'],
      ['status as an empty string', '{"status":""}'],
      ['status as a number', '{"status":1}'],
      ['email as a number', '{"email":42}'],
      ['a whitespace-only displayName', '{"displayName":"   "}'],
      ['an 81-character displayName', `{"displayName":"${'a'.repeat(81)}"}`],
      ['a displayName with a control character', '{"displayName":"a\\u0007b"}'],
      ['a non-string displayName', '{"displayName":42}'],
    ])('%s', async (_name, payload) => {
      const response = await patch(payload);

      expect(response.statusCode).toBe(400);
    });

    it('names the unknown field in the message', async () => {
      const response = await patch('{"displayName":"Ann","role":"admin"}');

      expect(response.json()).toMatchObject({
        statusCode: 400,
        message: ['property role should not exist'],
      });
    });
  });

  describe('content type', () => {
    it.each(['application/json; charset=utf-8', 'Application/JSON'])(
      'accepts %s',
      async (contentType) => {
        const response = await patch('{"displayName":"Ann"}', contentType);

        expect(response.statusCode).toBe(200);
      },
    );

    it.each([
      ['a form body', 'application/x-www-form-urlencoded', 'displayName=Ann'],
      // The body that froze the process before the fix: an unclosed quote.
      [
        'a form body with a quote',
        'application/x-www-form-urlencoded',
        'displayName="Ann',
      ],
      ['plain text', 'text/plain', '{"displayName":"Ann"}'],
    ])(
      'rejects %s with 415 unsupported_media_type',
      async (_name, contentType, payload) => {
        const response = await patch(payload, contentType);

        expect(response.statusCode).toBe(415);
        expect(response.json()).toMatchObject({
          message: 'Content-Type must be application/json',
        });
      },
    );
  });
});
