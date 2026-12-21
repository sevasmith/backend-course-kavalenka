import { BadRequestException } from '@nestjs/common';

import type { TransformationDirection } from '../transformer.registry';
import { TransformerRegistry } from '../transformer.registry';
import {
  parseTransformationHistoryParams,
  TransformationHistoryParamsPipe,
} from './transformation-history-params';

const directions: TransformationDirection[] = [
  { type: 'file', source: 'csv', target: 'json' },
  { type: 'file', source: 'json', target: 'yaml' },
  { type: 'image', source: 'png', target: 'jpeg' },
  { type: 'image', source: 'svg', target: 'png' },
];

const parse = (raw: unknown) =>
  parseTransformationHistoryParams(raw, directions);

/** The messages of the 400, or a failure if there was none. */
const errorsOf = (raw: unknown): string[] => {
  try {
    parse(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    const body = (error as BadRequestException).getResponse() as {
      message: string[];
    };
    return body.message;
  }
  throw new Error('expected a 400');
};

describe('parseTransformationHistoryParams', () => {
  it('gives the canonical query with defaults for an empty query', () => {
    expect(parse({})).toEqual({
      cursor: null,
      query: {
        limit: 20,
        type: null,
        sourceFormat: null,
        targetFormat: null,
        status: null,
        createdAtFrom: null,
        createdAtTo: null,
      },
    });
  });

  it('accepts every filter together', () => {
    expect(
      parse({
        cursor: 'abc',
        limit: '100',
        type: 'file',
        sourceFormat: 'csv',
        targetFormat: 'json',
        status: 'success',
        createdAtFrom: '2026-01-01T00:00:00Z',
        createdAtTo: '2026-01-01T00:00:00.000001Z',
      }),
    ).toEqual({
      cursor: 'abc',
      query: {
        limit: 100,
        type: 'file',
        sourceFormat: 'csv',
        targetFormat: 'json',
        status: 'success',
        createdAtFrom: '2026-01-01T00:00:00.000000Z',
        createdAtTo: '2026-01-01T00:00:00.000001Z',
      },
    });
  });

  it('treats a missing query object as empty', () => {
    expect(parse(undefined).query.limit).toBe(20);
  });

  describe('parameter names', () => {
    it('refuses userId, so Self can only read its own history', () => {
      expect(
        errorsOf({ userId: 'b2f1c9a4-0000-4000-8000-000000000000' }),
      ).toEqual(['query contains an unknown parameter']);
    });

    it('reports several unknown names once', () => {
      expect(errorsOf({ a: '1', b: '2' })).toEqual([
        'query contains an unknown parameter',
      ]);
    });

    it('refuses a repeated parameter', () => {
      expect(errorsOf({ status: ['success', 'error'] })).toEqual([
        'status must not be repeated',
      ]);
    });

    it('refuses a value that is not a string', () => {
      expect(errorsOf({ type: { a: 'file' } })).toEqual([
        'type must be a string',
      ]);
    });

    it('collects every problem in one 400', () => {
      expect(errorsOf({ limit: '0', type: 'pdf', status: 'done' })).toEqual([
        'limit must be an integer from 1 to 100',
        'type must be one of: file, image',
        'status must be one of: success, error',
      ]);
    });
  });

  describe('cursor', () => {
    it('refuses an empty cursor', () => {
      expect(errorsOf({ cursor: '' })).toEqual(['cursor must not be empty']);
    });
  });

  describe('limit', () => {
    it.each(['1', '20', '100'])('accepts %p', (limit) => {
      expect(parse({ limit }).query.limit).toBe(Number(limit));
    });

    it.each(['0', '101', '-1', '+5', '05', '5.0', ' 5', '1e2', 'abc', ''])(
      'refuses %p',
      (limit) => {
        expect(errorsOf({ limit })).toEqual([
          'limit must be an integer from 1 to 100',
        ]);
      },
    );
  });

  describe('type and status', () => {
    it.each(['file', 'image'])('accepts type %p', (type) => {
      expect(parse({ type }).query.type).toBe(type);
    });

    it.each(['success', 'error'])('accepts status %p', (status) => {
      expect(parse({ status }).query.status).toBe(status);
    });

    it.each(['FILE', 'text', ''])('refuses type %p', (type) => {
      expect(errorsOf({ type })).toEqual(['type must be one of: file, image']);
    });

    it.each(['ok', 'Success', ''])('refuses status %p', (status) => {
      expect(errorsOf({ status })).toEqual([
        'status must be one of: success, error',
      ]);
    });
  });

  describe('formats', () => {
    it('accepts a published format of any type when there is no type', () => {
      const { query } = parse({ sourceFormat: 'svg', targetFormat: 'yaml' });

      expect(query.sourceFormat).toBe('svg');
      expect(query.targetFormat).toBe('yaml');
    });

    it('accepts the formats of the given type', () => {
      const { query } = parse({
        type: 'image',
        sourceFormat: 'png',
        targetFormat: 'jpeg',
      });

      expect(query).toMatchObject({
        sourceFormat: 'png',
        targetFormat: 'jpeg',
      });
    });

    it('refuses a format of another type', () => {
      expect(errorsOf({ type: 'file', sourceFormat: 'png' })).toEqual([
        'sourceFormat must be a supported source format',
      ]);
    });

    it('refuses a format that is only published on the other side', () => {
      // `jpeg` is only a target here, `csv` only a source.
      expect(errorsOf({ sourceFormat: 'jpeg', targetFormat: 'csv' })).toEqual([
        'sourceFormat must be a supported source format',
        'targetFormat must be a supported target format',
      ]);
    });

    it.each(['pdf', 'CSV', ' csv', ''])('refuses source format %p', (value) => {
      expect(errorsOf({ sourceFormat: value })).toEqual([
        'sourceFormat must be a supported source format',
      ]);
    });

    it('does not check formats against an invalid type', () => {
      expect(errorsOf({ type: 'pdf', sourceFormat: 'csv' })).toEqual([
        'type must be one of: file, image',
      ]);
    });

    it('never echoes the value in the message', () => {
      const [message] = errorsOf({ sourceFormat: '<script>' });

      expect(message).not.toContain('<script>');
    });
  });

  describe('period', () => {
    it('refuses a date that is not UTC', () => {
      expect(errorsOf({ createdAtFrom: '2026-01-01T00:00:00+03:00' })).toEqual([
        'createdAtFrom must be a UTC date-time, e.g. 2026-01-31T00:00:00Z',
      ]);
    });

    it('refuses a day that does not exist', () => {
      expect(errorsOf({ createdAtTo: '2026-02-30T00:00:00Z' })).toEqual([
        'createdAtTo must be a UTC date-time, e.g. 2026-01-31T00:00:00Z',
      ]);
    });

    it('refuses year 0000, which Postgres cannot store', () => {
      expect(errorsOf({ createdAtFrom: '0000-01-01T00:00:00Z' })).toEqual([
        'createdAtFrom must be a UTC date-time, e.g. 2026-01-31T00:00:00Z',
      ]);
    });

    it('accepts only one end of the period', () => {
      expect(
        parse({ createdAtTo: '2026-01-01T00:00:00Z' }).query,
      ).toMatchObject({
        createdAtFrom: null,
        createdAtTo: '2026-01-01T00:00:00.000000Z',
      });
    });

    it.each([
      ['equal', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000Z'],
      ['reversed', '2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z'],
      [
        'reversed by a microsecond',
        '2026-01-01T00:00:00.000002Z',
        '2026-01-01T00:00:00.000001Z',
      ],
    ])('refuses a %s period', (_, createdAtFrom, createdAtTo) => {
      expect(errorsOf({ createdAtFrom, createdAtTo })).toEqual([
        'createdAtFrom must be earlier than createdAtTo',
      ]);
    });

    it('does not compare the ends when one is invalid', () => {
      expect(
        errorsOf({ createdAtFrom: 'bad', createdAtTo: '2026-01-01T00:00:00Z' }),
      ).toEqual([
        'createdAtFrom must be a UTC date-time, e.g. 2026-01-31T00:00:00Z',
      ]);
    });
  });

  describe('canonical set', () => {
    it('is equal for two queries that mean the same thing', () => {
      const a = parse({ createdAtFrom: '2026-01-01T00:00:00Z' });
      const b = parse({
        limit: '20',
        createdAtFrom: '2026-01-01T00:00:00.000Z',
      });

      expect(a.query).toEqual(b.query);
    });

    it('does not include the cursor', () => {
      const withCursor = parse({ cursor: 'abc', type: 'image' });
      const without = parse({ type: 'image' });

      expect(withCursor.cursor).toBe('abc');
      expect(withCursor.query).toEqual(without.query);
    });

    it('differs when any filter differs', () => {
      const base = parse({ type: 'file' }).query;

      expect(parse({ type: 'image' }).query).not.toEqual(base);
      expect(parse({ type: 'file', limit: '21' }).query).not.toEqual(base);
      expect(parse({ type: 'file', status: 'error' }).query).not.toEqual(base);
    });
  });
});

describe('TransformationHistoryParamsPipe', () => {
  it('checks formats against the registry', () => {
    const registry = new TransformerRegistry();
    registry.register({ type: 'file', source: 'csv', target: 'json' } as never);
    const pipe = new TransformationHistoryParamsPipe(registry);

    expect(pipe.transform({ sourceFormat: 'csv' }).query.sourceFormat).toBe(
      'csv',
    );
    expect(() => pipe.transform({ sourceFormat: 'png' })).toThrow(
      BadRequestException,
    );
  });
});
