import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

import {
  DELETION_CHALLENGE_RESEND_AFTER_SECONDS,
  DELETION_CHALLENGE_TTL_SECONDS,
  DeletionChallengeAccepted,
  DeletionChallengeMethod,
} from '../deletion-challenge.types';

/**
 * Body of `POST /users/{userId}/deletion-challenge/resend`. Only the
 * challenge id: the method and the address come from the saved challenge
 * and the user's current email.
 */
export class ResendDeletionChallengeDto {
  @ApiProperty({
    format: 'uuid',
    description: 'From the 202 of `POST /users/{userId}/deletion-challenge`.',
  })
  @IsUUID(undefined, { message: 'challengeId must be a UUID' })
  challengeId: string;
}

/** The 202 of both routes. No email, code, token or hash. */
export class DeletionChallengeAcceptedDto implements DeletionChallengeAccepted {
  @ApiProperty({ enum: [true] })
  confirmationRequired: true;

  @ApiProperty({ enum: Object.values(DeletionChallengeMethod) })
  method: DeletionChallengeMethod;

  @ApiProperty({ format: 'uuid' })
  challengeId: string;

  @ApiProperty({ example: DELETION_CHALLENGE_TTL_SECONDS })
  expiresInSeconds: number;

  @ApiProperty({ example: DELETION_CHALLENGE_RESEND_AFTER_SECONDS })
  resendAfterSeconds: number;
}
