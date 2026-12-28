import {
  normalizeTransformationHistoryQuery,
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
