import { BadRequestException } from '@nestjs/common';

import { parseUserListParams, UserListParamsPipe } from './user-list-params';
import { UserStatus } from './user.types';

/** The messages of the 400 thrown for `raw`. */
function messagesOf(raw: unknown): string[] {
  try {
    parseUserListParams(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    const body = (error as BadRequestException).getResponse() as {
      message: string[];
    };
    return body.message;
  }
  throw new Error('expected a 400');
}

describe('parseUserListParams', () => {
  it('returns the defaults for an empty query', () => {
    expect(parseUserListParams({})).toEqual({
      cursor: null,
      query: {
        limit: 20,
        search: null,
        searchText: null,
        status: null,
        createdAfter: null,
        createdBefore: null,
        sort: 'createdAt',
        order: 'desc',
      },
    });
  });

  it('accepts every parameter and normalizes the query', () => {
    expect(
      parseUserListParams({
        cursor: 'abc.def',
        limit: '100',
        searchBy: 'email',
        q: ' Ann@Example.com ',
        status: 'blocked',
        created_after: '2026-01-01T00:00:00Z',
        created_before: '2026-02-01T00:00:00.5Z',
        sort: 'id',
        order: 'asc',
      }),
    ).toEqual({
      cursor: 'abc.def',
      query: {
        limit: 100,
        search: { by: 'email', q: 'ann@example.com' },
        searchText: null,
        status: UserStatus.BLOCKED,
        createdAfter: '2026-01-01T00:00:00.000000Z',
        createdBefore: '2026-02-01T00:00:00.500000Z',
        sort: 'id',
        order: 'asc',
      },
    });
  });

  it('accepts all five statuses', () => {
    for (const status of Object.values(UserStatus)) {
      expect(parseUserListParams({ status }).query.status).toBe(status);
    }
  });

  describe('unknown and repeated parameters', () => {
    it('rejects an unknown parameter without echoing its name', () => {
      expect(messagesOf({ email: 'a@b.c' })).toEqual([
        'query contains an unknown parameter',
      ]);
    });

    it('rejects a repeated parameter', () => {
      expect(messagesOf({ sort: ['id', 'createdAt'] })).toEqual([
        'sort must not be repeated',
      ]);
    });

    it('rejects a column name or SQL instead of an enum', () => {
      expect(messagesOf({ sort: 'password_hash' })).toHaveLength(1);
      expect(messagesOf({ order: 'desc; DROP TABLE users' })).toHaveLength(1);
    });

    it('collects all problems into one 400', () => {
      expect(
        messagesOf({ foo: '1', bar: '2', limit: '0', order: 'up' }),
      ).toEqual([
        'query contains an unknown parameter',
        'limit must be an integer from 1 to 100',
        'order must be one of: asc, desc',
      ]);
    });
  });

  describe('cursor', () => {
    it('rejects an empty cursor', () => {
      expect(messagesOf({ cursor: '' })).toEqual(['cursor must not be empty']);
    });
  });

  describe('limit', () => {
    it.each(['1', '20', '100'])('accepts %s', (limit) => {
      expect(parseUserListParams({ limit }).query.limit).toBe(Number(limit));
    });

    it.each(['0', '101', '999', '', '-1', '+5', '05', '5.0', ' 5', '1e2', 'x'])(
      'rejects %j',
      (limit) => {
        expect(messagesOf({ limit })).toEqual([
          'limit must be an integer from 1 to 100',
        ]);
      },
    );
  });

  describe('searchBy and q', () => {
    it('rejects q without searchBy and searchBy without q', () => {
      expect(messagesOf({ q: 'ann' })).toEqual([
        'searchBy and q must be sent together',
      ]);
      expect(messagesOf({ searchBy: 'email' })).toEqual([
        'searchBy and q must be sent together',
      ]);
    });

    it('rejects an unknown searchBy', () => {
      expect(messagesOf({ searchBy: 'status', q: 'active' })).toEqual([
        'searchBy must be one of: id, email, displayName',
      ]);
    });

    it('never echoes q in the message', () => {
      const [message] = messagesOf({ searchBy: 'email', q: 'a b@secret' });
      expect(message).not.toContain('secret');
    });

    describe('searchBy=id', () => {
      it.each(['a', 'abc_DEF-123', 'x'.repeat(128)])('accepts %s', (q) => {
        expect(parseUserListParams({ searchBy: 'id', q }).query.search).toEqual(
          { by: 'id', q },
        );
      });

      it.each(['', ' abc', 'a.b', 'ü', 'x'.repeat(129)])('rejects %j', (q) => {
        expect(messagesOf({ searchBy: 'id', q })).toHaveLength(1);
      });
    });

    describe('searchBy=email', () => {
      it('measures the length after trimming', () => {
        expect(messagesOf({ searchBy: 'email', q: '  ab  ' })).toHaveLength(1);
        expect(
          parseUserListParams({ searchBy: 'email', q: ' ABC ' }).query.search,
        ).toEqual({ by: 'email', q: 'abc' });
      });

      it('takes % and _ as plain characters', () => {
        expect(
          parseUserListParams({ searchBy: 'email', q: 'a%_' }).query.search,
        ).toEqual({ by: 'email', q: 'a%_' });
      });

      it.each(['', 'a b@c', 'ann\u0000', 'ännä', 'a'.repeat(255)])(
        'rejects %j',
        (q) => {
          expect(messagesOf({ searchBy: 'email', q })).toHaveLength(1);
        },
      );
    });

    describe('searchBy=displayName', () => {
      it('trims, applies NFC and keeps case', () => {
        expect(
          parseUserListParams({ searchBy: 'displayName', q: ' René ' }).query
            .search,
        ).toEqual({ by: 'displayName', q: 'René' });
      });

      it('counts code points, not UTF-16 units', () => {
        // 3 emoji: 6 UTF-16 units, 3 code points.
        expect(
          parseUserListParams({ searchBy: 'displayName', q: '😀😀😀' }).query
            .search,
        ).toEqual({ by: 'displayName', q: '😀😀😀' });
        expect(messagesOf({ searchBy: 'displayName', q: '😀😀' })).toHaveLength(
          1,
        );
      });

      it('counts the length after NFC', () => {
        // `e` + U+0301 is 2 code points before NFC, 1 after.
        expect(messagesOf({ searchBy: 'displayName', q: 'éé' })).toHaveLength(
          1,
        );
      });

      it.each(['', '   ', 'ab', 'abc\u0007', 'ab\u0085c', 'x'.repeat(81)])(
        'rejects %j',
        (q) => {
          expect(messagesOf({ searchBy: 'displayName', q })).toHaveLength(1);
        },
      );
    });
  });

  describe('search', () => {
    it('trims, applies NFC and keeps case', () => {
      const { query } = parseUserListParams({ search: ' Rene\u0301 ' });

      expect(query.searchText).toBe('Ren\u00e9');
      expect(query.search).toBeNull();
    });

    it.each(['a@b', '%_\\', '\u0418\u0432\u0430', '😀😀😀', 'x'.repeat(254)])(
      'accepts %j',
      (search) => {
        expect(parseUserListParams({ search }).query.searchText).toBe(search);
      },
    );

    it.each([
      '',
      '   ',
      ' ab ',
      '😀😀',
      // `e` + U+0301 is 2 code points before NFC, 1 after.
      'e\u0301e\u0301',
      'abc\u0000',
      'ab\u0085c',
      'x'.repeat(255),
    ])('rejects %j', (search) => {
      expect(messagesOf({ search })).toEqual([
        'search must be 3-254 characters after trimming, without control characters',
      ]);
    });

    it.each([
      { searchBy: 'email', q: 'ann' },
      { searchBy: 'email' },
      { q: 'ann' },
      { q: ['ann', 'bob'] },
    ])('rejects it together with %j', (other) => {
      expect(messagesOf({ search: 'ann', ...other })).toContain(
        'search must not be combined with searchBy or q',
      );
    });

    it('rejects a repeated search', () => {
      expect(messagesOf({ search: ['ann', 'bob'] })).toEqual([
        'search must not be repeated',
      ]);
    });

    it('never echoes the value in a message', () => {
      const messages = messagesOf({
        search: 'secret\u0007',
        searchBy: 'email',
      });
      expect(messages.join()).not.toContain('secret');
    });
  });

  describe('created_after and created_before', () => {
    const NAMES = ['created_after', 'created_before'];

    it('keeps microseconds', () => {
      const { query } = parseUserListParams({
        created_after: '2026-01-01T00:00:00.123456Z',
        created_before: '2026-01-01T00:00:00.123457Z',
      });

      expect(query.createdAfter).toBe('2026-01-01T00:00:00.123456Z');
      expect(query.createdBefore).toBe('2026-01-01T00:00:00.123457Z');
    });

    // The date rules themselves are in `utc-date-time.spec.ts`.
    it.each(
      NAMES.flatMap((name) =>
        [
          '',
          '2026-01-01',
          '2026-02-30T00:00:00Z',
          '2026-01-01T00:00:00+03:00',
          '2026-01-01T00:00:00.1234567Z',
        ].map((value) => [name, value]),
      ),
    )('rejects %s=%j', (name, value) => {
      expect(messagesOf({ [name]: value })).toEqual([
        `${name} must be a UTC date-time, e.g. 2026-01-31T00:00:00Z`,
      ]);
    });

    it.each(NAMES)('rejects a repeated %s', (name) => {
      const value = '2026-01-01T00:00:00Z';
      expect(messagesOf({ [name]: [value, value] })).toEqual([
        `${name} must not be repeated`,
      ]);
    });

    it.each([
      ['inverted', '2026-02-01T00:00:00Z', '2026-01-01T00:00:00Z'],
      ['empty', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000Z'],
    ])('rejects an %s period', (_name, created_after, created_before) => {
      expect(messagesOf({ created_after, created_before })).toEqual([
        'created_after must be earlier than created_before',
      ]);
    });

    it('rejects the names of the history filters', () => {
      expect(messagesOf({ createdAtFrom: '2026-01-01T00:00:00Z' })).toEqual([
        'query contains an unknown parameter',
      ]);
    });
  });

  describe('status, sort and order', () => {
    it.each([
      ['status', 'Active'],
      ['status', 'unknown'],
      ['sort', 'email'],
      ['sort', 'created_at'],
      ['order', 'DESC'],
    ])('rejects %s=%s', (name, value) => {
      expect(messagesOf({ [name]: value })).toHaveLength(1);
    });
  });
});

describe('UserListParamsPipe', () => {
  it('delegates to parseUserListParams', () => {
    expect(new UserListParamsPipe().transform({ limit: '5' }).query.limit).toBe(
      5,
    );
  });
});
