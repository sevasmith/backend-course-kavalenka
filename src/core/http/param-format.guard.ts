import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';

import { apiError, ErrorCode } from './api-error';

export const PARAM_FORMAT_KEY = 'http:paramFormat';
export const HEADER_FORMAT_KEY = 'http:headerFormat';
export const OPTIONAL_HEADER_FORMAT_KEY = 'http:optionalHeaderFormat';

/**
 * Path parameter name → the pattern its whole value must match. Anchor the
 * pattern (`^…$`) and don't use the `g` flag: `test()` with `g` is stateful.
 */
export type ParamFormatRules = Record<string, RegExp>;

/**
 * Declares the format of path parameters, checked by `ParamFormatGuard`
 * before authentication. On a controller it applies to every route; on a
 * method it adds to (or overrides) the controller's rules.
 *
 * Example: `@ParamFormat({ userId: USER_ID_PATTERN })`.
 */
export const ParamFormat = (rules: ParamFormatRules) =>
  SetMetadata<string, ParamFormatRules>(PARAM_FORMAT_KEY, rules);

/**
 * Declares the format of request headers a route requires, checked by
 * `ParamFormatGuard` right after the path parameters, before authentication.
 * Header names are matched case-insensitively. A missing header fails.
 *
 * Example: `@HeaderFormat({ 'Idempotency-Key': /^[0-9a-f]{32}$/ })`.
 */
export const HeaderFormat = (rules: ParamFormatRules) =>
  SetMetadata<string, ParamFormatRules>(HEADER_FORMAT_KEY, rules);

/**
 * Like `@HeaderFormat()`, but a missing header passes. A header that was sent
 * must match, so an empty one still fails.
 */
export const OptionalHeaderFormat = (rules: ParamFormatRules) =>
  SetMetadata<string, ParamFormatRules>(OPTIONAL_HEADER_FORMAT_KEY, rules);

/**
 * Checks path parameter formats (then declared header formats) first,
 * before the security chain (1.4 §1.3.1, step 1: "Check the format of
 * `userId`", then 401, then RBAC; 1.6 §1.3.3, step 1: "the path and the
 * header").
 *
 * Why a guard and not a pipe: Nest runs pipes after all guards, so a pipe's
 * 400 would come after the 401 / 403. Registered in `AppModule` as the first
 * global guard. A route that needs that later 400 uses `ParamFormatPipe`.
 *
 * Checking the format first leaks nothing: the rule is public and the check
 * never looks at any data. The value is not transformed: the handler gets
 * exactly what was checked.
 *
 * Errors: 400 `bad_request`; the message names the parameter but never
 * echoes its value.
 */
@Injectable()
export class ParamFormatGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const rules = this.reflector.getAllAndMerge<ParamFormatRules>(
      PARAM_FORMAT_KEY,
      [context.getClass(), context.getHandler()],
    );
    const headerRules = this.reflector.getAllAndMerge<ParamFormatRules>(
      HEADER_FORMAT_KEY,
      [context.getClass(), context.getHandler()],
    );
    const optionalHeaderRules = this.reflector.getAllAndMerge<ParamFormatRules>(
      OPTIONAL_HEADER_FORMAT_KEY,
      [context.getClass(), context.getHandler()],
    );
    if (
      [rules, headerRules, optionalHeaderRules].every(
        (group) => Object.keys(group ?? {}).length === 0,
      )
    ) {
      return true;
    }

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const params = (request.params ?? {}) as Record<string, unknown>;
    checkValues(rules, (name) => params[name]);
    // Fastify stores header names in lowercase.
    const readHeader = (name: string) => request.headers?.[name.toLowerCase()];
    checkValues(headerRules, readHeader);
    checkValues(optionalHeaderRules, readHeader, { optional: true });

    return true;
  }
}

/**
 * 400 `bad_request` naming the first value that fails its rule. `optional`: a
 * value that was not sent passes.
 */
function checkValues(
  rules: ParamFormatRules | undefined,
  read: (name: string) => unknown,
  { optional = false }: { optional?: boolean } = {},
): void {
  for (const [name, pattern] of Object.entries(rules ?? {})) {
    const value = read(name);
    if (optional && value === undefined) {
      continue;
    }
    assertFormat(name, value, pattern);
  }
}

/**
 * 400 `bad_request` unless the whole value matches. Shared with
 * `ParamFormatPipe`, so both give the same answer.
 */
export function assertFormat(
  name: string,
  value: unknown,
  pattern: RegExp,
): asserts value is string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new BadRequestException(
      apiError(ErrorCode.BAD_REQUEST, `Invalid ${name}`),
    );
  }
}
