import { UserStatus } from './user.types';
import {
  normalizeUserListQuery,
  UserListQueryInput,
  userListQueryTag,
} from './user-list-query';

const key = Buffer.from('k'.repeat(32));
const otherKey = Buffer.from('o'.repeat(32));

const tagOf = (input: UserListQueryInput, withKey = key): string =>
  userListQueryTag(normalizeUserListQuery(input), withKey);

describe('normalizeUserListQuery', () => {
  it('fills in the defaults', () => {
    expect(normalizeUserListQuery({})).toEqual({
      limit: 20,
      search: null,
      status: null,
      sort: 'createdAt',
      order: 'desc',
    });
  });

  it('trims and lowercases an email search', () => {
    expect(
      normalizeUserListQuery({ searchBy: 'email', q: '  Ann@Example.COM ' })
        .search,
    ).toEqual({ by: 'email', q: 'ann@example.com' });
  });

  it('trims and applies NFC to a displayName search, keeping case', () => {
    const decomposed = 'Renée';
    expect(
      normalizeUserListQuery({
        searchBy: 'displayName',
        q: `\u0085 ${decomposed} `,
      }).search,
    ).toEqual({ by: 'displayName', q: 'Renée' });
  });

  it('keeps an id search as sent', () => {
    expect(
      normalizeUserListQuery({ searchBy: 'id', q: 'AbC-1' }).search,
    ).toEqual({ by: 'id', q: 'AbC-1' });
  });
});

describe('userListQueryTag', () => {
  it('is the same for the same query', () => {
    expect(tagOf({ status: UserStatus.ACTIVE })).toBe(
      tagOf({ status: UserStatus.ACTIVE }),
    );
  });

  it('is the same for the defaults sent explicitly or left out', () => {
    expect(tagOf({})).toBe(
      tagOf({ limit: 20, sort: 'createdAt', order: 'desc' }),
    );
  });

  it('is the same for queries equal after normalization', () => {
    expect(tagOf({ searchBy: 'displayName', q: ' Ann ' })).toBe(
      tagOf({ searchBy: 'displayName', q: 'Ann' }),
    );
    expect(tagOf({ searchBy: 'email', q: 'ANN@x.io' })).toBe(
      tagOf({ searchBy: 'email', q: 'ann@x.io' }),
    );
  });

  it.each<[string, UserListQueryInput]>([
    ['limit', { limit: 21 }],
    ['searchBy', { searchBy: 'displayName', q: 'ann' }],
    ['q', { searchBy: 'email', q: 'anb' }],
    ['status', { status: UserStatus.BLOCKED }],
    ['sort', { sort: 'id' }],
    ['order', { order: 'asc' }],
  ])('changes when %s changes', (_field, change) => {
    const base: UserListQueryInput = {
      limit: 20,
      searchBy: 'email',
      q: 'ann',
      status: UserStatus.ACTIVE,
      sort: 'createdAt',
      order: 'desc',
    };
    expect(tagOf({ ...base, ...change })).not.toBe(tagOf(base));
  });

  it('is the same for a displayName sent decomposed (NFD) or composed (NFC)', () => {
    expect(tagOf({ searchBy: 'displayName', q: 'Rene\u0301e' })).toBe(
      tagOf({ searchBy: 'displayName', q: 'Ren\u00e9e' }),
    );
  });

  it.each<[string, UserListQueryInput]>([
    ['a search', { searchBy: 'email', q: 'ann' }],
    ['a status filter', { status: UserStatus.ACTIVE }],
  ])('changes when %s is added to an empty query', (_name, change) => {
    expect(tagOf(change)).not.toBe(tagOf({}));
  });

  it('changes when only the searchBy field changes for the same q', () => {
    expect(tagOf({ searchBy: 'id', q: 'ann' })).not.toBe(
      tagOf({ searchBy: 'displayName', q: 'ann' }),
    );
  });

  it('cannot be confused by a q that looks like the next field', () => {
    expect(tagOf({ searchBy: 'email', q: 'ann","active' })).not.toBe(
      tagOf({ searchBy: 'email', q: 'ann', status: UserStatus.ACTIVE }),
    );
  });

  it('depends on the key', () => {
    expect(tagOf({}, key)).not.toBe(tagOf({}, otherKey));
  });

  it('is base64url of a SHA-256 HMAC', () => {
    expect(tagOf({})).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
