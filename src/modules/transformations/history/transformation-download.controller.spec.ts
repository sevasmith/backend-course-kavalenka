import { Readable } from 'node:stream';

import { NotFoundException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { FastifyReply } from 'fastify';

import {
  PARAM_FORMAT_KEY,
  type ParamFormatRules,
} from '@/core/http/param-format.guard';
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

  it('is GET /transformations/history/:itemId/download', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, TransformationDownloadController),
    ).toBe('transformations');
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
    const rules = Reflect.getMetadata(
      PARAM_FORMAT_KEY,
      handler,
    ) as ParamFormatRules;
    expect(rules.itemId.test(itemId)).toBe(valid);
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
