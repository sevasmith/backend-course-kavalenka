import { Readable } from 'node:stream';

import type { Repository } from 'typeorm';

import { ErasureFailureCode } from '@/core/erasure/user-data-eraser.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import type { RbacPolicyChangeService } from '@/modules/rbac/rbac-policy-change.service';
import {
  DeletionFinalizationError,
  DeletionFinalizationService,
} from './deletion-finalization.service';
import {
  type ClaimedDeletionJob,
  DeletionJobStatus,
  DeletionWorkerErrorCode,
} from './deletion-job.types';
import { UserStatus } from './user.types';
import type { UsersService } from './users.service';

// Run the transactional method directly: the transaction itself (rollback,
// the CHECK on `users`, the freed email) is covered by e2e tests.
jest.mock('typeorm-transactional', () => ({
  Transactional: () => () => undefined,
  IsolationLevel: { REPEATABLE_READ: 'REPEATABLE READ' },
}));

describe('DeletionFinalizationService', () => {
  const claimed: ClaimedDeletionJob = {
    id: '0123456789abcdef0123456789abcdef',
    userId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
    attempts: 2,
  };
  const tombstone = 'deleted.00112233445566778899aabbccddeeff@example.invalid';

  let calls: string[];
  let findByIdForUpdate: jest.Mock;
  let lockPolicy: jest.Mock;
  let bumpVersionLocked: jest.Mock;
  let read: jest.Mock;
  let usersUpdate: jest.Mock;
  let jobFindOne: jest.Mock;
  let jobUpdate: jest.Mock;
  let rolesDelete: jest.Mock;
  let challengeDeletes: Record<string, jest.Mock>;
  let service: DeletionFinalizationService;

  /** A mock that records its name in `calls`, for the order of steps. */
  const step = (name: string, value?: unknown) =>
    jest.fn().mockImplementation(() => {
      calls.push(name);
      return Promise.resolve(value);
    });

  const givenUser = (status: UserStatus, photoKey: string | null = null) =>
    findByIdForUpdate.mockImplementation(() => {
      calls.push('lockUser');
      return Promise.resolve({ id: claimed.userId, status, photoKey });
    });

  const givenJob = (status: DeletionJobStatus, attempts = claimed.attempts) =>
    jobFindOne.mockImplementation(() => {
      calls.push('lockJob');
      return Promise.resolve({
        id: claimed.id,
        userId: claimed.userId,
        status,
        attempts,
        tombstoneEmail: tombstone,
      });
    });

  const noWrites = () => {
    expect(usersUpdate).not.toHaveBeenCalled();
    expect(jobUpdate).not.toHaveBeenCalled();
    expect(rolesDelete).not.toHaveBeenCalled();
    for (const remove of Object.values(challengeDeletes)) {
      expect(remove).not.toHaveBeenCalled();
    }
  };

  const expectRefusal = async (
    outcome: DeletionFinalizationError['outcome'],
    code: DeletionFinalizationError['code'],
  ) => {
    const error = await service.finalize(claimed).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeletionFinalizationError);
    expect(error).toMatchObject({ outcome, code });
  };

  beforeEach(() => {
    calls = [];
    findByIdForUpdate = jest.fn();
    lockPolicy = step('lockPolicy');
    bumpVersionLocked = step('bumpVersion', 8);
    read = jest.fn().mockResolvedValue({ status: 'not_found' });
    usersUpdate = step('updateUser');
    jobFindOne = jest.fn();
    jobUpdate = step('updateJob');
    rolesDelete = step('deleteRoles', { affected: 0 });
    challengeDeletes = {
      registration: step('deleteRegistration'),
      login: step('deleteLogin'),
      emailChange: step('deleteEmailChange'),
      deletion: step('deleteDeletion'),
    };
    givenUser(UserStatus.DELETING);
    givenJob(DeletionJobStatus.RUNNING);

    const repo = (methods: object) => methods as unknown as Repository<never>;
    service = new DeletionFinalizationService(
      { findByIdForUpdate } as unknown as UsersService,
      { lockPolicy, bumpVersionLocked } as unknown as RbacPolicyChangeService,
      { read } as unknown as StorageAdapter,
      repo({ update: usersUpdate }),
      repo({ findOne: jobFindOne, update: jobUpdate }),
      repo({ delete: rolesDelete }),
      repo({ delete: challengeDeletes.registration }),
      repo({ delete: challengeDeletes.login }),
      repo({ delete: challengeDeletes.emailChange }),
      repo({ delete: challengeDeletes.deletion }),
    );
  });

  it('locks, clears everything and completes the job, in this order', async () => {
    await service.finalize(claimed);

    expect(calls).toEqual([
      'lockPolicy',
      'lockUser',
      'lockJob',
      'deleteRegistration',
      'deleteLogin',
      'deleteEmailChange',
      'deleteDeletion',
      'deleteRoles',
      'updateUser',
      'updateJob',
    ]);
    for (const remove of Object.values(challengeDeletes)) {
      expect(remove).toHaveBeenCalledWith({ userId: claimed.userId });
    }
    expect(jobFindOne).toHaveBeenCalledWith({
      where: { id: claimed.id },
      lock: { mode: 'pessimistic_write' },
    });
  });

  it('writes the stored tombstone and clears all PII', async () => {
    await service.finalize(claimed);

    expect(usersUpdate).toHaveBeenCalledWith(claimed.userId, {
      email: tombstone,
      displayName: null,
      photoKey: null,
      passwordHash: null,
      status: UserStatus.DELETED,
    });
  });

  it('marks the job succeeded with finished_at and no lease', async () => {
    await service.finalize(claimed);

    const [where, set] = jobUpdate.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(where).toEqual({ id: claimed.id });
    expect(set).toMatchObject({
      status: DeletionJobStatus.SUCCEEDED,
      leaseUntil: null,
      nextAttemptAt: null,
    });
    expect((set.finishedAt as () => string)()).toBe('now()');
  });

  it('bumps the RBAC version only when roles were left', async () => {
    await service.finalize(claimed);
    expect(bumpVersionLocked).not.toHaveBeenCalled();

    rolesDelete.mockResolvedValue({ affected: 1 });
    await service.finalize(claimed);
    expect(bumpVersionLocked).toHaveBeenCalledTimes(1);
  });

  it('is an idempotent success for a succeeded job and a deleted user', async () => {
    givenUser(UserStatus.DELETED);
    givenJob(DeletionJobStatus.SUCCEEDED);

    await expect(service.finalize(claimed)).resolves.toBeUndefined();
    noWrites();
  });

  it('refuses as retryable when the lease was taken over', async () => {
    givenJob(DeletionJobStatus.RUNNING, claimed.attempts + 1);

    await expectRefusal(
      'retryable_failure',
      DeletionWorkerErrorCode.FINALIZATION_FAILED,
    );
    noWrites();
  });

  it.each([UserStatus.ACTIVE, UserStatus.BLOCKED, UserStatus.DELETED])(
    'is a permanent consistency violation for a %s user with a running job',
    async (status) => {
      givenUser(status);

      await expectRefusal(
        'permanent_failure',
        DeletionWorkerErrorCode.CONSISTENCY_VIOLATION,
      );
      noWrites();
    },
  );

  it('is a permanent consistency violation when the user is missing', async () => {
    findByIdForUpdate.mockResolvedValue(null);

    await expectRefusal(
      'permanent_failure',
      DeletionWorkerErrorCode.CONSISTENCY_VIOLATION,
    );
  });

  describe('photo recheck', () => {
    const photoKey = 'avatars/0123456789abcdef0123456789abcdef.webp';

    beforeEach(() => givenUser(UserStatus.DELETING, photoKey));

    it('passes when storage no longer has the object', async () => {
      await service.finalize(claimed);

      expect(read).toHaveBeenCalledWith(photoKey);
      expect(usersUpdate).toHaveBeenCalled();
    });

    it('refuses as retryable when the object is still there', async () => {
      const stream = Readable.from(['x']);
      read.mockResolvedValue({ status: 'found', stream });

      await expectRefusal(
        'retryable_failure',
        DeletionWorkerErrorCode.PHOTO_STILL_PRESENT,
      );
      expect(stream.destroyed).toBe(true);
      noWrites();
    });

    it.each([
      [
        'answers unavailable',
        () => read.mockResolvedValue({ status: 'unavailable' }),
      ],
      ['throws', () => read.mockRejectedValue(new Error(`key ${photoKey}`))],
    ])('refuses as retryable when storage %s', async (_, setUp) => {
      setUp();

      await expectRefusal(
        'retryable_failure',
        ErasureFailureCode.STORAGE_UNAVAILABLE,
      );
      noWrites();
    });

    it('skips storage when the user has no photo', async () => {
      givenUser(UserStatus.DELETING, null);

      await service.finalize(claimed);

      expect(read).not.toHaveBeenCalled();
    });
  });
});
