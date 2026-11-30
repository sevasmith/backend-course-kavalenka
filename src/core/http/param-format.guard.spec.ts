import { BadRequestException, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { ErrorCode } from './api-error';
import { ParamFormat, ParamFormatGuard } from './param-format.guard';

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

describe('ParamFormatGuard', () => {
  const guard = new ParamFormatGuard(new Reflector());

  const contextFor = (
    target: new () => object,
    method: string,
    params: unknown,
  ): ExecutionContext =>
    ({
      getClass: () => target,
      getHandler: () => Reflect.get(target.prototype, method) as object,
      switchToHttp: () => ({ getRequest: () => ({ params }) }),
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
});
