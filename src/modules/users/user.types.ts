export enum UserStatus {
  PENDING = 'pending',
  ACTIVE = 'active',
  BLOCKED = 'blocked',
  DELETING = 'deleting',
  DELETED = 'deleted',
}

export interface CreateUserData {
  email: string;
  passwordHash: string;
  status: UserStatus;
}

/**
 * What a profile update may change (`PATCH /users/{userId}`), already
 * normalized and validated by `UpdateUserDto`. A missing field is not
 * changed; `displayName: null` clears the name.
 */
export interface UserProfileChanges {
  displayName?: string | null;
  email?: string;
  status?: UserStatus.ACTIVE | UserStatus.BLOCKED;
}
