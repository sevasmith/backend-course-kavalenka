import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateBy,
  ValidateIf,
} from 'class-validator';

import {
  EMAIL_CHANGE_CHALLENGE_TTL_SECONDS,
  EMAIL_CHANGE_RESEND_AFTER_SECONDS,
  EmailChangeAccepted,
  EmailChangeChallengeMethod,
} from '../email-change-challenge.types';
import { EMAIL_MAX_LENGTH, IsUserEmail } from './user-fields';

/**
 * Body of `POST /users/{userId}/email-change`. Only the address: the method
 * is the server's choice (`EMAIL_CHANGE_METHOD`), never the client's.
 */
export class StartEmailChangeDto {
  @ApiProperty({
    format: 'email',
    maxLength: EMAIL_MAX_LENGTH,
    example: 'new@example.com',
    description: 'Trimmed and lowercased, as at registration.',
  })
  @IsUserEmail()
  newEmail: string;
}

/**
 * Body of `POST /users/{userId}/email-change/resend`. Only the challenge id:
 * the method and the address come from the saved challenge.
 */
export class ResendEmailChangeDto {
  @ApiProperty({
    format: 'uuid',
    description: 'From the 202 of `POST /users/{userId}/email-change`.',
  })
  @IsUUID(undefined, { message: 'challengeId must be a UUID' })
  challengeId: string;
}

/**
 * Rejects `token` when `challengeId` or `code` is sent too: the two forms of
 * the confirm body must not be mixed.
 */
function IsNotSentWithOtpFields(): PropertyDecorator {
  return ValidateBy({
    name: 'isNotSentWithOtpFields',
    validator: {
      validate: (_value, args) => {
        const dto = args?.object as ConfirmEmailChangeDto;
        return dto.challengeId === undefined && dto.code === undefined;
      },
      defaultMessage: () =>
        'send either challengeId and code, or token, not both',
    },
  });
}

/**
 * Body of `POST /users/{userId}/email-change/confirm`, exactly one form:
 * - OTP: `{ challengeId, code }`;
 * - magic link: `{ token }`, where the token is `challengeId.secret` from
 *   the link fragment.
 *
 * The DTO checks the characters and length of the token only;
 * `EmailChangeChallengeService.parseMagicLinkToken` checks its exact shape.
 * Same rules as `ConfirmLoginDto`.
 */
export class ConfirmEmailChangeDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'OTP form only, together with `code`.',
  })
  @ValidateIf((dto: ConfirmEmailChangeDto) => dto.token === undefined)
  @IsUUID(undefined, { message: 'challengeId must be a UUID' })
  challengeId?: string;

  @ApiPropertyOptional({
    pattern: '^\\d{6}$',
    example: '123456',
    description: 'OTP form only: the 6-digit code from the email.',
  })
  @ValidateIf((dto: ConfirmEmailChangeDto) => dto.token === undefined)
  @IsString()
  @Matches(/^\d{6}$/, { message: 'code must be exactly 6 digits' })
  code?: string;

  @ApiPropertyOptional({
    maxLength: 128,
    description:
      'Magic link form only: `challengeId.secret` from the link fragment ' +
      '(after `#`). Never sent together with `challengeId` or `code`.',
  })
  @ValidateIf(
    (dto: ConfirmEmailChangeDto) =>
      dto.token !== undefined ||
      (dto.challengeId === undefined && dto.code === undefined),
  )
  @IsString()
  @IsNotEmpty()
  // The real token is 36 + 1 + 43 = 80 characters; the cap stops huge
  // strings early.
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9_.-]+$/, {
    message: 'token must be in the format challengeId.secret',
  })
  @IsNotSentWithOtpFields()
  token?: string;
}

/** The 202 of both routes. No email, code, token or hash. */
export class EmailChangeAcceptedDto implements EmailChangeAccepted {
  @ApiProperty({ enum: [true] })
  confirmationRequired: true;

  @ApiProperty({ enum: Object.values(EmailChangeChallengeMethod) })
  method: EmailChangeChallengeMethod;

  @ApiProperty({ format: 'uuid' })
  challengeId: string;

  @ApiProperty({ example: EMAIL_CHANGE_CHALLENGE_TTL_SECONDS })
  expiresInSeconds: number;

  @ApiProperty({ example: EMAIL_CHANGE_RESEND_AFTER_SECONDS })
  resendAfterSeconds: number;
}
