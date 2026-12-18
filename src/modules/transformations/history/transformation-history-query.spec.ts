import {
  normalizeTransformationHistoryQuery,
  parseUtcDateTime,
  serializeTransformationHistoryQuery,
} from './transformation-history-query';

describe('normalizeTransformationHistoryQuery', () => {
  it('fills in limit 20 and null for every missing filter', () => {
    expect(normalizeTransformationHistoryQuery({})).toEqual({
      limit: 20,
      type: null,
      sourceFormat: null,
      targetFormat: null,
      status: null,
      createdAtFrom: null,
      createdAtTo: null,
    });
  });

  it('keeps the given values', () => {
    const input = {
      limit: 5,
      type: 'file',
      sourceFormat: 'csv',
      targetFormat: 'json',
      status: 'error',
      createdAtFrom: '2026-01-01T00:00:00.000000Z',
      createdAtTo: '2026-02-01T00:00:00.000000Z',
    } as const;

    expect(normalizeTransformationHistoryQuery(input)).toEqual(input);
  });
});

describe('serializeTransformationHistoryQuery', () => {
  it('writes every field in a fixed order, missing ones as null', () => {
    const query = normalizeTransformationHistoryQuery({ type: 'image' });

    expect(serializeTransformationHistoryQuery(query)).toBe(
      '[20,"image",null,null,null,null,null]',
    );
  });

  it('is the same for an explicit default limit and none', () => {
    expect(
      serializeTransformationHistoryQuery(
        normalizeTransformationHistoryQuery({ limit: 20 }),
      ),
    ).toBe(
      serializeTransformationHistoryQuery(
        normalizeTransformationHistoryQuery({}),
      ),
    );
  });
});

describe('parseUtcDateTime', () => {
  it.each([
    ['2026-01-31T10:20:30Z', '2026-01-31T10:20:30.000000Z'],
    ['2026-01-31T10:20:30.5Z', '2026-01-31T10:20:30.500000Z'],
    ['2026-01-31T10:20:30.123456Z', '2026-01-31T10:20:30.123456Z'],
    ['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.000000Z'],
    ['0050-01-01T00:00:00Z', '0050-01-01T00:00:00.000000Z'],
    ['0001-01-01T00:00:00Z', '0001-01-01T00:00:00.000000Z'],
  ])('turns %p into %p', (value, expected) => {
    expect(parseUtcDateTime(value)).toBe(expected);
  });

  it.each([
    '2026-01-31',
    '2026-01-31 10:20:30Z',
    '2026-01-31T10:20:30',
    '2026-01-31T10:20:30+00:00',
    '2026-01-31T10:20:30+03:00',
    '2026-01-31t10:20:30z',
    '2026-01-31T10:20:30.1234567Z',
    '2026-02-30T00:00:00Z',
    // Postgres has no year 0.
    '0000-01-01T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-00-01T00:00:00Z',
    '2026-01-00T00:00:00Z',
    '2026-01-31T24:00:00Z',
    '2026-01-31T23:60:00Z',
    '2026-01-31T23:59:60Z',
    '1767225600000',
    '',
  ])('refuses %p', (value) => {
    expect(parseUtcDateTime(value)).toBeNull();
  });
});
