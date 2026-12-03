import {
  ArgumentMetadata,
  BadRequestException,
  Injectable,
  PipeTransform,
} from '@nestjs/common';

import {
  isPlainObject,
  StrictJsonBody,
  StrictValidationPipe,
} from '@/core/http/strict-json-body';
import { UPDATE_USER_FIELDS, UpdateUserDto } from './dto/update-user.dto';

/**
 * Checks the shape of a PATCH body (theory 1.5 §1.3.1), all of it before the
 * database:
 * - a JSON object, not an array, string or nothing;
 * - at least one field (an empty body is a 400);
 * - only `displayName`, `email`, `status` (anything else is a 400);
 * - each value by its rule (`UpdateUserDto`), after normalization.
 *
 * "At most 3 unique fields" follows: there are only 3 allowed names, and a
 * repeated key is rejected by `StrictJsonBody` before this pipe.
 */
@Injectable()
export class UpdateUserBodyPipe implements PipeTransform<
  unknown,
  Promise<UpdateUserDto>
> {
  private readonly strictValidation = new StrictValidationPipe(UpdateUserDto);

  async transform(
    body: unknown,
    metadata: ArgumentMetadata,
  ): Promise<UpdateUserDto> {
    if (isPlainObject(body) && Object.keys(body).length === 0) {
      throw new BadRequestException([
        `body must contain at least one of: ${UPDATE_USER_FIELDS.join(', ')}`,
      ]);
    }
    return this.strictValidation.transform(body, metadata);
  }
}

/** The validated body of `PATCH /users/{userId}`. */
export const UpdateUserBody = (): ParameterDecorator =>
  StrictJsonBody(UpdateUserBodyPipe);
