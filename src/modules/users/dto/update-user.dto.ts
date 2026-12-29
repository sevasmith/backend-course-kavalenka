import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, ValidateIf } from 'class-validator';

import { UserProfileChanges, UserStatus } from '../user.types';
import { IsDisplayName, IsUserEmail } from './user-fields';

/** The only statuses PATCH may set (theory 1.5 §1.3.1). */
export const PATCHABLE_STATUSES = [UserStatus.ACTIVE, UserStatus.BLOCKED];

/** The fields `PATCH /users/{userId}` accepts; anything else is a 400. */
export const UPDATE_USER_FIELDS = ['displayName', 'email', 'status'] as const;

/**
 * Body of `PATCH /users/{userId}`: 1 to 3 fields from `UPDATE_USER_FIELDS`.
 *
 * Validated by `UpdateUserBodyPipe`, not by the global pipe: the global one
 * strips unknown fields (`task.md`, DTO Whitelisting), but here an unknown
 * field, an empty body and a repeated key must be a 400 (theory 1.5).
 *
 * The pipe rejects every key outside the list, so `undefined` below always
 * means "not sent". Who may send `email` and `status` is checked by the
 * route (task 8), not here.
 */
export class UpdateUserDto implements UserProfileChanges {
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    minLength: 1,
    maxLength: 80,
    example: 'Ann Lee',
    description:
      'Trimmed (Unicode whitespace) and NFC-normalized, then 1-80 characters ' +
      'without control characters. `null` clears the name.',
  })
  @ValidateIf(
    (dto: UpdateUserDto) =>
      dto.displayName !== undefined && dto.displayName !== null,
  )
  @IsDisplayName()
  displayName?: string | null;

  @ApiPropertyOptional({
    format: 'email',
    maxLength: 254,
    example: 'user@example.com',
    description:
      'Trimmed and lowercased, as at registration. Needs `users@update_any`. ' +
      '`null` is not allowed.',
  })
  @ValidateIf((dto: UpdateUserDto) => dto.email !== undefined)
  @IsUserEmail()
  email?: string;

  @ApiPropertyOptional({
    enum: PATCHABLE_STATUSES,
    description: 'Needs `users@update_any`. `null` is not allowed.',
  })
  @ValidateIf((dto: UpdateUserDto) => dto.status !== undefined)
  @IsIn(PATCHABLE_STATUSES, {
    message: `status must be one of: ${PATCHABLE_STATUSES.join(', ')}`,
  })
  status?: UserStatus.ACTIVE | UserStatus.BLOCKED;
}
