import {
  Injectable,
  type ArgumentMetadata,
  type PipeTransform,
} from '@nestjs/common';

import { assertFormat } from './param-format.guard';

/**
 * Checks the format of one path parameter after the guards: a bad value is
 * 400 `bad_request` only for a caller who already passed 401 and 403.
 *
 * The same check and the same answer as `@ParamFormat`, at another moment.
 * `@ParamFormat` is for the routes whose theory puts the format before
 * authentication (1.4–1.6); this pipe is for all others, where the order is
 * 401, 403, 400.
 *
 * The value is not transformed: the handler gets exactly what was checked.
 *
 * Example: `@Param('itemId', new ParamFormatPipe(TRANSFORMATION_ID_PATTERN))`.
 */
@Injectable()
export class ParamFormatPipe implements PipeTransform<unknown, string> {
  /** `pattern`: anchored (`^…$`) and without `g`, as in `ParamFormatRules`. */
  constructor(private readonly pattern: RegExp) {}

  transform(value: unknown, { data }: ArgumentMetadata): string {
    assertFormat(data ?? 'parameter', value, this.pattern);
    return value;
  }
}
