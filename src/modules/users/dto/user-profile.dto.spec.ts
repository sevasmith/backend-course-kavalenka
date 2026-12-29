import { UserStatus } from '../user.types';
import {
  hasServablePhoto,
  toUserProfileResponse,
  UserProfileSource,
} from './user-profile.dto';

describe('toUserProfileResponse', () => {
  const BASE_URL = 'https://api.example.test';
  const ID = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';

  const source = (
    overrides: Partial<UserProfileSource> = {},
  ): UserProfileSource => ({
    id: ID,
    email: 'ada@example.test',
    displayName: 'Ada Lovelace',
    photoKey: 'photos/ada.webp',
    status: UserStatus.ACTIVE,
    createdAt: new Date('2026-01-01T12:00:00Z'),
    updatedAt: new Date('2026-01-02T08:30:15.250Z'),
    ...overrides,
  });

  it('returns exactly the seven public fields', () => {
    expect(toUserProfileResponse(source(), BASE_URL)).toEqual({
      id: ID,
      email: 'ada@example.test',
      displayName: 'Ada Lovelace',
      photoUrl: `${BASE_URL}/users/${ID}/photo`,
      status: UserStatus.ACTIVE,
      createdAt: '2026-01-01T12:00:00.000Z',
      updatedAt: '2026-01-02T08:30:15.250Z',
    });
  });

  it('never copies a field outside the allowlist', () => {
    // A full entity (or a secret loaded by mistake) at runtime: only the
    // allowlisted fields may leave, whatever else the object carries.
    const entity = {
      ...source(),
      passwordHash: '$argon2id$secret',
      roles: ['admin'],
      deletedAt: null,
    } as UserProfileSource;

    const result = toUserProfileResponse(entity, BASE_URL);

    expect(Object.keys(result).sort()).toEqual(
      [
        'createdAt',
        'displayName',
        'email',
        'id',
        'photoUrl',
        'status',
        'updatedAt',
      ].sort(),
    );
    expect(JSON.stringify(result)).not.toContain('argon2id');
    expect(JSON.stringify(result)).not.toContain('photos/ada.webp');
  });

  it('keeps a null displayName as null', () => {
    expect(
      toUserProfileResponse(source({ displayName: null }), BASE_URL)
        .displayName,
    ).toBeNull();
  });

  it('writes dates as RFC 3339 in UTC, whatever offset they were built with', () => {
    const result = toUserProfileResponse(
      source({ createdAt: new Date('2026-03-01T02:00:00+03:00') }),
      BASE_URL,
    );

    expect(result.createdAt).toBe('2026-02-28T23:00:00.000Z');
  });

  describe('photoUrl', () => {
    it.each([
      [UserStatus.PENDING, `${BASE_URL}/users/${ID}/photo`],
      [UserStatus.ACTIVE, `${BASE_URL}/users/${ID}/photo`],
      [UserStatus.BLOCKED, `${BASE_URL}/users/${ID}/photo`],
      [UserStatus.DELETING, null],
      [UserStatus.DELETED, null],
    ])('with a photo key and status %s is %s', (status, expected) => {
      expect(toUserProfileResponse(source({ status }), BASE_URL).photoUrl).toBe(
        expected,
      );
    });

    it.each(Object.values(UserStatus))(
      'without a photo key is null for status %s',
      (status) => {
        expect(
          toUserProfileResponse(source({ status, photoKey: null }), BASE_URL)
            .photoUrl,
        ).toBeNull();
      },
    );

    it('is null for an empty photo key', () => {
      expect(
        toUserProfileResponse(source({ photoKey: '' }), BASE_URL).photoUrl,
      ).toBeNull();
    });

    it('points to the API, never to storage', () => {
      const { photoUrl } = toUserProfileResponse(source(), BASE_URL);

      expect(photoUrl?.startsWith(`${BASE_URL}/users/`)).toBe(true);
      expect(photoUrl).not.toContain('ada.webp');
    });

    it('encodes the id as one path segment', () => {
      expect(
        toUserProfileResponse(source({ id: 'a/b?c' }), BASE_URL).photoUrl,
      ).toBe(`${BASE_URL}/users/a%2Fb%3Fc/photo`);
    });
  });
});

describe('hasServablePhoto', () => {
  it.each([
    [UserStatus.PENDING, 'k', true],
    [UserStatus.ACTIVE, 'k', true],
    [UserStatus.BLOCKED, 'k', true],
    [UserStatus.DELETING, 'k', false],
    [UserStatus.DELETED, 'k', false],
    [UserStatus.ACTIVE, null, false],
    [UserStatus.ACTIVE, '', false],
  ])('status %s with key %p is %s', (status, photoKey, expected) => {
    expect(hasServablePhoto({ status, photoKey })).toBe(expected);
  });
});
