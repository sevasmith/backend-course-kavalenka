import { Injectable } from '@nestjs/common';

import type { ClaimedDeletionJob } from './deletion-job.types';

/**
 * The final anonymization transaction of a user deletion (1.6, "Anonymization
 * and the Unique Email"). The worker calls it after every eraser succeeded.
 *
 * PLACEHOLDER until plan task 14: it throws, so the worker treats the
 * finalization as a retryable failure and the job never reaches
 * `succeeded` yet.
 */
@Injectable()
export class DeletionFinalizationService {
  /**
   * Must be idempotent and must throw (not return) on any failure; the
   * worker then retries the job. On success it has already marked the job
   * `succeeded` in its own transaction.
   */
  // eslint-disable-next-line @typescript-eslint/require-await
  async finalize(job: ClaimedDeletionJob): Promise<void> {
    void job;
    throw new Error('Deletion finalization is not implemented yet');
  }
}
