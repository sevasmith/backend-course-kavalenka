import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

import { parseUtcDateTime } from '@/core/time/utc-date-time';
import {
  TransformationStatus,
  TransformationType,
} from '../transformation.types';
import {
  TransformationDirection,
  TransformerRegistry,
} from '../transformer.registry';
import {
  HISTORY_MAX_LIMIT,
  normalizeTransformationHistoryQuery,
  TransformationHistoryQuery,
  TransformationHistoryQueryInput,
} from './transformation-history-query';

/**
 * The only query parameters the history endpoints accept (theory 2.3
 * §1.3.1), in their canonical order (the audit log lists the names used in
 * this order). `userId` is not one of them: Self takes the owner from `sub`.
 */
export const HISTORY_PARAM_NAMES = [
  'cursor',
  'limit',
  'type',
  'sourceFormat',
  'targetFormat',
  'status',
  'createdAtFrom',
  'createdAtTo',
] as const;

const ALLOWED_PARAMS: ReadonlySet<string> = new Set(HISTORY_PARAM_NAMES);

const TYPE_VALUES: readonly TransformationType[] =
  Object.values(TransformationType);
const STATUS_VALUES: readonly TransformationStatus[] =
  Object.values(TransformationStatus);

/**
 * A positive decimal integer with no sign, leading zero, spaces or fraction:
 * `5` passes, `+5`, `05`, `5.0`, ` 5` and `1e2` don't. The range is checked
 * after, so this only has to stop at 3 digits.
 */
const LIMIT_PATTERN = /^[1-9]\d{0,2}$/;

/**
 * The validated history request. `cursor` is only checked to be a single,
 * non-empty string: whether it is genuine and matches `query` is the
 * codec's job (task 3).
 */
export interface TransformationHistoryParams {
  cursor: string | null;
  query: TransformationHistoryQuery;
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: string,
): value is T {
  return (values as readonly string[]).includes(value);
}

/**
 * Checks the raw query of the history endpoints and returns it in the
 * canonical form (theory 2.3 §1.3.1). Every problem is collected, so the
 * client sees all of them in one 400.
 *
 * - only the 8 documented names; an unknown one (e.g. `userId`) is a 400;
 * - each at most once: Fastify turns `?a=1&a=2` into an array, so an array
 *   is a repeat and a 400 (otherwise which value wins is a guess);
 * - `limit` 1–100, `type` and `status` from their enums;
 * - `sourceFormat` / `targetFormat`: a format the registry publishes, of
 *   the given `type` when there is one (`directions` = `registry.list()`);
 * - `createdAtFrom` / `createdAtTo`: UTC date-times, `from` before `to`.
 *
 * Messages name the parameter but never echo its value: error bodies end
 * up in logs.
 */
export function parseTransformationHistoryParams(
  raw: unknown,
  directions: readonly TransformationDirection[],
): TransformationHistoryParams {
  const params: Record<string, unknown> =
    typeof raw === 'object' && raw !== null
      ? (raw as Record<string, unknown>)
      : {};
  const errors: string[] = [];
  const values = new Map<string, string>();

  for (const name of Object.keys(params)) {
    const value = params[name];
    if (!ALLOWED_PARAMS.has(name)) {
      errors.push('query contains an unknown parameter');
    } else if (Array.isArray(value)) {
      errors.push(`${name} must not be repeated`);
    } else if (typeof value !== 'string') {
      errors.push(`${name} must be a string`);
    } else {
      values.set(name, value);
    }
  }

  const input: TransformationHistoryQueryInput = {};

  const cursor = values.get('cursor');
  if (cursor === '') {
    errors.push('cursor must not be empty');
  }

  const limit = values.get('limit');
  if (limit !== undefined) {
    const parsed = LIMIT_PATTERN.test(limit) ? Number(limit) : NaN;
    if (parsed >= 1 && parsed <= HISTORY_MAX_LIMIT) {
      input.limit = parsed;
    } else {
      errors.push(`limit must be an integer from 1 to ${HISTORY_MAX_LIMIT}`);
    }
  }

  const type = values.get('type');
  if (type !== undefined) {
    if (isOneOf(TYPE_VALUES, type)) {
      input.type = type;
    } else {
      errors.push(`type must be one of: ${TYPE_VALUES.join(', ')}`);
    }
  }

  // The formats of the given type, or of every type when there is none. An
  // invalid `type` already has its own error, so the formats aren't checked
  // against a type that doesn't exist.
  if (type === undefined || input.type !== undefined) {
    const published = directions.filter(
      (direction) => input.type === undefined || direction.type === input.type,
    );
    const sources = new Set(published.map(({ source }) => source));
    const targets = new Set(published.map(({ target }) => target));

    const sourceFormat = values.get('sourceFormat');
    if (sourceFormat !== undefined) {
      if (sources.has(sourceFormat)) {
        input.sourceFormat = sourceFormat;
      } else {
        errors.push('sourceFormat must be a supported source format');
      }
    }

    const targetFormat = values.get('targetFormat');
    if (targetFormat !== undefined) {
      if (targets.has(targetFormat)) {
        input.targetFormat = targetFormat;
      } else {
        errors.push('targetFormat must be a supported target format');
      }
    }
  }

  const status = values.get('status');
  if (status !== undefined) {
    if (isOneOf(STATUS_VALUES, status)) {
      input.status = status;
    } else {
      errors.push(`status must be one of: ${STATUS_VALUES.join(', ')}`);
    }
  }

  for (const name of ['createdAtFrom', 'createdAtTo'] as const) {
    const value = values.get(name);
    if (value === undefined) {
      continue;
    }
    const parsed = parseUtcDateTime(value);
    if (parsed === null) {
      errors.push(`${name} must be a UTC date-time, e.g. 2026-01-31T00:00:00Z`);
    } else {
      input[name] = parsed;
    }
  }

  // Both are in the same fixed-width form, so comparing the strings
  // compares the moments, down to the microsecond.
  if (
    input.createdAtFrom !== undefined &&
    input.createdAtTo !== undefined &&
    input.createdAtFrom >= input.createdAtTo
  ) {
    errors.push('createdAtFrom must be earlier than createdAtTo');
  }

  if (errors.length > 0) {
    // Several unknown names give one message, not one per name.
    throw new BadRequestException([...new Set(errors)]);
  }

  return {
    cursor: cursor ?? null,
    query: normalizeTransformationHistoryQuery(input),
  };
}

/**
 * `@Query(TransformationHistoryParamsPipe)`. A pipe runs after every guard,
 * so the 401 and the RBAC 403 come before any of these 400s. The formats
 * are read from the registry on each request, so they always match what
 * the text (2.1) and image (2.2) modules registered.
 */
@Injectable()
export class TransformationHistoryParamsPipe implements PipeTransform<
  unknown,
  TransformationHistoryParams
> {
  constructor(private readonly registry: TransformerRegistry) {}

  transform(raw: unknown): TransformationHistoryParams {
    return parseTransformationHistoryParams(raw, this.registry.list());
  }
}
