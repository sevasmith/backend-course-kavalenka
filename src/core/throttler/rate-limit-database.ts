import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import * as pg from 'pg';

import { ConfigService } from '@/core/config/config.service';

/** Connections of one instance. A counter query takes about a millisecond. */
const POOL_SIZE = 5;

/** The longest wait for a connection: a free one, or a new one. */
const CONNECT_TIMEOUT_MS = 1000;

/** Then PostgreSQL cancels the statement, e.g. one waiting for a row lock. */
const STATEMENT_TIMEOUT_MS = 1000;

/**
 * Then the client stops waiting and drops the connection: the server did
 * not even answer with the cancellation above.
 */
const QUERY_TIMEOUT_MS = 1500;

/** The name of these connections in `pg_stat_activity`. */
export const RATE_LIMIT_APPLICATION_NAME = 'rate-limit-counters';

/** The part of `pg.Pool` used here: the package ships no types. */
interface PgPool {
  query<Row>(sql: string, params: unknown[]): Promise<{ rows: Row[] }>;
  on(event: 'error', listener: (error: Error) => void): void;
  end(): Promise<void>;
}
type PgPoolClass = new (options: Record<string, unknown>) => PgPool;

/**
 * The database connections of the rate-limit counters: a small pool of their
 * own, not the one of TypeORM.
 *
 * - **Outside every transaction.** `typeorm-transactional` puts each TypeORM
 *   query into the open transaction. A counter there would be given back by
 *   a rollback, and its row would stay locked until the commit. Here every
 *   statement commits at once.
 * - **No deadlock on the pool.** The email limits count while a transaction
 *   holds a TypeORM connection. If the counter needed a second connection
 *   from the same pool, enough parallel requests would take all of them and
 *   wait for each other forever.
 * - **Short timeouts.** Every request passes a counter, so a hanging
 *   database must not hang every request.
 *
 * `synchronous_commit=off`: a commit doesn't wait for the disk, because a
 * counter runs on every request. If PostgreSQL itself crashes, the hits of
 * the last moment are lost, which is fine for a counter.
 */
@Injectable()
export class RateLimitDatabase implements OnApplicationShutdown {
  private readonly logger = new Logger(RateLimitDatabase.name);
  private readonly pool: PgPool;
  private closing?: Promise<void>;

  constructor(config: ConfigService) {
    const { Pool } = pg as unknown as { Pool: PgPoolClass };
    // Opens no connection yet: the first query does.
    this.pool = new Pool({
      host: config.get('POSTGRES_HOST'),
      port: Number(config.get('POSTGRES_PORT')),
      user: config.get('POSTGRES_USER'),
      password: config.get('POSTGRES_PASSWORD'),
      database: config.get('POSTGRES_DB'),
      application_name: RATE_LIMIT_APPLICATION_NAME,
      options: '-c synchronous_commit=off',
      max: POOL_SIZE,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS,
    });
    // An idle connection was cut, e.g. PostgreSQL restarted. The pool drops
    // it and opens a new one later; without a listener Node would exit.
    this.pool.on('error', (error) =>
      this.logger.warn(`Idle connection lost, error=${dbErrorName(error)}`),
    );
  }

  /** Runs one statement in a transaction of its own. */
  async query<Row>(sql: string, params: unknown[]): Promise<Row[]> {
    const { rows } = await this.pool.query<Row>(sql, params);
    return rows;
  }

  /** After the HTTP server has closed, so running requests can still count. */
  onApplicationShutdown(): Promise<void> {
    this.closing ??= this.pool.end();
    return this.closing;
  }
}

/**
 * What a log may say about a database error: its code (`ECONNREFUSED`,
 * `57P01`) or class. The message can contain hosts or values.
 */
export function dbErrorName(error: unknown): string {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  if (typeof code === 'string') return code;
  return typeof name === 'string' ? name : 'unknown';
}
