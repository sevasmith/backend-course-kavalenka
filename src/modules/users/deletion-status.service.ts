import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { DeletionJob } from './deletion-job.entity';
import { DELETION_CONSISTENCY_MESSAGE } from './deletion-job.types';
import { IDEMPOTENCY_KEY_PATTERN } from './idempotency-key';

/**
 * The header of the Self branch of `GET /users/{userId}/deletion-status`
 * (1.6 §1.3.4): the `jobId` the client got (or chose) at acceptance.
 */
export const DELETION_RECEIPT_HEADER = 'Deletion-Receipt';

/**
 * Reads the state of a deletion job for the status endpoint (1.6 §1.3.4).
 * Only reads: it never starts, retries or changes a job.
 *
 * Every "no" is the same 404: an unknown or malformed receipt, a receipt of
 * another user's job, a missing user, a user without a job. So a caller
 * can't tell which one it was. A database error is a 503.
 */
@Injectable()
export class DeletionStatusService {
  constructor(
    @InjectRepository(DeletionJob)
    private readonly jobsRepository: Repository<DeletionJob>,
  ) {}

  /**
   * Self branch: the job whose id is the receipt, if it belongs to
   * `userId`. A receipt in the wrong format is a 404 without a query.
   */
  async findBySelfReceipt(
    userId: string,
    receipt: string | string[] | undefined,
  ): Promise<DeletionJob> {
    if (typeof receipt !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(receipt)) {
      throw jobNotFound();
    }
    const job = await this.find({ id: receipt });
    if (!job || job.userId !== userId) {
      throw jobNotFound();
    }
    return job;
  }

  /**
   * Admin branch, after both rights: the target's job. `user_id` is unique
   * and an FK, so a missing user also means no job: one query, one 404.
   */
  async findForAdmin(userId: string): Promise<DeletionJob> {
    const job = await this.find({ userId });
    if (!job) {
      throw jobNotFound();
    }
    return job;
  }

  private async find(
    where: Pick<DeletionJob, 'id'> | Pick<DeletionJob, 'userId'>,
  ): Promise<DeletionJob | null> {
    try {
      return await this.jobsRepository.findOne({ where });
    } catch {
      throw new ServiceUnavailableException(
        apiError(ErrorCode.SERVICE_UNAVAILABLE, DELETION_CONSISTENCY_MESSAGE),
      );
    }
  }
}

function jobNotFound(): NotFoundException {
  return new NotFoundException(
    apiError(ErrorCode.NOT_FOUND, 'Deletion job not found'),
  );
}
