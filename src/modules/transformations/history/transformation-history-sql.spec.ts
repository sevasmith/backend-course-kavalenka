import {
  TransformationStatus,
  TransformationType,
} from '../transformation.types';
import {
  normalizeTransformationHistoryQuery,
  TransformationHistoryQueryInput,
} from './transformation-history-query';
import { buildTransformationHistorySql } from './transformation-history-sql';

const OWNER = '11111111-2222-4333-8444-555555555555';
const SNAPSHOT = '2026-12-08T10:00:00.123456Z';
const LAST_ID = '6f1c2a4e-1111-4222-8333-944455556666';
const LAST_CREATED = '2026-12-01T09:00:00.000001Z';

const build = (
  input: TransformationHistoryQueryInput = {},
  position: { lastCreatedAt: string; lastId: string } | null = null,
) =>
  buildTransformationHistorySql(
    OWNER,
    normalizeTransformationHistoryQuery(input),
    SNAPSHOT,
    position,
  );

describe('buildTransformationHistorySql', () => {
  it('builds the first page: owner, snapshot boundary, newest first, limit + 1', () => {
    const { sql, params } = build();

    expect(sql).toContain('WHERE t.user_id = $1::uuid');
    expect(sql).toContain('AND t.created_at < $2::timestamptz');
    expect(sql).toContain('ORDER BY t.created_at DESC, t.id DESC');
    expect(sql).toContain('LIMIT $3');
    expect(params).toEqual([OWNER, SNAPSHOT, 21]);
  });

  it('has no OFFSET, no JOIN and no cursor condition on the first page', () => {
    const { sql } = build();

    expect(sql).not.toMatch(/OFFSET/i);
    expect(sql).not.toMatch(/JOIN/i);
    expect(sql).not.toContain('(t.created_at, t.id) <');
  });

  it('selects only the item columns, never user_id, the storage key or *', () => {
    const { sql } = build();
    const select = sql.slice(0, sql.indexOf('FROM'));

    for (const column of [
      't.id',
      't.type',
      't.source_format',
      't.target_format',
      't.status',
      't.input_size',
      't.output_size',
      't.duration_ms',
      't.error_code',
      't.created_at',
      't.storage_status',
      't.stored_file_until',
    ]) {
      expect(select).toContain(column);
    }
    expect(select).not.toContain('user_id');
    expect(select).not.toContain('completed_at');
    expect(select).not.toContain('stored_file_key');
    expect(select).not.toContain('storage_error_code');
    expect(select).not.toContain('*');
  });

  it('continues strictly after the cursor position with the whole key', () => {
    const { sql, params } = build(
      { limit: 5 },
      { lastCreatedAt: LAST_CREATED, lastId: LAST_ID },
    );

    expect(sql).toContain('(t.created_at, t.id) < ($3::timestamptz, $4::uuid)');
    expect(sql).toContain('LIMIT $5');
    expect(params).toEqual([OWNER, SNAPSHOT, LAST_CREATED, LAST_ID, 6]);
  });

  it.each([
    [
      'type',
      { type: TransformationType.IMAGE },
      't.type = $3::transformation_type',
      'image',
    ],
    ['sourceFormat', { sourceFormat: 'csv' }, 't.source_format = $3', 'csv'],
    ['targetFormat', { targetFormat: 'json' }, 't.target_format = $3', 'json'],
    [
      'status',
      { status: TransformationStatus.ERROR },
      't.status = $3::transformation_status',
      'error',
    ],
    [
      'createdAtFrom (inclusive)',
      { createdAtFrom: '2026-11-01T00:00:00.000000Z' },
      't.created_at >= $3::timestamptz',
      '2026-11-01T00:00:00.000000Z',
    ],
    [
      'createdAtTo (exclusive)',
      { createdAtTo: '2026-12-01T00:00:00.000000Z' },
      't.created_at < $3::timestamptz',
      '2026-12-01T00:00:00.000000Z',
    ],
  ])(
    'adds the %s filter as a parameter',
    (_name, input: TransformationHistoryQueryInput, condition, value) => {
      const { sql, params } = build(input);

      expect(sql).toContain(condition);
      expect(params).toEqual([OWNER, SNAPSHOT, value, 21]);
      // The value is only a parameter, never part of the conditions.
      expect(sql.slice(sql.indexOf('WHERE'))).not.toContain(value);
    },
  );

  it('numbers all parameters in order when every filter and a cursor are set', () => {
    const { sql, params } = build(
      {
        limit: 10,
        type: TransformationType.FILE,
        sourceFormat: 'csv',
        targetFormat: 'json',
        status: TransformationStatus.SUCCESS,
        createdAtFrom: '2026-11-01T00:00:00.000000Z',
        createdAtTo: '2026-12-01T00:00:00.000000Z',
      },
      { lastCreatedAt: LAST_CREATED, lastId: LAST_ID },
    );

    expect(params).toEqual([
      OWNER,
      SNAPSHOT,
      LAST_CREATED,
      LAST_ID,
      'file',
      'csv',
      'json',
      'success',
      '2026-11-01T00:00:00.000000Z',
      '2026-12-01T00:00:00.000000Z',
      11,
    ]);
    expect(sql).toContain('LIMIT $11');
    expect(sql.match(/\$\d+/g)).toHaveLength(params.length);
  });
});
