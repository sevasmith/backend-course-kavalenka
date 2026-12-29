import {
  QueryFailedError,
  QueryRunnerAlreadyReleasedError,
  QueryRunnerProviderAlreadyReleasedError,
  TypeORMError,
} from 'typeorm';

import { isDatabaseUnavailable } from './pg-errors';

/** An error of the PostgreSQL server or of Node's socket. */
const withCode = (code: string, severity?: string) =>
  Object.assign(new Error('boom'), { code, severity });

/** The same error as TypeORM throws it from a query. */
const fromQuery = (error: Error) =>
  new QueryFailedError('SELECT ...', [], error);

describe('isDatabaseUnavailable', () => {
  it.each([
    ['08006', 'connection failure'],
    ['53300', 'too many connections'],
    ['57P01', 'the server is shutting down'],
    ['57P03', 'the server is starting up'],
    ['58030', 'a disk error'],
    ['ECONNREFUSED', 'nobody listens'],
    ['ECONNRESET', 'the connection was dropped'],
    ['ETIMEDOUT', 'no answer'],
    ['ENOTFOUND', 'the host name is unknown'],
  ])('is true for %s: %s', (code) => {
    expect(isDatabaseUnavailable(withCode(code))).toBe(true);
    expect(isDatabaseUnavailable(fromQuery(withCode(code)))).toBe(true);
  });

  // The real messages of `pg` and `pg-pool`; these errors have no code.
  it.each([
    'Connection terminated unexpectedly',
    'Connection terminated due to connection timeout',
    'timeout expired',
    'timeout exceeded when trying to connect',
    'Client has encountered a connection error and is not queryable',
  ])('is true for the pg message "%s"', (message) => {
    expect(isDatabaseUnavailable(new Error(message))).toBe(true);
    expect(isDatabaseUnavailable(fromQuery(new Error(message)))).toBe(true);
  });

  it('is true when both addresses of localhost refuse the connection', () => {
    // Node copies the code of the first error; the message is empty.
    const error = Object.assign(
      new AggregateError([withCode('ECONNREFUSED'), withCode('ECONNREFUSED')]),
      { code: 'ECONNREFUSED' },
    );

    expect(isDatabaseUnavailable(error)).toBe(true);
  });

  it.each([
    new QueryRunnerAlreadyReleasedError(),
    new QueryRunnerProviderAlreadyReleasedError(),
  ])('is true for a connection cut between two queries (%#)', (error) => {
    expect(isDatabaseUnavailable(error)).toBe(true);
  });

  it('tells a refused connection from a query error with the same code', () => {
    // "database is not currently accepting connections".
    expect(isDatabaseUnavailable(withCode('55000', 'FATAL'))).toBe(true);
    // e.g. "currval of sequence is not yet defined in this session".
    expect(isDatabaseUnavailable(fromQuery(withCode('55000', 'ERROR')))).toBe(
      false,
    );
  });

  it.each([
    ['23505', 'a unique violation'],
    ['23503', 'a foreign key violation'],
    ['42601', 'a SQL syntax error'],
    ['42P01', 'a missing table'],
    ['40P01', 'a deadlock'],
    ['08P01', 'a wrong number of query parameters'],
  ])('is false for %s: %s', (code) => {
    expect(isDatabaseUnavailable(fromQuery(withCode(code, 'ERROR')))).toBe(
      false,
    );
  });

  it.each([
    ['a TypeError', new TypeError('x is undefined')],
    ['another TypeORM error', new TypeORMError('no metadata')],
    ['a missing policy row', new Error('rbac_policy_state row is missing')],
    ['a value that is not an error', 'ECONNREFUSED'],
    ['undefined', undefined],
  ])('is false for %s', (_name, error) => {
    expect(isDatabaseUnavailable(error)).toBe(false);
  });
});
