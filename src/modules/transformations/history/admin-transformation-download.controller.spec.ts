import { Readable } from 'node:stream';

import { NotFoundException, RequestMethod } from '@nestjs/common';
import {
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import type { FastifyReply } from 'fastify';

import { PARAM_FORMAT_KEY } from '@/core/http/param-format.guard';
import { ParamFormatPipe } from '@/core/http/param-format.pipe';
import { REQUIRED_PERMISSION_KEY } from '@/modules/rbac/rbac.decorators';
import { USER_ID_PATTERN } from '@/modules/users/user-id';
import type { UsersService } from '@/modules/users/users.service';
import { TRANSFORMATION_ID_PATTERN } from '../transformation-id';
import { AdminTransformationDownloadController } from './admin-transformation-download.controller';
import type { TransformationDownloadService } from './transformation-download.service';

describe('AdminTransformationDownloadController', () => {
  const handler =
    AdminTransformationDownloadController.prototype['downloadOfUser'];
  const ITEM = '0a1b2c3d-0000-4000-8000-000000000001';

  let header: jest.Mock;
  let reply: FastifyReply;
  let existsById: jest.Mock;
  let open: jest.Mock;
  let controller: AdminTransformationDownloadController;

  beforeEach(() => {
    header = jest.fn().mockReturnThis();
    reply = { header } as unknown as FastifyReply;
    existsById = jest.fn().mockResolvedValue(true);
    open = jest.fn();
    controller = new AdminTransformationDownloadController(
      { existsById } as unknown as UsersService,
      { open } as unknown as TransformationDownloadService,
    );
  });

  it('is GET /admin/users/:userId/transformations/history/:itemId/download', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, AdminTransformationDownloadController),
    ).toBe('admin/users');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      ':userId/transformations/history/:itemId/download',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.GET,
    );
  });

  it('checks both id formats in a pipe, so after every guard', () => {
    const args = Reflect.getMetadata(
      ROUTE_ARGS_METADATA,
      AdminTransformationDownloadController,
      'downloadOfUser',
    ) as Record<string, { data?: string; pipes?: unknown[] }>;
    const pipesOf = (name: string) =>
      Object.values(args).find((arg) => arg.data === name)?.pipes;

    expect(pipesOf('userId')).toEqual([new ParamFormatPipe(USER_ID_PATTERN)]);
    expect(pipesOf('itemId')).toEqual([
      new ParamFormatPipe(TRANSFORMATION_ID_PATTERN),
    ]);
    expect(Reflect.getMetadata(PARAM_FORMAT_KEY, handler)).toBeUndefined();
  });

  it('needs transformations@download_any (the global RbacGuard reads it)', () => {
    expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toEqual({
      permission: 'transformations',
      action: 'download_any',
    });
  });

  it("sends the target user's file as a private attachment", async () => {
    const stream = Readable.from([Buffer.from('{}')]);
    open.mockResolvedValue({
      stream,
      contentType: 'application/json',
      extension: 'json',
      size: 2,
    });

    const file = await controller.downloadOfUser('user-2', ITEM, reply);

    expect(existsById).toHaveBeenCalledWith('user-2');
    expect(open).toHaveBeenCalledWith('user-2', ITEM);
    expect(file.getStream()).toBe(stream);
    expect(file.getHeaders()).toEqual({
      type: 'application/json',
      disposition: 'attachment; filename="converted.json"',
      length: 2,
    });
    expect(header.mock.calls).toEqual([
      ['X-Content-Type-Options', 'nosniff'],
      ['Cache-Control', 'no-store'],
    ]);
  });

  it('is 404 not_found for a missing user, without looking for the file', async () => {
    existsById.mockResolvedValue(false);

    const error: unknown = await controller
      .downloadOfUser('user-2', ITEM, reply)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toEqual(
      expect.objectContaining({ code: 'not_found' }),
    );
    expect(open).not.toHaveBeenCalled();
  });

  it('passes a lookup failure (503) through, without looking for the file', async () => {
    const outage = new Error('503 from the users service');
    existsById.mockRejectedValue(outage);

    await expect(controller.downloadOfUser('user-2', ITEM, reply)).rejects.toBe(
      outage,
    );
    expect(open).not.toHaveBeenCalled();
  });
});
