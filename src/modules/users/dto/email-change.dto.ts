import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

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
