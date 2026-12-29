import { Readable } from 'node:stream';

import {
  BadRequestException,
  NotFoundException,
  RequestMethod,
} from '@nestjs/common';
import {
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import type { FastifyReply } from 'fastify';

import { PARAM_FORMAT_KEY } from '@/core/http/param-format.guard';
import { ParamFormatPipe } from '@/core/http/param-format.pipe';
import { REQUIRED_PERMISSION_KEY } from '@/modules/rbac/rbac.decorators';
import { TransformationDownloadController } from './transformation-download.controller';
import type { TransformationDownloadService } from './transformation-download.service';

describe('TransformationDownloadController', () => {
  const handler = TransformationDownloadController.prototype['downloadOwn'];
  const ITEM = '0a1b2c3d-0000-4000-8000-000000000001';

  const header = jest.fn();
  const reply = { header } as unknown as FastifyReply;
  const open = jest.fn();
  const controller = new TransformationDownloadController({
    open,
  } as unknown as TransformationDownloadService);

  beforeEach(() => {
    header.mockReset().mockReturnValue(reply);
    open.mockReset();
  });

  it('is GET /api/transformations/history/:itemId/download', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, TransformationDownloadController),
    ).toBe('api/transformations');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      'history/:itemId/download',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.GET,
    );
  });

  it('needs transformations@download (the global RbacGuard reads it)', () => {
    expect(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler)).toEqual({
      permission: 'transformations',
      action: 'download',
    });
  });

  it.each([
    [ITEM, true],
    [ITEM.toUpperCase(), true],
    ['abc', false],
    [`${ITEM}0`, false],
    [`${ITEM}\n`, false],
    [ITEM.replaceAll('-', ''), false],
  ])('checks the itemId format: %j → %s', (itemId, valid) => {
    const args = Reflect.getMetadata(
      ROUTE_ARGS_METADATA,
      TransformationDownloadController,
      'downloadOwn',
    ) as Record<string, { data?: string; pipes?: ParamFormatPipe[] }>;
    const pipe = Object.values(args).find((arg) => arg.data === 'itemId')
      ?.pipes?.[0] as ParamFormatPipe;
    const check = () =>
      pipe.transform(itemId, { type: 'param', data: 'itemId' });

    if (valid) {
      expect(check()).toBe(itemId);
    } else {
      expect(check).toThrow(BadRequestException);
    }
  });

  it('has no format check before authentication', () => {
    expect(Reflect.getMetadata(PARAM_FORMAT_KEY, handler)).toBeUndefined();
  });

  it("sends the actor's file as a private attachment", async () => {
    const stream = Readable.from([Buffer.from('{}')]);
    open.mockResolvedValue({
      stream,
      contentType: 'application/json',
      extension: 'json',
      size: 2,
    });

    const file = await controller.downloadOwn('user-1', ITEM, reply);

    expect(open).toHaveBeenCalledWith('user-1', ITEM);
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

  it('sets no file headers when the service refuses', async () => {
    open.mockRejectedValue(new NotFoundException());

    await expect(
      controller.downloadOwn('user-1', ITEM, reply),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(header).not.toHaveBeenCalled();
  });
});
