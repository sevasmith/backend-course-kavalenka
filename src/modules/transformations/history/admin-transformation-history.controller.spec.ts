import { NotFoundException, RequestMethod } from '@nestjs/common';
import {
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';

import { PARAM_FORMAT_KEY } from '@/core/http/param-format.guard';
import { ParamFormatPipe } from '@/core/http/param-format.pipe';
import { REQUIRED_PERMISSION_KEY } from '@/modules/rbac/rbac.decorators';
import { USER_ID_PATTERN } from '@/modules/users/user-id';
import type { UsersService } from '@/modules/users/users.service';
import { AdminTransformationHistoryController } from './admin-transformation-history.controller';
import type { TransformationHistoryPage } from './transformation-history-item';
import type { TransformationHistoryParams } from './transformation-history-params';
import { TransformationHistoryParamsPipe } from './transformation-history-params';
import type { TransformationHistoryService } from './transformation-history.service';

describe('AdminTransformationHistoryController', () => {
  const handler = AdminTransformationHistoryController.prototype['userHistory'];
  const params = { cursor: null } as unknown as TransformationHistoryParams;
  const page: TransformationHistoryPage = { items: [], nextCursor: null };

  let existsById: jest.Mock;
  let readPage: jest.Mock;
  let controller: AdminTransformationHistoryController;

  beforeEach(() => {
    existsById = jest.fn().mockResolvedValue(true);
    readPage = jest.fn().mockResolvedValue(page);
    controller = new AdminTransformationHistoryController(
      { existsById } as unknown as UsersService,
      { readPage } as unknown as TransformationHistoryService,
    );
  });

  it('is GET /admin/users/:userId/transformations/history', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, AdminTransformationHistoryController),
    ).toBe('admin/users');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      ':userId/transformations/history',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.GET,
    );
  });

  it('has no format check before authentication', () => {
    for (const target of [AdminTransformationHistoryController, handler]) {
      expect(Reflect.getMetadata(PARAM_FORMAT_KEY, target)).toBeUndefined();
    }
  });

  it('needs transformations@history_any (the global RbacGuard reads it)', () => {
    expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toEqual({
      permission: 'transformations',
      action: 'history_any',
    });
  });

  it('validates the userId and the query in pipes, so after every guard', () => {
    const args = Reflect.getMetadata(
      ROUTE_ARGS_METADATA,
      AdminTransformationHistoryController,
      'userHistory',
    ) as Record<string, { data?: string; pipes?: unknown[] }>;
    const pipesOf = (name?: string) =>
      Object.values(args).find((arg) => arg.data === name)?.pipes;

    expect(pipesOf('userId')).toEqual([new ParamFormatPipe(USER_ID_PATTERN)]);
    // The whole query, checked by the same pipe as Self.
    expect(pipesOf(undefined)).toEqual([TransformationHistoryParamsPipe]);
  });

  it('reads the page of the target user once it exists', async () => {
    await expect(controller.userHistory('user-2', params)).resolves.toBe(page);

    expect(existsById).toHaveBeenCalledWith('user-2');
    expect(readPage).toHaveBeenCalledWith('user-2', params);
  });

  it('is 404 not_found for a missing user, without reading history', async () => {
    existsById.mockResolvedValue(false);

    const error: unknown = await controller
      .userHistory('user-2', params)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toEqual(
      expect.objectContaining({ code: 'not_found' }),
    );
    expect(readPage).not.toHaveBeenCalled();
  });

  it('passes a lookup failure (503) through, without reading history', async () => {
    const outage = new Error('503 from the users service');
    existsById.mockRejectedValue(outage);

    await expect(controller.userHistory('user-2', params)).rejects.toBe(outage);
    expect(readPage).not.toHaveBeenCalled();
  });
});
