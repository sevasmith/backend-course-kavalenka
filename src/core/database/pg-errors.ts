import {
  QueryFailedError,
  QueryRunnerAlreadyReleasedError,
  QueryRunnerProviderAlreadyReleasedError,
} from 'typeorm';

/** PostgreSQL error codes: https://www.postgresql.org/docs/current/errcodes-appendix.html */
const PG_UNIQUE_VIOLATION = '23505';
const PG_FOREIGN_KEY_VIOLATION = '23503';
const PG_QUERY_CANCELED = '57014';

/**
 * The server is up but can't work: a lost connection (08), no resources, e.g.
 * too many connections (53), a shutdown or restart (57P), a disk error (58).
 * Not `08P01`: PostgreSQL also uses it for a wrong number of parameters,
 * which is a bug in the query.
 */
const PG_UNAVAILABLE = /^(08(?!P01)|53|57P|58)/;

/** Node's errors for a server that can't be reached. */
const NETWORK_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

/** `pg` and `pg-pool` report these with a message only, without a code. */
const PG_CLIENT_ERRORS = [
  'Connection terminated',
  'timeout expired',
  'timeout exceeded when trying to connect',
  'Query read timeout',
  'Client has encountered a connection error',
  'Client was closed',
];

function hasPgCode(error: unknown, code: string): boolean {
  return (
    error instanceof QueryFailedError &&
    (error.driverError as { code?: string }).code === code
  );
}

/** A unique constraint rejected the write (e.g. a duplicate name). */
export function isUniqueViolation(error: unknown): boolean {
  return hasPgCode(error, PG_UNIQUE_VIOLATION);
}

/** A foreign key rejected the write (e.g. deleting a row still referenced). */
export function isForeignKeyViolation(error: unknown): boolean {
  return hasPgCode(error, PG_FOREIGN_KEY_VIOLATION);
}

/**
 * Postgres cancelled the statement (`57014`), e.g. it ran past
 * `statement_timeout`.
 */
export function isQueryCanceled(error: unknown): boolean {
  return hasPgCode(error, PG_QUERY_CANCELED);
}

/**
 * The database itself failed: it can't be reached, it cut the connection or
 * it has no resources left. A retry later can work, so the answer is 503.
 * Everything else (a constraint, wrong SQL, a `TypeError`) is `false`.
 *
 * If the connection was lost during `COMMIT`, nobody knows whether the
 * transaction was saved. Don't promise the client that it was not.
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  // The connection was cut between two queries of a transaction: TypeORM
  // releases it, and the next query fails with one of these.
  if (
    error instanceof QueryRunnerAlreadyReleasedError ||
    error instanceof QueryRunnerProviderAlreadyReleasedError
  ) {
    return true;
  }

  // TypeORM wraps a failed query, but not a failed connect.
  const cause: unknown =
    error instanceof QueryFailedError ? error.driverError : error;
  if (!(cause instanceof Error)) {
    return false;
  }

  // An `AggregateError` (`localhost` tried on IPv6 and IPv4) has a code too.
  const { code, severity } = cause as { code?: unknown; severity?: unknown };
  // FATAL: the server ended the session or refused to start one. The code
  // alone is not enough, e.g. `55000` is also an ordinary query error.
  if (severity === 'FATAL') {
    return true;
  }
  if (typeof code === 'string') {
    return NETWORK_ERRORS.has(code) || PG_UNAVAILABLE.test(code);
  }
  return PG_CLIENT_ERRORS.some((start) => cause.message.startsWith(start));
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
