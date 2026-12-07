import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SchedulerRegistry } from '@nestjs/schedule';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { TokenService } from '../src/modules/auth/token.service';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * Admin deletion of the last active `rbac@manage` holder (1.6 §1.3.3): 409
 * and a rollback, then a 202 once another holder exists. The test deletes
 * the bootstrap admin whose cookie it uses, so it has its own app and
 * database instead of sharing users-deletion-admin.e2e-spec.ts (the config
 * is read once per test file, so one app per file).
 */
const DB_NAME = 'app_e2e_users_deletion_last_manager';
const DOMAIN = 'users-deletion-last-manager.e2e.test';

describe('Users deletion of the last rbac@manage holder (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;

  /** The bootstrap admin: `rbac@manage` and every `users` action. */
  let adminId: string;
  /** Active before the bootstrap: the `user` role. */
  let deleterId: string;

  let emailCounter = 0;
  const insertUser = async (): Promise<string> => {
    emailCounter += 1;
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ($1, 'not-a-real-hash', 'active') RETURNING id`,
      [`user-${emailCounter}@${DOMAIN}`],
    );
    return rows[0].id;
  };

  beforeAll(async () => {
    db = await createTestDatabase(DB_NAME);
    adminId = await insertUser();
    deleterId = await insertUser();

    ({ app } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
      THROTTLE_GLOBAL_LIMIT: '1000',
      THROTTLE_USERS_WRITE_LIMIT: '1000',
    }));

    // No background worker run between the request and the checks.
    const scheduler = app.get(SchedulerRegistry);
    for (const name of scheduler.getIntervals()) {
      scheduler.deleteInterval(name);
    }
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
  });

  const http = () => request(app.getHttpServer());
  const cookieOf = (userId: string) =>
    `access_token=${app.get(TokenService).signAccess(userId)}`;
  const newKey = () => randomBytes(16).toString('hex');

  const deleteUser = (actorId: string, userId: string) =>
    http()
      .delete(`/users/${userId}`)
      .set('Cookie', cookieOf(actorId))
      .set('Idempotency-Key', newKey());

  const expectError = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
  };

  const statusOf = async (userId: string): Promise<string> => {
    const rows: { status: string }[] = await db.query(
      `SELECT status FROM users WHERE id = $1`,
      [userId],
    );
    return rows[0].status;
  };

  const jobsOf = (userId: string): Promise<unknown[]> =>
    db.query(`SELECT id FROM deletion_jobs WHERE user_id = $1`, [userId]);

  const policyVersion = async (): Promise<number> => {
    const rows: { version: number }[] = await db.query(
      `SELECT version FROM rbac_policy_state WHERE id = 1`,
    );
    return Number(rows[0].version);
  };

  it('protects the last active rbac@manage holder (409), then allows it once another exists', async () => {
    // A deleter with every `users` action but no `rbac@manage`, so the
    // bootstrap admin stays the only manager.
    const permissions = (
      await http()
        .get('/admin/rbac/permissions')
        .set('Cookie', cookieOf(adminId))
        .expect(200)
    ).body as { id: string; name: string }[];
    const usersPermissionId = permissions.find((p) => p.name === 'users')!.id;
    const role = (
      await http()
        .post('/admin/rbac/roles')
        .set('Cookie', cookieOf(adminId))
        .send({ name: 'deleter' })
        .expect(201)
    ).body as { id: string };
    await http()
      .post('/admin/rbac/grants')
      .set('Cookie', cookieOf(adminId))
      .send({ roleId: role.id, permissionId: usersPermissionId })
      .expect(201);
    await http()
      .put(`/admin/rbac/users/${deleterId}/roles`)
      .set('Cookie', cookieOf(adminId))
      .send({ roleIds: [role.id] })
      .expect(200);

    const versionBefore = await policyVersion();
    expectError(await deleteUser(deleterId, adminId), 409, 'conflict');
    // Rolled back: still active, no job, the policy unchanged.
    expect(await statusOf(adminId)).toBe('active');
    expect(await jobsOf(adminId)).toHaveLength(0);
    expect(await policyVersion()).toBe(versionBefore);

    // Give another active user the admin role: now the admin may go.
    const adminRole: { id: string }[] = await db.query(
      `SELECT id FROM roles WHERE name = 'admin'`,
    );
    await http()
      .put(`/admin/rbac/users/${deleterId}/roles`)
      .set('Cookie', cookieOf(adminId))
      .send({ roleIds: [role.id, adminRole[0].id] })
      .expect(200);
    await deleteUser(deleterId, adminId).expect(202);
    expect(await statusOf(adminId)).toBe('deleting');
  });
});
