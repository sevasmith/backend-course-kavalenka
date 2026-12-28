import { BadRequestException, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { ErrorCode } from './api-error';
import {
  HeaderFormat,
  OptionalHeaderFormat,
  ParamFormat,
  ParamFormatGuard,
} from './param-format.guard';

const ID = /^[a-z]+$/;
const NUM = /^[0-9]+$/;

@ParamFormat({ userId: ID })
class WithClassRules {
  route() {}

  @ParamFormat({ fileId: NUM })
  withExtra() {}

  @ParamFormat({ userId: NUM })
  overridden() {}
}

class WithoutRules {
  route() {}
}

@ParamFormat({ userId: ID })
class WithHeaderRules {
  @HeaderFormat({ 'Idempotency-Key': NUM })
  route() {}

  @OptionalHeaderFormat({ 'Idempotency-Key': NUM })
  optional() {}
}

class WithOptionalHeaderOnly {
  @OptionalHeaderFormat({ 'Idempotency-Key': NUM })
  route() {}
}

describe('ParamFormatGuard', () => {
  const guard = new ParamFormatGuard(new Reflector());

  const contextFor = (
    target: new () => object,
    method: string,
    params: unknown,
    headers: Record<string, unknown> = {},
  ): ExecutionContext =>
    ({
      getClass: () => target,
      getHandler: () => Reflect.get(target.prototype, method) as object,
      switchToHttp: () => ({ getRequest: () => ({ params, headers }) }),
    }) as unknown as ExecutionContext;

  const errorOf = (context: ExecutionContext): unknown => {
    try {
      guard.canActivate(context);
    } catch (error) {
      return error;
    }
    return undefined;
  };

  it('passes a route without rules, whatever the params', () => {
    expect(
      guard.canActivate(contextFor(WithoutRules, 'route', { userId: '!!' })),
    ).toBe(true);
  });

  it('passes a value that matches the class rule', () => {
    expect(
      guard.canActivate(contextFor(WithClassRules, 'route', { userId: 'abc' })),
    ).toBe(true);
  });

  it('rejects a value that does not match with 400 bad_request', () => {
    const error = errorOf(
      contextFor(WithClassRules, 'route', { userId: '<script>' }),
    );

    expect(error).toBeInstanceOf(BadRequestException);
    const response = (error as BadRequestException).getResponse();
    expect(response).toEqual({
      code: ErrorCode.BAD_REQUEST,
      message: 'Invalid userId',
    });
    expect(JSON.stringify(response)).not.toContain('<script>');
  });

  it.each([
    ['missing', {}],
    ['not a string', { userId: ['abc'] }],
    ['no params at all', undefined],
  ])('rejects a parameter that is %s', (_name, params) => {
    expect(errorOf(contextFor(WithClassRules, 'route', params))).toBeInstanceOf(
      BadRequestException,
    );
  });

  it('checks method rules on top of the class rules', () => {
    expect(
      guard.canActivate(
        contextFor(WithClassRules, 'withExtra', { userId: 'abc', fileId: '1' }),
      ),
    ).toBe(true);
    expect(
      errorOf(
        contextFor(WithClassRules, 'withExtra', {
          userId: 'abc',
          fileId: 'x',
        }),
      ),
    ).toBeInstanceOf(BadRequestException);
    expect(
      errorOf(
        contextFor(WithClassRules, 'withExtra', { userId: '1', fileId: '1' }),
      ),
    ).toBeInstanceOf(BadRequestException);
  });

  it('lets a method rule override the class rule for the same param', () => {
    expect(
      guard.canActivate(
        contextFor(WithClassRules, 'overridden', { userId: '123' }),
      ),
    ).toBe(true);
  });

  describe('header rules', () => {
    it('passes a header that matches (names are case-insensitive)', () => {
      expect(
        guard.canActivate(
          contextFor(
            WithHeaderRules,
            'route',
            { userId: 'abc' },
            { 'idempotency-key': '123' },
          ),
        ),
      ).toBe(true);
    });

    it.each([
      ['missing', {}],
      ['malformed', { 'idempotency-key': 'abc' }],
      ['repeated (an array)', { 'idempotency-key': ['1', '2'] }],
    ])('rejects a %s header with 400, without echoing it', (_name, headers) => {
      const error = errorOf(
        contextFor(WithHeaderRules, 'route', { userId: 'abc' }, headers),
      );

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as BadRequestException).getResponse()).toEqual({
        code: ErrorCode.BAD_REQUEST,
        message: 'Invalid Idempotency-Key',
      });
    });

    describe('optional', () => {
      const optional = (headers: Record<string, unknown>) =>
        contextFor(WithHeaderRules, 'optional', { userId: 'abc' }, headers);

      it.each([
        ['missing', {}],
        ['valid', { 'idempotency-key': '123' }],
      ])('passes a %s header', (_name, headers) => {
        expect(guard.canActivate(optional(headers))).toBe(true);
      });

      it.each([
        ['empty', { 'idempotency-key': '' }],
        ['malformed', { 'idempotency-key': 'abc' }],
        ['repeated (joined by Node)', { 'idempotency-key': '1, 2' }],
        ['repeated (an array)', { 'idempotency-key': ['1', '2'] }],
      ])('rejects a %s header with 400', (_name, headers) => {
        const error = errorOf(optional(headers));

        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as BadRequestException).getResponse()).toEqual({
          code: ErrorCode.BAD_REQUEST,
          message: 'Invalid Idempotency-Key',
        });
      });

      it('is checked on a route without any other rule', () => {
        const error = errorOf(
          contextFor(
            WithOptionalHeaderOnly,
            'route',
            {},
            { 'idempotency-key': 'abc' },
          ),
        );

        expect(error).toBeInstanceOf(BadRequestException);
      });
    });

    it('checks the path before the header', () => {
      const error = errorOf(
        contextFor(WithHeaderRules, 'route', { userId: '1' }, {}),
      );

      expect((error as BadRequestException).getResponse()).toMatchObject({
        message: 'Invalid userId',
      });
    });
  });
});
