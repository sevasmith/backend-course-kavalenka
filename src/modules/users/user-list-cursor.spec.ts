import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHmac } from 'node:crypto';

import { ConfigService } from '@/core/config/config.service';
import { Config } from '@/core/config/config.types';
import { ErrorCode } from '@/core/http/api-error';
import { UserStatus } from './user.types';
import {
  USER_LIST_CURSOR_TTL_MS,
  UserListCursorCodec,
  UserListCursorPosition,
} from './user-list-cursor';
import { UserListCursorKeys } from './user-list-cursor-keys';
import { normalizeUserListQuery, UserListQuery } from './user-list-query';

const k1 = 'a'.repeat(32);
const k2 = 'b'.repeat(32);

const codecWith = (
  activeKid: string,
  ring: Record<string, string>,
): UserListCursorCodec => {
  const values: Partial<Config> = {
    USER_LIST_CURSOR_ACTIVE_KEY_ID: activeKid,
    USER_LIST_CURSOR_HMAC_KEYS: new Map(Object.entries(ring)),
  };
  const config = {
    get: (key: keyof Config) => values[key],
  } as unknown as ConfigService;
  return new UserListCursorCodec(new UserListCursorKeys(config));
};

/**
 * A ready key ring whose key is not a Buffer, so `createHmac` throws a
 * plain `TypeError`: stands in for any failure inside `node:crypto`.
 */
const brokenHmacCodec = (): UserListCursorCodec => {
  const notAKey = {} as Buffer;
  const keys = {
    isReady: () => true,
    activeKey: () => ({ kid: 'k1', key: notAKey }),
    keyFor: () => notAKey,
  } as unknown as UserListCursorKeys;
  return new UserListCursorCodec(keys);
};

const issuedAt = new Date('2026-12-07T10:00:00.000Z');
const later = (ms: number): Date => new Date(issuedAt.getTime() + ms);

const query: UserListQuery = normalizeUserListQuery({
  searchBy: 'email',
  q: 'ann',
  status: UserStatus.ACTIVE,
});
const position: UserListCursorPosition = {
  lastSortValue: '2026-12-01T08:30:15.123456Z',
  lastTieBreaker: '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b',
};
const snapshotAt = '2026-12-07T09:59:59.987654Z';

/** Splits a cursor and gives its payload as an object. */
const payloadOf = (cursor: string): Record<string, unknown> =>
  JSON.parse(
    Buffer.from(cursor.split('.')[0], 'base64url').toString('utf8'),
  ) as Record<string, unknown>;

/** A cursor with any payload, correctly signed with `key`. */
const forge = (payload: object, key = k1): string => {
  const segment = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', key)
    .update('users-list-cursor:')
    .update(segment)
    .digest('base64url');
  return `${segment}.${signature}`;
};

const expectInvalid = (fn: () => unknown): void => {
  let error: unknown;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(BadRequestException);
  expect((error as BadRequestException).getResponse()).toMatchObject({
    code: ErrorCode.INVALID_CURSOR,
  });
};

describe('UserListCursorCodec', () => {
  const codec = codecWith('k1', { k1 });
  const traversal = codec.startTraversal(snapshotAt, issuedAt);
  const cursor = codec.encode(query, traversal, position);

  describe('startTraversal', () => {
    it('sets a 15-minute lifetime from now', () => {
      expect(traversal).toEqual({
        snapshotAt,
        issuedAt: '2026-12-07T10:00:00.000Z',
        expiresAt: '2026-12-07T10:15:00.000Z',
      });
    });
  });

  describe('encode', () => {
    it('gives payload.signature in base64url', () => {
      expect(cursor).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    });

    it('writes the fields in canonical order and no PII', () => {
      const payload = payloadOf(cursor);

      expect(Object.keys(payload)).toEqual([
        'v',
        'kid',
        'sort',
        'order',
        'snapshotAt',
        'lastSortValue',
        'lastTieBreaker',
        'queryTag',
        'issuedAt',
        'expiresAt',
      ]);
      expect(payload).toMatchObject({ v: 1, kid: 'k1', sort: 'createdAt' });
      const raw = JSON.stringify(payload);
      expect(raw).not.toContain('ann');
      expect(raw).not.toContain('active');
    });

    it('is 503 when the key ring is not ready', () => {
      expect(() =>
        codecWith('k9', { k1 }).encode(query, traversal, position),
      ).toThrow(ServiceUnavailableException);
    });

    it('is 503, not 500, when the HMAC itself fails', () => {
      expect(() =>
        brokenHmacCodec().encode(query, traversal, position),
      ).toThrow(ServiceUnavailableException);
    });
  });

  describe('decode', () => {
    it('gives back the traversal and position, microseconds included', () => {
      expect(codec.decode(cursor, query, later(1000))).toEqual({
        sort: 'createdAt',
        order: 'desc',
        ...traversal,
        ...position,
      });
    });

    it('accepts a cursor for the same query sent in another form', () => {
      const same = normalizeUserListQuery({
        limit: 20,
        searchBy: 'email',
        q: ' ANN ',
        status: UserStatus.ACTIVE,
        sort: 'createdAt',
        order: 'desc',
      });
      expect(() => codec.decode(cursor, same, later(1000))).not.toThrow();
    });

    it('accepts a cursor signed with an older key still in the ring', () => {
      const rotated = codecWith('k2', { k1, k2 });
      expect(() => rotated.decode(cursor, query, later(1000))).not.toThrow();
    });

    it('signs the next cursor with the new active key after rotation', () => {
      const rotated = codecWith('k2', { k1, k2 });
      const next = rotated.encode(query, traversal, position);

      expect(payloadOf(next).kid).toBe('k2');
      expect(() => rotated.decode(next, query, later(1000))).not.toThrow();
    });

    it('is 503 when the key ring is not ready', () => {
      expect(() =>
        codecWith('k9', { k1 }).decode(cursor, query, later(1000)),
      ).toThrow(ServiceUnavailableException);
    });

    it('is 503, not 500, when the HMAC itself fails', () => {
      expect(() =>
        brokenHmacCodec().decode(cursor, query, later(1000)),
      ).toThrow(ServiceUnavailableException);
    });

    describe('rejects with 400 invalid_cursor', () => {
      const valid = payloadOf(cursor);
      const now = later(1000);

      it.each([
        ['an empty string', ''],
        ['no dot', cursor.replace('.', '')],
        ['three parts', `${cursor}.x`],
        ['a non-base64url payload', `a+b/.${cursor.split('.')[1]}`],
        [
          'a non-canonical base64url payload',
          `${cursor.split('.')[0]}x.${cursor.split('.')[1]}`,
        ],
        ['a short signature', `${cursor.split('.')[0]}.abc`],
        ['a huge string', 'a'.repeat(5000)],
      ])('%s', (_name, value) => {
        expectInvalid(() => codec.decode(value, query, now));
      });

      it('a changed payload byte', () => {
        // A moved position, kept with the original signature.
        const signature = cursor.split('.')[1];
        const tampered = Buffer.from(
          JSON.stringify({ ...valid, lastSortValue: '2020-01-01T00:00:00Z' }),
        ).toString('base64url');
        expectInvalid(() =>
          codec.decode(`${tampered}.${signature}`, query, now),
        );
      });

      it('a changed signature', () => {
        const [segment, signature] = cursor.split('.');
        const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
        expectInvalid(() => codec.decode(`${segment}.${flipped}`, query, now));
      });

      it('a signature made with an unknown key', () => {
        expectInvalid(() => codec.decode(forge(valid, k2), query, now));
      });

      it('an unknown kid', () => {
        expectInvalid(() =>
          codec.decode(forge({ ...valid, kid: 'k9' }), query, now),
        );
      });

      it('payload that is not JSON', () => {
        const segment = Buffer.from('not json').toString('base64url');
        const signed = forge({}).split('.')[1];
        expectInvalid(() => codec.decode(`${segment}.${signed}`, query, now));
      });

      it.each<[string, Record<string, unknown>]>([
        ['an unknown version', { v: 2 }],
        ['an unknown sort', { sort: 'email' }],
        ['an unknown order', { order: 'up' }],
        [
          'a snapshotAt that is not RFC 3339 UTC',
          { snapshotAt: '2026-12-07 09:59:59' },
        ],
        [
          'a timestamp with a non-UTC offset',
          { snapshotAt: '2026-12-07T09:59:59+01:00' },
        ],
        ['a lastSortValue that is not a timestamp', { lastSortValue: 'x' }],
        [
          'a lastTieBreaker that is not a uuid',
          { lastTieBreaker: "1' OR 1=1" },
        ],
        [
          'an id position with createdAt sort',
          {
            lastSortValue: position.lastTieBreaker,
            lastTieBreaker: position.lastSortValue,
          },
        ],
        ['a bad queryTag', { queryTag: 'x' }],
      ])('%s', (_name, change) => {
        expectInvalid(() =>
          codec.decode(forge({ ...valid, ...change }), query, now),
        );
      });

      it.each<[string, Record<string, unknown>]>([
        ['a version sent as a string', { v: '1' }],
        ['a kid that is not a string', { kid: 1 }],
        [
          'a calendar-invalid timestamp',
          { snapshotAt: '2026-13-45T00:00:00Z' },
        ],
      ])('%s', (_name, change) => {
        expectInvalid(() =>
          codec.decode(forge({ ...valid, ...change }), query, now),
        );
      });

      it.each([
        ['a JSON null', null],
        ['a JSON array', [valid]],
        ['a JSON string', 'cursor'],
      ])('a payload that is %s', (_name, payload) => {
        const segment = Buffer.from(JSON.stringify(payload)).toString(
          'base64url',
        );
        const signature = createHmac('sha256', k1)
          .update('users-list-cursor:')
          .update(segment)
          .digest('base64url');
        expectInvalid(() =>
          codec.decode(`${segment}.${signature}`, query, now),
        );
      });

      it('a missing field', () => {
        const rest = { ...valid };
        delete rest.expiresAt;
        expectInvalid(() => codec.decode(forge(rest), query, now));
      });

      it('a kid switched to another key of the ring', () => {
        // Signed with k1 but claims k2: the k2 signature can't match.
        const both = codecWith('k1', { k1, k2 });
        expectInvalid(() =>
          both.decode(forge({ ...valid, kid: 'k2' }, k1), query, now),
        );
      });

      it('a signature made with the queryTag prefix', () => {
        // Domain separation: an HMAC for one purpose can't pass for the other.
        const segment = cursor.split('.')[0];
        const signature = createHmac('sha256', k1)
          .update('users-list-query:')
          .update(segment)
          .digest('base64url');
        expectInvalid(() =>
          codec.decode(`${segment}.${signature}`, query, now),
        );
      });

      it('a lifetime shorter than 15 minutes', () => {
        const shorter = forge({
          ...valid,
          expiresAt: later(USER_LIST_CURSOR_TTL_MS - 60_000).toISOString(),
        });
        expectInvalid(() => codec.decode(shorter, query, now));
      });

      it('a queryTag of another query, with the same sort and order', () => {
        const other = codec.encode(
          { ...query, status: UserStatus.BLOCKED },
          traversal,
          position,
        );
        expectInvalid(() =>
          codec.decode(
            forge({ ...valid, queryTag: payloadOf(other).queryTag }),
            query,
            now,
          ),
        );
      });

      it('the same body for every reason, with no details', () => {
        const bodyOf = (fn: () => unknown): unknown => {
          try {
            fn();
          } catch (error) {
            return (error as BadRequestException).getResponse();
          }
          return undefined;
        };
        const bodies = [
          bodyOf(() => codec.decode('a+b/.x', query, now)),
          bodyOf(() => codec.decode(forge({ ...valid, v: 2 }), query, now)),
          bodyOf(() =>
            codec.decode(forge({ ...valid, kid: 'k9' }), query, now),
          ),
          bodyOf(() => codec.decode(forge(valid, k2), query, now)),
          bodyOf(() => codec.decode(cursor, query, later(-31_000))),
          bodyOf(() =>
            codec.decode(cursor, query, later(USER_LIST_CURSOR_TTL_MS)),
          ),
          bodyOf(() =>
            codec.decode(forge({ ...valid, lastSortValue: 'x' }), query, now),
          ),
          bodyOf(() => codec.decode(cursor, { ...query, limit: 50 }, now)),
        ];

        expect(bodies[0]).toMatchObject({ code: ErrorCode.INVALID_CURSOR });
        for (const body of bodies) {
          expect(body).toEqual(bodies[0]);
        }
      });

      it('an extra field', () => {
        expectInvalid(() =>
          codec.decode(forge({ ...valid, admin: true }), query, now),
        );
      });

      it('fields in another order', () => {
        const { v, ...rest } = valid;
        expectInvalid(() => codec.decode(forge({ ...rest, v }), query, now));
      });

      it('an issuedAt more than 30 s in the future', () => {
        expectInvalid(() => codec.decode(cursor, query, later(-31_000)));
      });

      it('a lifetime other than 15 minutes', () => {
        const longer = forge({
          ...valid,
          expiresAt: later(USER_LIST_CURSOR_TTL_MS + 60_000).toISOString(),
        });
        expectInvalid(() => codec.decode(longer, query, now));
      });

      it('an expired cursor', () => {
        expectInvalid(() =>
          codec.decode(cursor, query, later(USER_LIST_CURSOR_TTL_MS)),
        );
      });

      it.each<[string, Partial<UserListQuery>]>([
        ['limit', { limit: 50 }],
        ['search', { search: { by: 'email', q: 'bob' } }],
        ['status', { status: UserStatus.BLOCKED }],
        ['sort', { sort: 'id' }],
        ['order', { order: 'asc' }],
        ['searchText', { searchText: 'bob' }],
        ['createdAfter', { createdAfter: '2026-01-01T00:00:00.000000Z' }],
        ['createdBefore', { createdBefore: '2026-01-01T00:00:00.000000Z' }],
      ])('a query with another %s', (_field, change) => {
        expectInvalid(() => codec.decode(cursor, { ...query, ...change }, now));
      });
    });

    it('accepts an issuedAt up to 30 s in the future (clock skew)', () => {
      expect(() => codec.decode(cursor, query, later(-30_000))).not.toThrow();
    });

    it('accepts the last moment before expiry', () => {
      expect(() =>
        codec.decode(cursor, query, later(USER_LIST_CURSOR_TTL_MS - 1)),
      ).not.toThrow();
    });

    it('accepts an id sort with (id, createdAt)', () => {
      const byId = { ...query, sort: 'id' as const };
      const next = codec.encode(byId, traversal, {
        lastSortValue: position.lastTieBreaker,
        lastTieBreaker: position.lastSortValue,
      });
      expect(codec.decode(next, byId, later(1000)).sort).toBe('id');
    });
  });
});
