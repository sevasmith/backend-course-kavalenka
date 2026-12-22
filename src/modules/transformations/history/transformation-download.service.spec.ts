import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { HttpException, Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';

import type { StorageAdapter } from '@/core/storage/storage.types';
import type { Transformation } from '../transformation.entity';
import { TransformationDownloadService } from './transformation-download.service';

/**
 * The database is a fake that returns a prepared row, so these tests cover
 * the decisions made from a row, not the SQL.
 */
describe('TransformationDownloadService', () => {
  const OWNER = '00000000-0000-4000-8000-00000000000a';
  const ITEM = '00000000-0000-4000-8000-000000000001';
  const KEY = `transformations/${'a'.repeat(32)}`;

  const available = {
    storageStatus: 'available',
    key: KEY,
    targetFormat: 'json',
    outputSize: 2,
    expired: false,
  };
  const withoutFile = { ...available, key: null, expired: null };

  let query: jest.Mock;
  let read: jest.Mock;
  let logError: jest.SpyInstance;
  let service: TransformationDownloadService;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue([available]);
    read = jest.fn(() =>
      Promise.resolve({
        status: 'found',
        stream: Readable.from([Buffer.from('{}')]),
        size: 2,
      }),
    );
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    service = new TransformationDownloadService(
      { query } as unknown as Repository<Transformation>,
      { read } as unknown as StorageAdapter,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** The status and code the client would get. */
  const failure = async (): Promise<{ status: number; code: unknown }> => {
    const error: unknown = await service.open(OWNER, ITEM).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (!(error instanceof HttpException)) {
      throw new Error('Expected an HttpException');
    }
    const { code } = error.getResponse() as { code: unknown };
    return { status: error.getStatus(), code };
  };

  it('opens an available file under its key', async () => {
    const { stream, ...file } = await service.open(OWNER, ITEM);

    expect(file).toEqual({
      contentType: 'application/json',
      extension: 'json',
      size: 2,
    });
    expect((await buffer(stream)).toString()).toBe('{}');
    expect(read).toHaveBeenCalledWith(KEY);
  });

  it.each([
    ['csv', 'text/csv; charset=utf-8'],
    ['xml', 'application/xml; charset=utf-8'],
    ['yaml', 'application/yaml'],
    ['png', 'image/png'],
    ['jpeg', 'image/jpeg'],
  ])('takes the type of %s from the target format', async (format, type) => {
    query.mockResolvedValue([{ ...available, targetFormat: format }]);

    await expect(service.open(OWNER, ITEM)).resolves.toMatchObject({
      contentType: type,
      extension: format,
    });
  });

  it('looks the row up by item and owner together', async () => {
    await service.open(OWNER, ITEM);

    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('WHERE id = $1 AND user_id = $2');
    expect(params).toEqual([ITEM, OWNER]);
  });

  it.each([
    ["missing or another user's", []],
    ['not_requested', [{ ...withoutFile, storageStatus: 'not_requested' }]],
    ['error', [{ ...withoutFile, storageStatus: 'error' }]],
    ['expired but not cleaned up', [{ ...available, expired: true }]],
  ])('answers 404 for a row that is %s', async (_name, rows) => {
    query.mockResolvedValue(rows);

    await expect(failure()).resolves.toEqual({
      status: 404,
      code: 'not_found',
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('answers 409 while the file is pending', async () => {
    query.mockResolvedValue([
      { ...available, storageStatus: 'pending', expired: null },
    ]);

    await expect(failure()).resolves.toEqual({
      status: 409,
      code: 'file_not_ready',
    });
    expect(read).not.toHaveBeenCalled();
  });

  // Of these only the inconsistency is logged here; the audit interceptor
  // logs every outcome with its reason.
  it.each([
    [
      'not_found',
      [
        [
          `Saved transformation is inconsistent, transformationId=${ITEM}, reason=object_missing`,
        ],
      ],
    ],
    ['unavailable', []],
  ])(
    'answers 503 when storage says %s, and logs only an inconsistency',
    async (status, logged) => {
      read.mockResolvedValue({ status });

      await expect(failure()).resolves.toEqual({
        status: 503,
        code: 'service_unavailable',
      });
      expect(logError.mock.calls).toEqual(logged);
    },
  );

  it('answers 503 for an object of the wrong size and closes it', async () => {
    const stream = Readable.from([Buffer.from('{')]);
    read.mockResolvedValue({ status: 'found', stream, size: 1 });

    await expect(failure()).resolves.toEqual({
      status: 503,
      code: 'service_unavailable',
    });
    expect(stream.destroyed).toBe(true);
    expect(logError).toHaveBeenCalledWith(
      `Saved transformation is inconsistent, transformationId=${ITEM}, reason=size_mismatch`,
    );
  });

  it('answers 503 when the stream fails before the first byte', async () => {
    const stream = new Readable({
      read() {
        this.destroy(new Error(KEY));
      },
    });
    read.mockResolvedValue({ status: 'found', stream, size: 2 });

    await expect(failure()).resolves.toEqual({
      status: 503,
      code: 'service_unavailable',
    });
    expect(logError).not.toHaveBeenCalled();
  });

  it('answers 503 on a database error and logs only its name', async () => {
    query.mockRejectedValue(new TypeError(`SELECT ... ${KEY}`));

    await expect(failure()).resolves.toEqual({
      status: 503,
      code: 'service_unavailable',
    });
    expect(logError.mock.calls).toEqual([
      [
        `Transformation download lookup failed, transformationId=${ITEM}, error=TypeError`,
      ],
    ]);
  });

  it('answers 503 for an unknown format without opening the file', async () => {
    query.mockResolvedValue([{ ...available, targetFormat: 'constructor' }]);

    await expect(failure()).resolves.toMatchObject({ status: 503 });
    expect(read).not.toHaveBeenCalled();
  });
});
