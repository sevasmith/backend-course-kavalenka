import { ApiProperty } from '@nestjs/swagger';

import { User } from '../user.entity';
import { UserStatus } from '../user.types';

/**
 * The only user columns the projector reads. The profile query (task 6)
 * selects exactly these, so `passwordHash` is never even loaded.
 * `photoKey` is read to build `photoUrl`, but never leaves the server.
 */
export type UserProfileSource = Pick<
  User,
  | 'id'
  | 'email'
  | 'displayName'
  | 'photoKey'
  | 'status'
  | 'createdAt'
  | 'updatedAt'
>;

/** The safe profile: the seven public fields, for the owner and the admin alike. */
export class UserProfileResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'email', example: 'user@example.test' })
  email: string;

  @ApiProperty({ type: String, nullable: true, example: 'Ada Lovelace' })
  displayName: string | null;

  @ApiProperty({
    type: String,
    format: 'uri',
    nullable: true,
    description:
      'A protected API address, not a storage link. `null` when there is no ' +
      'photo or the user is `deleting` / `deleted`.',
    example:
      'https://api.example.test/users/0b6f1c2e-6c1a-4d0e-9d3a-2f1e5b7a9c10/photo',
  })
  photoUrl: string | null;

  @ApiProperty({ enum: UserStatus, enumName: 'UserStatus' })
  status: UserStatus;

  @ApiProperty({ format: 'date-time', example: '2026-01-01T12:00:00.000Z' })
  createdAt: string;

  @ApiProperty({ format: 'date-time', example: '2026-01-01T12:00:00.000Z' })
  updatedAt: string;
}

/** Statuses whose photo must not be served: the object may already be gone. */
const STATUSES_WITHOUT_PHOTO: ReadonlySet<UserStatus> = new Set([
  UserStatus.DELETING,
  UserStatus.DELETED,
]);

/**
 * Builds the safe profile from an allowlist: each public field is copied by
 * name, never by spreading the entity, so a new column (or a secret loaded
 * by mistake) cannot reach the response.
 *
 * `publicApiBaseUrl` is `PUBLIC_API_BASE_URL`; config validation already
 * strips its trailing slash. Dates go out as RFC 3339 UTC (`toISOString`).
 */
export function toUserProfileResponse(
  user: UserProfileSource,
  publicApiBaseUrl: string,
): UserProfileResponse {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    photoUrl: buildPhotoUrl(user, publicApiBaseUrl),
    status: user.status,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

/**
 * Whether the user has a photo that may be served. The one rule behind both
 * `photoUrl` and the photo route, so the profile never links to a photo that
 * the route would answer with 404.
 */
export function hasServablePhoto<
  T extends Pick<UserProfileSource, 'photoKey' | 'status'>,
>(user: T): user is T & { photoKey: string } {
  return Boolean(user.photoKey) && !STATUSES_WITHOUT_PHOTO.has(user.status);
}

function buildPhotoUrl(
  user: Pick<UserProfileSource, 'id' | 'photoKey' | 'status'>,
  publicApiBaseUrl: string,
): string | null {
  if (!hasServablePhoto(user)) {
    return null;
  }
  return `${publicApiBaseUrl}/users/${encodeURIComponent(user.id)}/photo`;
}
