import { HttpException } from '@nestjs/common';

import type { Repository } from 'typeorm';

import type { DeletionJob } from './deletion-job.entity';
import { DeletionStatusService } from './deletion-status.service';

describe('DeletionStatusService', () => {
  const userId = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
  const otherUserId = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';
  const receipt = '0123456789abcdef0123456789abcdef';
  const job = { id: receipt, userId, status: 'queued' };

  let findOne: jest.Mock;
  let service: DeletionStatusService;

  const statusOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof HttpException) {
        return error.getStatus();
      }
      throw error;
    }
    throw new Error('Expected an HttpException');
  };

  beforeEach(() => {
    findOne = jest.fn().mockResolvedValue(job);
    service = new DeletionStatusService({
      findOne,
    } as unknown as Repository<DeletionJob>);
  });

  describe('findBySelfReceipt', () => {
    it('returns the job of this user', async () => {
      await expect(service.findBySelfReceipt(userId, receipt)).resolves.toBe(
        job,
      );
      expect(findOne).toHaveBeenCalledWith({ where: { id: receipt } });
    });

    it.each([
      ['empty', ''],
      ['uppercase', receipt.toUpperCase()],
      ['too short', receipt.slice(1)],
      ['repeated', `${receipt}, ${receipt}`],
    ])('a %s receipt is a 404 without a query', async (_name, value) => {
      expect(await statusOf(service.findBySelfReceipt(userId, value))).toBe(
        404,
      );
      expect(findOne).not.toHaveBeenCalled();
    });

    it('an unknown receipt is a 404', async () => {
      findOne.mockResolvedValue(null);

      expect(await statusOf(service.findBySelfReceipt(userId, receipt))).toBe(
        404,
      );
    });

    it("another user's receipt is the same 404", async () => {
      findOne.mockResolvedValue({ ...job, userId: otherUserId });

      expect(await statusOf(service.findBySelfReceipt(userId, receipt))).toBe(
        404,
      );
    });
  });

  describe('findForAdmin', () => {
    it("returns the target's job", async () => {
      await expect(service.findForAdmin(userId)).resolves.toBe(job);
      expect(findOne).toHaveBeenCalledWith({ where: { userId } });
    });

    it('a missing user or job is a 404', async () => {
      findOne.mockResolvedValue(null);

      expect(await statusOf(service.findForAdmin(userId))).toBe(404);
    });
  });

  it('a database error is a 503', async () => {
    findOne.mockRejectedValue(new Error('connection lost'));

    expect(await statusOf(service.findForAdmin(userId))).toBe(503);
    expect(await statusOf(service.findBySelfReceipt(userId, receipt))).toBe(
      503,
    );
  });
});
