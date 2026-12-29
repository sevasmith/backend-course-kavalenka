import { RequestMethod } from '@nestjs/common';
import {
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';

import { REQUIRED_PERMISSION_KEY } from '@/modules/rbac/rbac.decorators';
import { AdminUsersController } from './admin-users.controller';
import type { UserListParams } from './user-list-params';
import { UserListParamsPipe } from './user-list-params';
import type { UserListPage, UserListService } from './user-list.service';

describe('AdminUsersController', () => {
  const handler = AdminUsersController.prototype['list'];

  it('is GET /admin/users', () => {
    expect(Reflect.getMetadata(PATH_METADATA, AdminUsersController)).toBe(
      'admin/users',
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('/');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.GET,
    );
  });

  it('needs users@list (the global RbacGuard reads it)', () => {
    expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toEqual({
      permission: 'users',
      action: 'list',
    });
  });

  it('validates the query with a pipe, so after every guard', () => {
    const args = Reflect.getMetadata(
      ROUTE_ARGS_METADATA,
      AdminUsersController,
      'list',
    ) as Record<string, { pipes: unknown[] }>;
    const [query] = Object.values(args);
    expect(query.pipes).toEqual([UserListParamsPipe]);
  });

  it('returns the page of the service as is', async () => {
    const page: UserListPage = { items: [], nextCursor: null };
    const readPage = jest.fn().mockResolvedValue(page);
    const controller = new AdminUsersController({
      readPage,
    } as unknown as UserListService);
    const params = { cursor: null } as unknown as UserListParams;

    await expect(controller.list(params)).resolves.toBe(page);
    expect(readPage).toHaveBeenCalledWith(params);
  });
});
