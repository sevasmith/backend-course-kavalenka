import { normalizeUserListQuery, UserListQueryInput } from './user-list-query';
import { buildUserListSql, likePrefix, likeSubstring } from './user-list-sql';
import { UserStatus } from './user.types';

const SNAPSHOT = '2026-12-08T10:00:00.123456Z';
const ID = '6f1c2a4e-1111-4222-8333-944455556666';
const CREATED = '2026-12-01T09:00:00.000001Z';

const build = (
  input: UserListQueryInput,
  position: { lastSortValue: string; lastTieBreaker: string } | null = null,
) => buildUserListSql(normalizeUserListQuery(input), SNAPSHOT, position);

describe('likePrefix', () => {
  it('escapes the LIKE wildcards and the escape character', () => {
    expect(likePrefix('a%b_c\\d')).toBe('a\\%b\\_c\\\\d%');
  });

  it('adds a trailing % to a plain value', () => {
    expect(likePrefix('ann')).toBe('ann%');
  });
});

describe('likeSubstring', () => {
  it('escapes the wildcards and adds % on both sides', () => {
    expect(likeSubstring('a%b_c\\d')).toBe('%a\\%b\\_c\\\\d%');
  });
});

describe('buildUserListSql', () => {
  it('builds the first page: snapshot boundary, default order, limit + 1', () => {
    const { sql, params } = build({});

    expect(sql).toContain('WHERE u.created_at < $1::timestamptz');
    expect(sql).toContain('ORDER BY u.created_at DESC, u.id DESC');
    expect(sql).toContain('LIMIT $2');
    expect(params).toEqual([SNAPSHOT, 21]);
  });

  it('selects only the safe-profile columns', () => {
    const { sql } = build({});
    const select = sql.slice(0, sql.indexOf('FROM'));

    for (const column of [
      'u.id',
      'u.email',
      'u.display_name',
      'u.photo_key',
      'u.status',
      'u.created_at',
      'u.updated_at',
    ]) {
      expect(select).toContain(column);
    }
    expect(select).not.toContain('password_hash');
    expect(select).not.toContain('*');
  });

  it.each([
    [
      'createdAt',
      'desc',
      '(u.created_at, u.id) < ($2::timestamptz, $3::uuid)',
      'u.created_at DESC, u.id DESC',
    ],
    [
      'createdAt',
      'asc',
      '(u.created_at, u.id) > ($2::timestamptz, $3::uuid)',
      'u.created_at ASC, u.id ASC',
    ],
    [
      'id',
      'desc',
      '(u.id, u.created_at) < ($2::uuid, $3::timestamptz)',
      'u.id DESC, u.created_at DESC',
    ],
    [
      'id',
      'asc',
      '(u.id, u.created_at) > ($2::uuid, $3::timestamptz)',
      'u.id ASC, u.created_at ASC',
    ],
  ] as const)(
    'continues after the cursor for sort=%s order=%s',
    (sort, order, tuple, orderBy) => {
      const position =
        sort === 'createdAt'
          ? { lastSortValue: CREATED, lastTieBreaker: ID }
          : { lastSortValue: ID, lastTieBreaker: CREATED };

      const { sql, params } = build({ sort, order }, position);

      expect(sql).toContain('u.created_at < $1::timestamptz');
      expect(sql).toContain(tuple);
      expect(sql).toContain(`ORDER BY ${orderBy}`);
      expect(params).toEqual([
        SNAPSHOT,
        position.lastSortValue,
        position.lastTieBreaker,
        21,
      ]);
    },
  );

  it.each([
    ['createdAt', 'desc', 'u.created_at DESC, u.id DESC'],
    ['createdAt', 'asc', 'u.created_at ASC, u.id ASC'],
    ['id', 'desc', 'u.id DESC, u.created_at DESC'],
    ['id', 'asc', 'u.id ASC, u.created_at ASC'],
  ] as const)(
    'starts the first page with no tuple comparison for sort=%s order=%s',
    (sort, order, orderBy) => {
      const { sql, params } = build({ sort, order });

      expect(sql).not.toMatch(
        /\(u\.(created_at|id), u\.(id|created_at)\) [<>]/,
      );
      expect(sql).toContain(`ORDER BY ${orderBy}`);
      expect(params).toEqual([SNAPSHOT, 21]);
    },
  );

  it.each(Object.values(UserStatus))(
    'passes status=%s as a parameter',
    (status) => {
      const { sql, params } = build({ status });

      expect(sql).toContain('u.status = $2');
      expect(sql).not.toContain(`'${status}'`);
      expect(params).toEqual([SNAPSHOT, status, 21]);
    },
  );

  it('filters by status as a parameter', () => {
    const { sql, params } = build({ status: UserStatus.BLOCKED, limit: 5 });

    expect(sql).toContain('u.status = $2');
    expect(params).toEqual([SNAPSHOT, 'blocked', 6]);
  });

  it('searches an exact id', () => {
    const { sql, params } = build({ searchBy: 'id', q: ID });

    expect(sql).toContain('u.id = $2::uuid');
    expect(params).toEqual([SNAPSHOT, ID, 21]);
  });

  it('searches an email prefix literally', () => {
    const { sql, params } = build({ searchBy: 'email', q: 'Ann_%' });

    expect(sql).toContain(`u.email LIKE $2 ESCAPE '\\'`);
    expect(params).toEqual([SNAPSHOT, 'ann\\_\\%%', 21]);
  });

  it('searches a displayName prefix with the index expression', () => {
    const { sql, params } = build({ searchBy: 'displayName', q: ' Zoë ' });

    expect(sql).toContain('u.display_name IS NOT NULL');
    expect(sql).toContain(
      `lower(normalize(u.display_name, NFC)) LIKE lower($2) ESCAPE '\\'`,
    );
    expect(params).toEqual([SNAPSHOT, 'Zoë%', 21]);
  });

  it('searches a displayName prefix literally, escaping %, _ and \\', () => {
    const { params } = build({ searchBy: 'displayName', q: 'a%b_c\\d' });

    expect(params).toEqual([SNAPSHOT, 'a\\%b\\_c\\\\d%', 21]);
  });

  it.each([
    ['id', ID],
    ['email', "x'); drop table users; --"],
    ['displayName', "x'); DROP TABLE users; --"],
  ] as const)('never puts a %s search value into the SQL text', (by, q) => {
    const { sql } = build({ searchBy: by, q });

    expect(sql).not.toContain(q);
    expect(sql.toLowerCase()).not.toContain('drop');
  });

  it('searches a literal substring of email or displayName', () => {
    const { sql, params } = build({ searchText: ' Zo%ë ' });

    expect(sql).toContain(
      `(u.email LIKE lower($2) ESCAPE '\\' OR lower(normalize(u.display_name, NFC)) LIKE lower($2) ESCAPE '\\')`,
    );
    expect(params).toEqual([SNAPSHOT, '%Zo\\%ë%', 21]);
  });

  it('filters by a half-open period, down to the microsecond', () => {
    const { sql, params } = build({
      createdAfter: '2026-01-01T00:00:00.000001Z',
      createdBefore: '2026-02-01T00:00:00.000002Z',
    });

    expect(sql).toContain('u.created_at >= $2::timestamptz');
    expect(sql).toContain('u.created_at < $3::timestamptz');
    expect(params).toEqual([
      SNAPSHOT,
      '2026-01-01T00:00:00.000001Z',
      '2026-02-01T00:00:00.000002Z',
      21,
    ]);
  });

  it('never puts input into the SQL text', () => {
    const { sql } = build(
      {
        searchBy: 'email',
        q: "x'); DROP TABLE users; --",
        status: UserStatus.ACTIVE,
      },
      { lastSortValue: "'; --", lastTieBreaker: ID },
    );

    expect(sql).not.toContain('DROP');
    expect(sql).not.toContain("'; --");
    expect(sql).not.toContain(ID);
    expect(sql).not.toContain(SNAPSHOT);
  });

  it('never puts a search text into the SQL text', () => {
    const { sql } = build({ searchText: "x'); DROP TABLE users; --" });

    expect(sql.toLowerCase()).not.toContain('drop');
  });

  it('joins the search text and the period to the other conditions with AND', () => {
    const { sql, params } = build(
      {
        status: UserStatus.ACTIVE,
        searchText: 'ann',
        createdAfter: '2026-01-01T00:00:00.000000Z',
        createdBefore: '2026-02-01T00:00:00.000000Z',
      },
      { lastSortValue: CREATED, lastTieBreaker: ID },
    );

    expect(sql.slice(sql.indexOf('WHERE'), sql.indexOf('ORDER BY')))
      .toBe(`WHERE u.created_at < $1::timestamptz
  AND (u.created_at, u.id) < ($2::timestamptz, $3::uuid)
  AND u.status = $4
  AND (u.email LIKE lower($5) ESCAPE '\\' OR lower(normalize(u.display_name, NFC)) LIKE lower($5) ESCAPE '\\')
  AND u.created_at >= $6::timestamptz
  AND u.created_at < $7::timestamptz
`);
    expect(params).toHaveLength(8);
  });

  it('combines every condition with numbered parameters', () => {
    const { sql, params } = build(
      {
        sort: 'id',
        order: 'asc',
        status: UserStatus.ACTIVE,
        searchBy: 'email',
        q: 'ann',
        limit: 10,
      },
      { lastSortValue: ID, lastTieBreaker: CREATED },
    );

    expect(sql).toContain('u.status = $4');
    expect(sql).toContain('u.email LIKE $5');
    expect(sql).toContain('LIMIT $6');
    expect(params).toEqual([SNAPSHOT, ID, CREATED, 'active', 'ann%', 11]);
  });
});
