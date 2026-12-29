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

import { ErrorCode } from '@/core/http/api-error';
import {
  DELETION_CHALLENGE_RESEND_AFTER_SECONDS,
  DELETION_CHALLENGE_TTL_SECONDS,
  DeletionChallengeAccepted,
  DeletionChallengeMethod,
} from '../deletion-challenge.types';
import type { DeletionJob } from '../deletion-job.entity';
import { DeletionJobStatus } from '../deletion-job.types';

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

/**
 * The 503 of `deletion-challenge` and `deletion-challenge/resend`, for the
 * OpenAPI document only. If the email failed after the commit, the
 * challenge is valid and the body adds its safe fields, so the client can
 * resend after `retryAfterSeconds`. Otherwise only the shared fields.
 */
export class DeletionChallengeUnavailableErrorDto {
  @ApiProperty({ example: 503 })
  statusCode: number;

  @ApiProperty({
    enum: [ErrorCode.SERVICE_UNAVAILABLE, ErrorCode.AUTHORIZATION_UNAVAILABLE],
    example: ErrorCode.SERVICE_UNAVAILABLE,
  })
  code: ErrorCode;

  @ApiProperty({ example: 'Confirmation email could not be sent' })
  message: string;

  @ApiPropertyOptional({
    enum: [true],
    description: 'Only when the email failed after the commit.',
  })
  confirmationRequired?: true;

  @ApiPropertyOptional({
    enum: Object.values(DeletionChallengeMethod),
    description: 'Only when the email failed after the commit.',
  })
  method?: DeletionChallengeMethod;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Only when the email failed after the commit: the challenge to ' +
      'resend.',
  })
  challengeId?: string;

  @ApiPropertyOptional({
    example: DELETION_CHALLENGE_RESEND_AFTER_SECONDS,
    description:
      'Only when the email failed after the commit: seconds until ' +
      '`deletion-challenge/resend` can pass.',
  })
  retryAfterSeconds?: number;
}

/**
 * Rejects `token` when `challengeId` or `code` is sent too: the body
 * carries exactly one form of the secret (1.6 §1.3.2).
 */
function IsNotSentWithOtpFields(): PropertyDecorator {
  return ValidateBy({
    name: 'isNotSentWithOtpFields',
    validator: {
      validate: (_value, args) => {
        const dto = args?.object as ConfirmDeletionDto;
        return dto.challengeId === undefined && dto.code === undefined;
      },
      defaultMessage: () =>
        'send either challengeId and code, or token, not both',
    },
  });
}

/**
 * Body of `POST /users/{userId}/deletion-confirm`, exactly one form:
 * - OTP: `{ challengeId, code }`;
 * - magic link: `{ token }`, where the token is `challengeId.secret` from
 *   the link fragment.
 *
 * The DTO checks the characters and length of the token only;
 * `DeletionChallengeService.parseMagicLinkToken` checks its exact shape.
 * Same rules as `ConfirmEmailChangeDto`.
 */
export class ConfirmDeletionDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'OTP form only, together with `code`.',
  })
  @ValidateIf((dto: ConfirmDeletionDto) => dto.token === undefined)
  @IsUUID(undefined, { message: 'challengeId must be a UUID' })
  challengeId?: string;

  @ApiPropertyOptional({
    pattern: '^\\d{6}$',
    example: '123456',
    description: 'OTP form only: the 6-digit code from the email.',
  })
  @ValidateIf((dto: ConfirmDeletionDto) => dto.token === undefined)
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
    (dto: ConfirmDeletionDto) =>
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

/**
 * The 202 of `deletion-confirm` (1.6 §1.3.2): the receipt and where to
 * check it. No profile, email, secret, JWT, tombstone or internal fields.
 */
export class DeletionAcceptedDto {
  @ApiProperty({
    pattern: '^[0-9a-f]{32}$',
    description:
      'The `Idempotency-Key` of the accepting request, or generated by the ' +
      'server if an admin sent none.',
  })
  jobId: string;

  @ApiProperty({ enum: Object.values(DeletionJobStatus) })
  status: DeletionJobStatus;

  @ApiProperty({
    example: '/users/0b6f2a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/deletion-status',
    description:
      'Path only. Send the `jobId` there in the `Deletion-Receipt` header, ' +
      'never in the path or query.',
  })
  statusUrl: string;
}

/** The 202 body for a job, on the first acceptance and on a repeat. */
export function toDeletionAccepted(
  userId: string,
  job: Pick<DeletionJob, 'id' | 'status'>,
): DeletionAcceptedDto {
  return {
    jobId: job.id,
    status: job.status,
    statusUrl: `/users/${userId}/deletion-status`,
  };
}

/**
 * The 200 of `GET /users/{userId}/deletion-status` (1.6 §1.3.4): the job's
 * state only. No user id, email, tombstone, attempts or error codes.
 */
export class DeletionStatusDto {
  @ApiProperty({ pattern: '^[0-9a-f]{32}$' })
  jobId: string;

  @ApiProperty({ enum: Object.values(DeletionJobStatus) })
  status: DeletionJobStatus;

  @ApiProperty({ format: 'date-time', example: '2026-01-01T12:00:00.000Z' })
  createdAt: string;

  @ApiProperty({ format: 'date-time', example: '2026-01-01T12:00:05.000Z' })
  updatedAt: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Set only when `status` is `succeeded`.',
  })
  finishedAt: string | null;
}

/** The 200 body: `finishedAt` only for `succeeded`, as the theory says. */
export function toDeletionStatus(
  job: Pick<
    DeletionJob,
    'id' | 'status' | 'createdAt' | 'updatedAt' | 'finishedAt'
  >,
): DeletionStatusDto {
  const finished =
    job.status === DeletionJobStatus.SUCCEEDED ? job.finishedAt : null;
  return {
    jobId: job.id,
    status: job.status,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    finishedAt: finished ? finished.toISOString() : null,
  };
}
