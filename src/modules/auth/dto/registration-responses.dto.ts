import { ApiProperty } from '@nestjs/swagger';

import { RegisterPendingResult } from '../auth.types';
import { RegistrationChallengeMethod } from '../registration-challenge.types';

/**
 * A class for the OpenAPI document only (Swagger can't read the
 * `auth.types` interfaces at runtime); `implements` keeps them in sync. The
 * 201 of register and the 200 of confirm are `UserProfileResponse`, the same
 * as `GET /users/{userId}`.
 */

/** 202 of `POST /auth/register` and `POST /auth/register/resend`. */
export class RegisterPendingResultDto implements RegisterPendingResult {
  @ApiProperty({ enum: [true], example: true })
  confirmationRequired: true;

  @ApiProperty({
    enum: Object.values(RegistrationChallengeMethod),
    example: RegistrationChallengeMethod.OTP,
    description:
      'Chosen by the server (`REGISTRATION_EMAIL_CONFIRMATION_METHOD`).',
  })
  method: RegistrationChallengeMethod;

  @ApiProperty({ format: 'uuid' })
  attemptId: string;

  @ApiProperty({ example: 600, description: 'The code or link lifetime.' })
  expiresInSeconds: number;

  @ApiProperty({ example: 60, description: 'When a resend is allowed.' })
  resendAfterSeconds: number;
}
