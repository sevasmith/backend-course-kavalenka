import { randomUUID } from 'node:crypto';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SchedulerRegistry } from '@nestjs/schedule';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { ConfigService } from '../src/core/config/config.service';
import { RegistrationChallengeService } from '../src/modules/auth/registration-challenge.service';
import { TokenService } from '../src/modules/auth/token.service';
import { RbacDefaultRoleService } from '../src/modules/rbac/rbac-default-role.service';
import { DeletionWorker } from '../src/modules/users/deletion.worker';
import { createTestApp, FakeMailService } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * Registration transactions in parallel with the other transactions that lock
 * the same user. The lock order is policy state → user → challenge everywhere,
 * so PostgreSQL must never answer `deadlock detected`.
 *
 * Nothing here hopes for a lucky race: a test pauses one transaction at a known
 * point (a spied method, or a lock held by the test's own connection), waits
 * until PostgreSQL reports the other one as waiting for a lock, and only then
 * lets the first one go on.
 */
const DB_NAME = 'app_e2e_registration_concurrency';
const DOMAIN = 'registration-concurrency.e2e.test';
/** Far below the Jest timeout, so a stuck request fails with a clear error. */
const STUCK_AFTER_MS = 8_000;

interface PendingUser {
  userId: string;
  email: string;
  attemptId: string;
  code: string;
}

describe('Registration in parallel with other transactions (e2e)', () => {
  let app: NestFastifyApplication;
  let mail: FakeMailService;
  let db: DataSource;
  let adminId: string;
  let userRoleId: string;
  /** Every query of the app that PostgreSQL refused, as `SQLSTATE message`. */
  let queryErrors: string[];

  beforeAll(async () => {
    db = await createTestDatabase(DB_NAME);
    const admins: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ('admin@${DOMAIN}', 'not-a-real-hash', 'active') RETURNING id`,
    );
    adminId = admins[0].id;

    ({ app, mail } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'true',
      REGISTRATION_EMAIL_CONFIRMATION_METHOD: 'otp',
      THROTTLE_GLOBAL_LIMIT: '1000',
      THROTTLE_REGISTRATION_LIMIT: '1000',
      THROTTLE_USERS_WRITE_LIMIT: '1000',
    }));

    // Only the transactions a test starts may take locks.
    const scheduler = app.get(SchedulerRegistry);
    for (const name of scheduler.getIntervals()) {
      scheduler.deleteInterval(name);
    }

    const roles: { id: string }[] = await db.query(
      `SELECT id FROM roles WHERE name = 'user'`,
    );
    userRoleId = roles[0].id;
  });

  beforeEach(() => {
    queryErrors = [];
    jest
      .spyOn(app.get(DataSource).logger, 'logQueryError')
      .mockImplementation((error) => {
        const { code, message } = error as Error & { code?: string };
        queryErrors.push(`${code} ${message}`);
      });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
  });

  // --- requests -------------------------------------------------------------

  const http = () => request(app.getHttpServer());
  const cookieOf = (userId: string) =>
    `access_token=${app.get(TokenService).signAccess(userId)}`;

  /** Supertest sends a request only when it is awaited; this sends it now. */
  const send = (req: request.Test): Promise<request.Response> =>
    req.then((res) => res);

  const confirm = (attemptId: string, code: string) =>
    send(http().post('/auth/register/confirm').send({ attemptId, code }));
  const resend = (email: string) =>
    send(http().post('/auth/register/resend').send({ email }));

  const changeRoles = (userId: string) =>
    send(
      http()
        .put(`/admin/rbac/users/${userId}/roles`)
        .set('Cookie', cookieOf(adminId))
        .send({ roleIds: [userRoleId] }),
    );
  const block = (userId: string) =>
    send(
      http()
        .patch(`/users/${userId}`)
        .set('Cookie', cookieOf(adminId))
        .send({ status: 'blocked' }),
    );
  const deleteUser = (userId: string) =>
    send(http().delete(`/users/${userId}`).set('Cookie', cookieOf(adminId)));

  /** Any 6-digit code other than the real one. */
  const wrongCode = (code: string) =>
    String((Number(code) + 1) % 1_000_000).padStart(6, '0');

  // --- state ----------------------------------------------------------------

  const registerPending = async (): Promise<PendingUser> => {
    const email = `user-${randomUUID()}@${DOMAIN}`;
    const res = await http()
      .post('/auth/register')
      .send({ email, password: 'secret12' })
      .expect(202);
    const rows: { id: string }[] = await db.query(
      `SELECT id FROM users WHERE email = $1`,
      [email],
    );
    return {
      userId: rows[0].id,
      email,
      attemptId: (res.body as { attemptId: string }).attemptId,
      code: mail.lastSecret(email),
    };
  };

  /** Pretends the last email went out more than 60 seconds ago. */
  const allowResend = (attemptId: string) =>
    db.query(
      `UPDATE registration_challenges
       SET last_sent_at = now() - interval '61 seconds' WHERE id = $1`,
      [attemptId],
    );

  const statusOf = async (userId: string): Promise<string> => {
    const rows: { status: string }[] = await db.query(
      `SELECT status FROM users WHERE id = $1`,
      [userId],
    );
    return rows[0].status;
  };

  const roleCountOf = async (userId: string): Promise<number> => {
    const rows: unknown[] = await db.query(
      `SELECT 1 FROM user_roles WHERE user_id = $1`,
      [userId],
    );
    return rows.length;
  };

  const attemptsOf = (
    userId: string,
  ): Promise<{ id: string; attempts: number; reason: string | null }[]> =>
    db.query(
      `SELECT id, attempts, consumed_reason AS reason
       FROM registration_challenges WHERE user_id = $1
       ORDER BY last_sent_at`,
      [userId],
    );

  // --- interleaving ---------------------------------------------------------

  /** Fails with a clear message instead of hanging until the Jest timeout. */
  const within = async <T>(what: string, promise: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const stuck = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Stuck: ${what}`)),
        STUCK_AFTER_MS,
      );
    });
    try {
      return await Promise.race([promise, stuck]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** Waits until `count` connections of the app are waiting for a lock. */
  const waitForBlocked = async (count: number): Promise<void> => {
    const deadline = Date.now() + STUCK_AFTER_MS;
    while (Date.now() < deadline) {
      const rows: unknown[] = await db.query(
        `SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (rows.length >= count) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Fewer than ${count} transactions wait for a lock`);
  };

  /** A point where a spied method stops until the test lets it go on. */
  const createGate = () => {
    let arrive!: () => void;
    let open!: () => void;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    const opened = new Promise<void>((resolve) => (open = resolve));
    return {
      arrived,
      open,
      pass: async () => {
        arrive();
        await opened;
      },
    };
  };

  /**
   * Stops the next confirmation (or registration without one) after it wrote
   * the active user, so it has that row locked, and before it assigns the
   * `user` role.
   */
  const pauseBeforeRoleAssignment = () => {
    const gate = createGate();
    const roles = app.get(RbacDefaultRoleService);
    const assign = roles.assignToActivatedUser.bind(roles);
    jest
      .spyOn(roles, 'assignToActivatedUser')
      .mockImplementationOnce(async (userId) => {
        await gate.pass();
        return assign(userId);
      });
    return gate;
  };

  /** Runs `during` while the test's own connection holds the locked row. */
  const whileLocked = async (
    lockSql: string,
    parameters: unknown[],
    during: () => Promise<void>,
  ): Promise<void> => {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(lockSql, parameters);
      await during();
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  };
  const LOCK_POLICY = `SELECT 1 FROM rbac_policy_state WHERE id = 1 FOR UPDATE`;
  const LOCK_USER = `SELECT 1 FROM users WHERE id = $1 FOR UPDATE`;

  // --- tests ----------------------------------------------------------------

  describe('a confirmation that already holds the user row', () => {
    /** Starts `rival` in the middle of a confirmation of the same user. */
    const confirmAgainst = async (
      user: PendingUser,
      rival: (userId: string) => Promise<request.Response>,
    ) => {
      const gate = pauseBeforeRoleAssignment();
      const confirming = confirm(user.attemptId, user.code);
      await within('the confirmation reaches the pause', gate.arrived);

      const rivalling = rival(user.userId);
      try {
        await waitForBlocked(1);
      } finally {
        gate.open();
      }
      const [confirmed, other] = await within(
        'both requests answer',
        Promise.all([confirming, rivalling]),
      );
      return { confirmed: confirmed.status, rival: other.status };
    };

    it('and an admin role change: both succeed', async () => {
      const user = await registerPending();

      const statuses = await confirmAgainst(user, changeRoles);

      expect(queryErrors).toEqual([]);
      expect(statuses).toEqual({ confirmed: 200, rival: 200 });
      expect(await statusOf(user.userId)).toBe('active');
      expect(await roleCountOf(user.userId)).toBe(1);
    });

    it('and a block: the user is activated, then blocked', async () => {
      const user = await registerPending();

      const statuses = await confirmAgainst(user, block);

      expect(queryErrors).toEqual([]);
      expect(statuses).toEqual({ confirmed: 200, rival: 200 });
      expect(await statusOf(user.userId)).toBe('blocked');
    });

    it('and an admin deletion: the user is activated, then deleting without roles', async () => {
      const user = await registerPending();

      const statuses = await confirmAgainst(user, deleteUser);

      expect(queryErrors).toEqual([]);
      expect(statuses).toEqual({ confirmed: 200, rival: 202 });
      expect(await statusOf(user.userId)).toBe('deleting');
      expect(await roleCountOf(user.userId)).toBe(0);
    });
  });

  describe('a confirmation that comes second', () => {
    /**
     * The test holds the user row, so `rival` stops after taking the policy
     * lock and the confirmation queues behind it.
     */
    const confirmAfter = async (
      user: PendingUser,
      rival: (userId: string) => Promise<request.Response>,
    ) => {
      let requests: Promise<request.Response[]> | undefined;
      await whileLocked(LOCK_USER, [user.userId], async () => {
        const rivalling = rival(user.userId);
        await waitForBlocked(1);
        requests = Promise.all([confirm(user.attemptId, user.code), rivalling]);
        await waitForBlocked(2);
      });
      const [confirmed, other] = await within(
        'both requests answer',
        requests!,
      );
      return { confirmed: confirmed.status, rival: other.status };
    };

    it('after an admin role change: both succeed', async () => {
      const user = await registerPending();

      const statuses = await confirmAfter(user, changeRoles);

      expect(queryErrors).toEqual([]);
      expect(statuses).toEqual({ confirmed: 200, rival: 200 });
      expect(await roleCountOf(user.userId)).toBe(1);
    });

    it('after a block: a pending user cannot be blocked (409), so it is activated', async () => {
      const user = await registerPending();

      const statuses = await confirmAfter(user, block);

      expect(queryErrors).toEqual([]);
      expect(statuses).toEqual({ confirmed: 200, rival: 409 });
      expect(await statusOf(user.userId)).toBe('active');
    });

    it('after an admin deletion: 400, and the attempt is closed as user_inactive', async () => {
      const user = await registerPending();

      const statuses = await confirmAfter(user, deleteUser);

      expect(queryErrors).toEqual([]);
      expect(statuses).toEqual({ confirmed: 400, rival: 202 });
      expect(await statusOf(user.userId)).toBe('deleting');
      expect((await attemptsOf(user.userId))[0].reason).toBe('user_inactive');
    });
  });

  describe('a registration without confirmation and a block that sets the same email', () => {
    /** The app runs with confirmation on; the flag is read per request. */
    const turnConfirmationOff = () => {
      const config = app.get(ConfigService);
      const get = config.get.bind(config) as (key: string) => unknown;
      jest
        .spyOn(config, 'get')
        .mockImplementation(((key: string) =>
          key === 'REGISTRATION_EMAIL_CONFIRMATION_ENABLED'
            ? false
            : get(key)) as typeof config.get);
    };

    const newEmail = () => `user-${randomUUID()}@${DOMAIN}`;
    const register = (email: string) =>
      send(http().post('/auth/register').send({ email, password: 'secret12' }));
    const blockWithEmail = (userId: string, email: string) =>
      send(
        http()
          .patch(`/users/${userId}`)
          .set('Cookie', cookieOf(adminId))
          .send({ status: 'blocked', email }),
      );
    const insertActive = async (): Promise<string> => {
      const rows: { id: string }[] = await db.query(
        `INSERT INTO users (email, password_hash, status)
         VALUES ($1, 'not-a-real-hash', 'active') RETURNING id`,
        [newEmail()],
      );
      return rows[0].id;
    };

    it('the registration comes first: it gets the email, the block gets 409', async () => {
      turnConfirmationOff();
      const targetId = await insertActive();
      const email = newEmail();

      const gate = pauseBeforeRoleAssignment();
      const registering = register(email);
      await within('the registration reaches the pause', gate.arrived);
      const blocking = blockWithEmail(targetId, email);
      try {
        await waitForBlocked(1);
      } finally {
        gate.open();
      }
      const [registered, blocked] = await within(
        'both requests answer',
        Promise.all([registering, blocking]),
      );

      expect(queryErrors.filter((line) => line.startsWith('40P01'))).toEqual(
        [],
      );
      expect(registered.status).toBe(201);
      expect(blocked.status).toBe(409);
      expect(await roleCountOf((registered.body as { id: string }).id)).toBe(1);
      expect(await statusOf(targetId)).toBe('active');
    });

    it('the block comes first: it gets the email, the registration gets 409', async () => {
      turnConfirmationOff();
      const targetId = await insertActive();
      const email = newEmail();

      let requests: Promise<request.Response[]> | undefined;
      // The block has the policy lock and waits for the user row.
      await whileLocked(LOCK_USER, [targetId], async () => {
        const blocking = blockWithEmail(targetId, email);
        await waitForBlocked(1);
        requests = Promise.all([register(email), blocking]);
        await waitForBlocked(2);
      });
      const [registered, blocked] = await within(
        'both requests answer',
        requests!,
      );

      expect(queryErrors.filter((line) => line.startsWith('40P01'))).toEqual(
        [],
      );
      expect(registered.status).toBe(409);
      expect(blocked.status).toBe(200);
      expect(await statusOf(targetId)).toBe('blocked');
    });
  });

  it('a confirmation that holds the attempt and the final step of a deletion, which removes it', async () => {
    // The worker takes the oldest job: other tests must not leave one.
    await db.query(`DELETE FROM deletion_jobs`);
    const user = await registerPending();
    expect((await deleteUser(user.userId)).status).toBe(202);
    // Due now, whatever the difference between the app and database clocks.
    await db.query(
      `UPDATE deletion_jobs SET next_attempt_at = now() - interval '1 second'`,
    );

    // Stops the confirmation as soon as it has the attempt row locked.
    const gate = createGate();
    const challenges = app.get(RegistrationChallengeService);
    const lockAttempt = challenges.findAttemptForUpdate.bind(challenges);
    jest
      .spyOn(challenges, 'findAttemptForUpdate')
      .mockImplementationOnce(async (attemptId, method) => {
        const attempt = await lockAttempt(attemptId, method);
        await gate.pass();
        return attempt;
      });
    const confirming = confirm(user.attemptId, user.code);
    await within('the confirmation reaches the pause', gate.arrived);

    const deleting = app.get(DeletionWorker).runOnce();
    try {
      await waitForBlocked(1);
    } finally {
      gate.open();
    }
    const [confirmed, outcome] = await within(
      'both finish',
      Promise.all([confirming, deleting]),
    );

    expect(queryErrors).toEqual([]);
    expect(confirmed.status).toBe(400);
    expect(outcome).toBe('succeeded');
    expect(await statusOf(user.userId)).toBe('deleted');
  });

  describe('a confirmation that checked the code before it got the locks', () => {
    /**
     * The test holds the policy lock: the confirmation has seen the correct
     * code on an open attempt, but can't act on it until `meanwhile` is done.
     */
    const confirmDelayed = async (
      user: PendingUser,
      meanwhile: () => Promise<void>,
    ): Promise<number> => {
      let confirming: Promise<request.Response> | undefined;
      await whileLocked(LOCK_POLICY, [], async () => {
        confirming = confirm(user.attemptId, user.code);
        await waitForBlocked(1);
        await within('the requests that need no policy lock', meanwhile());
      });
      return (await within('the confirmation answers', confirming!)).status;
    };

    it('gets 429 when wrong codes used up the attempt; they do not need the policy lock', async () => {
      const user = await registerPending();

      const status = await confirmDelayed(user, async () => {
        for (let i = 0; i < 5; i++) {
          const res = await confirm(user.attemptId, wrongCode(user.code));
          expect(res.status).toBe(400);
        }
      });

      expect(status).toBe(429);
      expect(await statusOf(user.userId)).toBe('pending');
      expect(await attemptsOf(user.userId)).toEqual([
        { id: user.attemptId, attempts: 5, reason: 'attempts_exhausted' },
      ]);
    });

    it('gets 400 when a resend replaced the attempt; the new code still works', async () => {
      const user = await registerPending();
      await allowResend(user.attemptId);
      let newAttemptId = '';

      const status = await confirmDelayed(user, async () => {
        const res = await resend(user.email);
        expect(res.status).toBe(202);
        newAttemptId = (res.body as { attemptId: string }).attemptId;
      });

      expect(status).toBe(400);
      expect(await statusOf(user.userId)).toBe('pending');
      const res = await confirm(newAttemptId, mail.lastSecret(user.email));
      expect(res.status).toBe(200);
    });

    it('gets 400 when the attempt expired', async () => {
      const user = await registerPending();

      const status = await confirmDelayed(user, async () => {
        await db.query(
          `UPDATE registration_challenges
           SET expires_at = now() - interval '1 second' WHERE id = $1`,
          [user.attemptId],
        );
      });

      expect(status).toBe(400);
      expect(await statusOf(user.userId)).toBe('pending');
    });
  });

  it('two parallel confirmations with the correct code: exactly one succeeds', async () => {
    const user = await registerPending();

    let requests: Promise<request.Response[]> | undefined;
    // Both have seen an open attempt and the correct code before either acts.
    await whileLocked(LOCK_POLICY, [], async () => {
      requests = Promise.all([
        confirm(user.attemptId, user.code),
        confirm(user.attemptId, user.code),
      ]);
      await waitForBlocked(2);
    });
    const responses = await within('both requests answer', requests!);

    expect(queryErrors).toEqual([]);
    expect(responses.map((res) => res.status).sort()).toEqual([200, 400]);
    expect(await roleCountOf(user.userId)).toBe(1);
  });

  it('ten parallel wrong codes: five are counted, the others get 429', async () => {
    const user = await registerPending();

    let requests: Promise<request.Response[]> | undefined;
    // All of them wait for the attempt with `attempts = 0` already read.
    await whileLocked(
      `SELECT 1 FROM registration_challenges WHERE id = $1 FOR UPDATE`,
      [user.attemptId],
      async () => {
        requests = Promise.all(
          Array.from({ length: 10 }, () =>
            confirm(user.attemptId, wrongCode(user.code)),
          ),
        );
        // More than the limit, so the counter really is contended.
        await waitForBlocked(6);
      },
    );
    const responses = await within('all requests answer', requests!);

    expect(queryErrors).toEqual([]);
    expect(responses.map((res) => res.status).sort()).toEqual([
      ...Array<number>(5).fill(400),
      ...Array<number>(5).fill(429),
    ]);
    expect(await attemptsOf(user.userId)).toEqual([
      { id: user.attemptId, attempts: 5, reason: 'attempts_exhausted' },
    ]);
  });

  it('two parallel resends: one new attempt, the other gets 429', async () => {
    const user = await registerPending();
    await allowResend(user.attemptId);

    let requests: Promise<request.Response[]> | undefined;
    await whileLocked(LOCK_USER, [user.userId], async () => {
      requests = Promise.all([resend(user.email), resend(user.email)]);
      await waitForBlocked(2);
    });
    const responses = await within('both requests answer', requests!);

    expect(queryErrors).toEqual([]);
    expect(responses.map((res) => res.status).sort()).toEqual([202, 429]);
    expect(await attemptsOf(user.userId)).toEqual([
      { id: user.attemptId, attempts: 0, reason: 'replaced' },
      { id: expect.any(String) as string, attempts: 0, reason: null },
    ]);
  });
});
