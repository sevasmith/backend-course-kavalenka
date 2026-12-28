import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHmac } from 'node:crypto';

import { ConfigService } from '@/core/config/config.service';
import { Config } from '@/core/config/config.types';
import { ErrorCode } from '@/core/http/api-error';
import {
  HISTORY_CURSOR_TTL_MS,
  TransformationHistoryCursorCodec,
  TransformationHistoryCursorInvalidError,
  TransformationHistoryCursorPosition,
  TransformationHistoryCursorUnavailableError,
} from './transformation-history-cursor';
import { TransformationHistoryCursorKeys } from './transformation-history-cursor-keys';
import {
  normalizeTransformationHistoryQuery,
  TransformationHistoryQuery,
} from './transformation-history-query';

const h1 = 'a'.repeat(32);
const h2 = 'b'.repeat(32);

const codecWith = (
  activeKid: string,
  ring: Record<string, string>,
): TransformationHistoryCursorCodec => {
  const values: Partial<Config> = {
    TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID: activeKid,
    TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS: new Map(Object.entries(ring)),
  };
  const config = {
    get: (key: keyof Config) => values[key],
  } as unknown as ConfigService;
  return new TransformationHistoryCursorCodec(
    new TransformationHistoryCursorKeys(config),
  );
};

/**
 * A ready key ring whose key is not a Buffer, so `createHmac` throws a
 * plain `TypeError`: stands in for any failure inside `node:crypto`.
 */
const brokenHmacCodec = (): TransformationHistoryCursorCodec => {
  const notAKey = {} as Buffer;
  const keys = {
    isReady: () => true,
    activeKey: () => ({ kid: 'h1', key: notAKey }),
    keyFor: () => notAKey,
  } as unknown as TransformationHistoryCursorKeys;
  return new TransformationHistoryCursorCodec(keys);
};

const issuedAt = new Date('2026-12-07T10:00:00.000Z');
const later = (ms: number): Date => new Date(issuedAt.getTime() + ms);

const query: TransformationHistoryQuery = normalizeTransformationHistoryQuery({
  limit: 10,
  type: 'file',
  sourceFormat: 'csv',
  createdAtFrom: '2026-12-01T00:00:00.000000Z',
});
const position: TransformationHistoryCursorPosition = {
  lastCreatedAt: '2026-12-05T08:30:15.123456Z',
  lastId: '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b',
};
const snapshotAt = '2026-12-07T09:59:59.987654Z';

/** Gives a cursor's payload as an object. */
const payloadOf = (cursor: string): Record<string, unknown> =>
  JSON.parse(
    Buffer.from(cursor.split('.')[0], 'base64url').toString('utf8'),
  ) as Record<string, unknown>;

/** A cursor with any payload, correctly signed with `key`. */
const forge = (
  payload: object,
  key = h1,
  domain = 'transformations-history-cursor',
): string => {
  const segment = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', key)
    .update(`${domain}:`)
    .update(segment)
    .digest('base64url');
  return `${segment}.${signature}`;
};

/** The error `fn` throws. */
const errorOf = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected an error');
};

const expectInvalid = (fn: () => unknown): void => {
  const error = errorOf(fn);
  // The class is what the audit log knows a bad cursor by.
  expect(error).toBeInstanceOf(TransformationHistoryCursorInvalidError);
  expect((error as BadRequestException).getResponse()).toMatchObject({
    code: ErrorCode.BAD_REQUEST,
  });
};

const expectUnavailable = (fn: () => unknown, reason: string): void => {
  const error = errorOf(fn);
  expect(error).toBeInstanceOf(ServiceUnavailableException);
  expect((error as TransformationHistoryCursorUnavailableError).reason).toBe(
    reason,
  );
  expect((error as ServiceUnavailableException).getResponse()).toMatchObject({
    code: ErrorCode.SERVICE_UNAVAILABLE,
  });
};

describe('TransformationHistoryCursorCodec', () => {
  const codec = codecWith('h1', { h1, h2 });
  const traversal = codec.startTraversal(snapshotAt, issuedAt);
  const cursor = codec.encode(query, traversal, position);

  describe('startTraversal', () => {
    it('keeps snapshotAt and sets a 15-minute lifetime from now', () => {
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

    it('writes the fields in canonical order, missing filters as null', () => {
      expect(payloadOf(cursor)).toEqual({
        v: 1,
        kid: 'h1',
        snapshotAt,
        lastCreatedAt: position.lastCreatedAt,
        lastId: position.lastId,
        query: [
          10,
          'file',
          'csv',
          null,
          null,
          '2026-12-01T00:00:00.000000Z',
          null,
        ],
        issuedAt: traversal.issuedAt,
        expiresAt: traversal.expiresAt,
      });
      expect(Object.keys(payloadOf(cursor))).toEqual([
        'v',
        'kid',
        'snapshotAt',
        'lastCreatedAt',
        'lastId',
        'query',
        'issuedAt',
        'expiresAt',
      ]);
    });

    it('is 503 when the key ring is not ready', () => {
      expectUnavailable(
        () => codecWith('h9', { h1 }).encode(query, traversal, position),
        'cursor_key',
      );
    });

    it('is 503, not 500, when the HMAC itself fails', () => {
      expectUnavailable(
        () => brokenHmacCodec().encode(query, traversal, position),
        'hmac',
      );
    });
  });

  describe('decode', () => {
    const now = later(1000);

    it('gives back the traversal and position, microseconds included', () => {
      expect(codec.decode(cursor, query, now)).toEqual({
        ...traversal,
        ...position,
      });
    });

    it('accepts a cursor signed with an older key still in the ring', () => {
      const rotated = codecWith('h2', { h1, h2 });

      expect(rotated.decode(cursor, query, now).lastId).toBe(position.lastId);
    });

    it('signs the next cursor with the new active key after rotation', () => {
      const rotated = codecWith('h2', { h1, h2 });
      const next = rotated.encode(query, traversal, position);

      expect(payloadOf(next).kid).toBe('h2');
      expect(rotated.decode(next, query, now).lastId).toBe(position.lastId);
    });

    it('accepts an issuedAt up to 30 s in the future (clock skew)', () => {
      expect(() => codec.decode(cursor, query, later(-30_000))).not.toThrow();
    });

    it('accepts the last moment before expiry', () => {
      expect(() =>
        codec.decode(cursor, query, later(HISTORY_CURSOR_TTL_MS - 1)),
      ).not.toThrow();
    });

    it('is 503 when the key ring is not ready', () => {
      expectUnavailable(
        () => codecWith('h9', { h1 }).decode(cursor, query, now),
        'cursor_key',
      );
    });

    it('is 503, not 500, when the HMAC itself fails', () => {
      expectUnavailable(
        () => brokenHmacCodec().decode(cursor, query, now),
        'hmac',
      );
    });

    describe('rejects with 400 bad_request', () => {
      const valid = payloadOf(cursor);
      const [segment, signature] = cursor.split('.');

      it.each([
        ['an empty string', ''],
        ['no dot', cursor.replace('.', '')],
        ['three parts', `${cursor}.x`],
        ['a non-base64url payload', `a+b/.${signature}`],
        ['a non-canonical base64url payload', `${segment}x.${signature}`],
        ['a short signature', `${segment}.abc`],
        ['a huge string', 'a'.repeat(5000)],
      ])('%s', (_name, value) => {
        expectInvalid(() => codec.decode(value, query, now));
      });

      it('a changed payload with the original signature', () => {
        const tampered = Buffer.from(
          JSON.stringify({
            ...valid,
            lastId: position.lastId.replace('3', '4'),
          }),
        ).toString('base64url');

        expectInvalid(() =>
          codec.decode(`${tampered}.${signature}`, query, now),
        );
      });

      it('a changed signature', () => {
        const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);

        expectInvalid(() => codec.decode(`${segment}.${flipped}`, query, now));
      });

      it('a signature made with a key not in the ring', () => {
        expectInvalid(() =>
          codec.decode(forge(valid, 'c'.repeat(32)), query, now),
        );
      });

      it('an unknown kid', () => {
        expectInvalid(() =>
          codec.decode(forge({ ...valid, kid: 'h9' }), query, now),
        );
      });

      it('a kid switched to another key of the ring', () => {
        // Signed with h1 but naming h2: verified with h2, so it fails.
        expectInvalid(() =>
          codec.decode(forge({ ...valid, kid: 'h2' }), query, now),
        );
      });

      it('a user-list cursor (another signature domain)', () => {
        expectInvalid(() =>
          codec.decode(forge(valid, h1, 'users-list-cursor'), query, now),
        );
      });

      it('payload that is not JSON', () => {
        const notJson = Buffer.from('not json').toString('base64url');

        expectInvalid(() =>
          codec.decode(`${notJson}.${signature}`, query, now),
        );
      });

      it.each<[string, Record<string, unknown>]>([
        ['an unknown version', { v: 2 }],
        ['version 0', { v: 0 }],
        ['a version as a string', { v: '1' }],
        ['no version', { v: null }],
        ['a kid that is not a string', { kid: 1 }],
        [
          'a snapshotAt without microseconds',
          { snapshotAt: '2026-12-07T09:59:59Z' },
        ],
        [
          'a snapshotAt with an offset',
          { snapshotAt: '2026-12-07T09:59:59.000000+01:00' },
        ],
        ['a lastCreatedAt that is not a timestamp', { lastCreatedAt: 'x' }],
        [
          'a lastCreatedAt on a day that does not exist',
          { lastCreatedAt: '2026-02-30T00:00:00.000000Z' },
        ],
        ['a lastId that is not a uuid', { lastId: 'not-a-uuid' }],
        ['an upper-case lastId', { lastId: position.lastId.toUpperCase() }],
        ['a query that is not an array', { query: 'file' }],
        ['an issuedAt that is not a time', { issuedAt: 'x' }],
        ['an expiresAt that is not a time', { expiresAt: 'x' }],
      ])('%s', (_name, change) => {
        expectInvalid(() =>
          codec.decode(forge({ ...valid, ...change }), query, now),
        );
      });

      it('a missing field', () => {
        const rest = { ...valid };
        delete rest.lastId;

        expectInvalid(() => codec.decode(forge(rest), query, now));
      });

      it('an extra field', () => {
        expectInvalid(() =>
          codec.decode(forge({ ...valid, userId: 'x' }), query, now),
        );
      });

      it('fields in another order', () => {
        const { v, ...rest } = valid;

        expectInvalid(() => codec.decode(forge({ ...rest, v }), query, now));
      });

      it('an issuedAt more than 30 s in the future', () => {
        expectInvalid(() => codec.decode(cursor, query, later(-30_001)));
      });

      it('a lifetime other than 15 minutes', () => {
        const longer = {
          ...valid,
          expiresAt: later(HISTORY_CURSOR_TTL_MS * 4).toISOString(),
        };

        expectInvalid(() => codec.decode(forge(longer), query, now));
      });

      it('an expired cursor', () => {
        expectInvalid(() =>
          codec.decode(cursor, query, later(HISTORY_CURSOR_TTL_MS)),
        );
      });

      it.each<[string, Partial<TransformationHistoryQuery>]>([
        ['another limit', { limit: 20 }],
        ['another type', { type: 'image' }],
        ['another source format', { sourceFormat: 'json' }],
        ['a target format added', { targetFormat: 'json' }],
        ['a status added', { status: 'success' }],
        ['a from date removed', { createdAtFrom: null }],
        ['a to date added', { createdAtTo: '2026-12-31T00:00:00.000000Z' }],
      ])('a cursor sent with %s', (_name, change) => {
        expectInvalid(() => codec.decode(cursor, { ...query, ...change }, now));
      });

      // The other side of the mismatch: the current query is the same, but
      // the signed set in the payload is not exactly its canonical form.
      it.each<[string, unknown[]]>([
        [
          'a limit as a string',
          [
            '10',
            'file',
            'csv',
            null,
            null,
            '2026-12-01T00:00:00.000000Z',
            null,
          ],
        ],
        [
          'a missing filter left out instead of null',
          [10, 'file', 'csv', null, null, '2026-12-01T00:00:00.000000Z'],
        ],
        [
          'an extra element',
          [
            10,
            'file',
            'csv',
            null,
            null,
            '2026-12-01T00:00:00.000000Z',
            null,
            null,
          ],
        ],
        [
          'a date in another form',
          [10, 'file', 'csv', null, null, '2026-12-01T00:00:00Z', null],
        ],
        [
          'filters in another order',
          [10, 'csv', 'file', null, null, '2026-12-01T00:00:00.000000Z', null],
        ],
      ])('a signed set with %s', (_name, signedQuery) => {
        expectInvalid(() =>
          codec.decode(forge({ ...valid, query: signedQuery }), query, now),
        );
      });

      it('the same body for every reason, with no details', () => {
        const bodyOf = (fn: () => unknown): unknown =>
          (errorOf(fn) as BadRequestException).getResponse();
        const bodies = [
          bodyOf(() => codec.decode('a+b/.x', query, now)),
          bodyOf(() => codec.decode(forge({ ...valid, v: 2 }), query, now)),
          bodyOf(() =>
            codec.decode(forge({ ...valid, kid: 'h9' }), query, now),
          ),
          bodyOf(() => codec.decode(forge(valid, 'c'.repeat(32)), query, now)),
          bodyOf(() =>
            codec.decode(cursor, query, later(HISTORY_CURSOR_TTL_MS)),
          ),
          bodyOf(() => codec.decode(cursor, { ...query, limit: 50 }, now)),
        ];

        expect(bodies[0]).toMatchObject({ code: ErrorCode.BAD_REQUEST });
        for (const body of bodies) {
          expect(body).toEqual(bodies[0]);
        }
      });
    });
  });
});
