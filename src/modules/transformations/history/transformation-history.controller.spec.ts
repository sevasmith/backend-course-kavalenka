import { RequestMethod } from '@nestjs/common';
import {
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';

import { REQUIRED_PERMISSION_KEY } from '@/modules/rbac/rbac.decorators';
import type { TransformationHistoryPage } from './transformation-history-item';
import type { TransformationHistoryParams } from './transformation-history-params';
import { TransformationHistoryParamsPipe } from './transformation-history-params';
import { TransformationHistoryController } from './transformation-history.controller';
import type { TransformationHistoryService } from './transformation-history.service';

describe('TransformationHistoryController', () => {
  const handler = TransformationHistoryController.prototype['ownHistory'];

  it('is GET /api/transformations/history', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, TransformationHistoryController),
    ).toBe('api/transformations');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('history');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.GET,
    );
  });

  it('needs transformations@history (the global RbacGuard reads it)', () => {
    expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toEqual({
      permission: 'transformations',
      action: 'history',
    });
  });

  it('validates the query with a pipe, so after every guard', () => {
    const args = Reflect.getMetadata(
      ROUTE_ARGS_METADATA,
      TransformationHistoryController,
      'ownHistory',
    ) as Record<string, { pipes?: unknown[] }>;
    const pipes = Object.values(args).flatMap((arg) => arg.pipes ?? []);
    expect(pipes).toEqual([TransformationHistoryParamsPipe]);
  });

  it('reads the page of the actor (sub) and returns it as is', async () => {
    const page: TransformationHistoryPage = { items: [], nextCursor: null };
    const readPage = jest.fn().mockResolvedValue(page);
    const controller = new TransformationHistoryController({
      readPage,
    } as unknown as TransformationHistoryService);
    const params = { cursor: null } as unknown as TransformationHistoryParams;

    await expect(controller.ownHistory('user-1', params)).resolves.toBe(page);
    expect(readPage).toHaveBeenCalledWith('user-1', params);
  });
});
