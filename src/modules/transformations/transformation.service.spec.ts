import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { setImmediate as nextTick } from 'node:timers/promises';

import {
  BadRequestException,
  GatewayTimeoutException,
  HttpStatus,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { Repository } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import {
  TransformationAuditLogger,
  type TransformationAttempt,
} from './transformation-audit.logger';
import type { Transformation } from './transformation.entity';
import { errorCodeOf } from './transformation-errors';
import {
  TransformationRunner,
  TransformerCrashedError,
} from './transformation-runner';
import {
  TransformationService,
  type TransformationOperation,
} from './transformation.service';
import type { TransformationStorageAuditLogger } from './transformation-storage-audit.logger';
import { TransformationPendingArea } from './transformation-pending-area';
import { TransformationTempArea } from './transformation-temp-area';
import type { TransformationJob } from './transformation-process';
import { TransformationType } from './transformation.types';
import { readTransformationUpload } from './transformation-upload';
import { TransformerRegistry } from './transformer.registry';
import {
  TransformerErrorCode,
  type TransformerResult,
} from './transformer.types';

// The multipart reader has its own tests (task 6). Here it just hands the
// sink a fixed file, as if the client had sent it.
jest.mock('./transformation-upload', () => ({
  readTransformationUpload: jest.fn(),
}));

const INPUT = 'a,b\n1,2\n';
const OUTPUT = '[{"a":"1","b":"2"}]';

const operation: TransformationOperation<
  'targetFormat',
  Record<string, never>
> = {
  type: TransformationType.FILE,
  upload: { maxFileBytes: 1024, fields: ['targetFormat'] },
  maxOutputBytes: 1024,
  prepare: ({ upload }) => ({
    source: upload.extension ?? '',
    target: upload.fields.targetFormat ?? '',
    params: {},
    save: false,
  }),
};

describe('TransformationService', () => {
  let root: string;
  let pendingRoot: string;
  let pendingArea: TransformationPendingArea;
  let registry: TransformerRegistry;
  let run: jest.Mock<Promise<TransformerResult>, [TransformationJob]>;
  let history: {
    create: jest.Mock;
    save: jest.Mock<
      Promise<Partial<Transformation>>,
      [Partial<Transformation>]
    >;
  };
  let findUser: jest.Mock;
  let service: TransformationService;
  let audit: jest.Mock<void, [TransformationAttempt]>;
  let storageAudit: jest.Mock;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'transformation-service-'));
    const tempArea = new TransformationTempArea({
      get: () => root,
    } as unknown as ConfigService);
    pendingRoot = await mkdtemp(
      path.join(os.tmpdir(), 'transformation-service-pending-'),
    );
    pendingArea = new TransformationPendingArea({
      get: () => pendingRoot,
    } as unknown as ConfigService);
    await pendingArea.onModuleInit();

    registry = new TransformerRegistry();
    registry.register({
      type: TransformationType.FILE,
      source: 'csv',
      target: 'json',
      modulePath: __filename,
    });

    // A fake runner: writes the result like a real transformer would.
    run = jest.fn(
      async (job: TransformationJob): Promise<TransformerResult> => {
        await writeFile(job.outputPath, OUTPUT);
        return {
          outcome: 'success',
          contentType: 'application/json',
          extension: 'json',
          size: OUTPUT.length,
        };
      },
    );

    history = {
      create: jest.fn((row: Partial<Transformation>) => row),
      save: jest.fn((row: Partial<Transformation>) =>
        Promise.resolve({ ...row, id: 'transformation-1' }),
      ),
    };

    findUser = jest.fn().mockResolvedValue({ id: 'user-1', status: 'active' });
    // The insert runs in a transaction, on its manager.
    const manager = {
      transaction: (work: (tx: unknown) => Promise<unknown>) =>
        work({ findOne: findUser, save: history.save }),
    };

    audit = jest.fn<void, [TransformationAttempt]>();
    storageAudit = jest.fn();
    service = new TransformationService(
      registry,
      tempArea,
      pendingArea,
      { run } as unknown as TransformationRunner,
      { ...history, manager } as unknown as Repository<Transformation>,
      { attempt: audit } as unknown as TransformationAuditLogger,
      { record: storageAudit } as unknown as TransformationStorageAuditLogger,
    );

    jest
      .mocked(readTransformationUpload)
      .mockImplementation(async (_request, _rules, sink) => ({
        file: await sink(Readable.from([Buffer.from(INPUT)])),
        size: INPUT.length,
        mimetype: 'text/csv',
        extension: 'csv',
        fields: { targetFormat: 'json' },
      }));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await chmod(path.join(pendingRoot, 'transformations'), 0o700).catch(
      () => undefined,
    );
    await rm(pendingRoot, { recursive: true, force: true });
  });

  /** The copies waiting in the save area (2.4), as file names. */
  const pendingCopies = () =>
    readdir(path.join(pendingRoot, 'transformations'));

  const transform = (op = operation) =>
    service.transform({} as FastifyRequest, 'user-1', op);

  /** The workspace is deleted asynchronously after the stream closes. */
  async function expectNoTempFiles(): Promise<void> {
    for (let i = 0; i < 50 && (await readdir(root)).length > 0; i++) {
      await nextTick();
    }
    expect(await readdir(root)).toEqual([]);
  }

  const savedRow = () => history.save.mock.calls[0][0];

  /** The single audit line of the attempt. */
  function auditLine(): TransformationAttempt {
    expect(audit).toHaveBeenCalledTimes(1);
    return audit.mock.calls[0][0];
  }

  it('returns the complete file and records success', async () => {
    const result = await transform();

    expect(result).toMatchObject({
      transformationId: 'transformation-1',
      contentType: 'application/json',
      extension: 'json',
      size: OUTPUT.length,
    });
    expect(await text(result.file)).toBe(OUTPUT);
    expect(savedRow()).toMatchObject({
      userId: 'user-1',
      type: 'file',
      sourceFormat: 'csv',
      targetFormat: 'json',
      status: 'success',
      inputSize: INPUT.length,
      outputSize: OUTPUT.length,
      errorCode: null,
    });
    expect(savedRow().durationMs).toBeGreaterThanOrEqual(0);
    expect(savedRow().completedAt!.getTime()).toBeGreaterThanOrEqual(
      savedRow().createdAt!.getTime(),
    );
    await expectNoTempFiles();
  });

  it('passes the job paths and the result limit to the runner', async () => {
    const result = await transform();
    result.file.destroy();

    const job = run.mock.calls[0][0];
    expect(job).toMatchObject({
      modulePath: __filename,
      source: 'csv',
      target: 'json',
      maxOutputBytes: 1024,
      params: {},
    });
    expect(path.dirname(job.inputPath)).toBe(path.dirname(job.outputPath));
    await expectNoTempFiles();
  });

  it.each([
    [TransformerErrorCode.BAD_REQUEST, BadRequestException],
    [
      TransformerErrorCode.UNSUPPORTED_MEDIA_TYPE,
      UnsupportedMediaTypeException,
    ],
    [TransformerErrorCode.PAYLOAD_TOO_LARGE, PayloadTooLargeException],
  ])(
    'records the transformer error %s and throws it',
    async (code, Exception) => {
      run.mockResolvedValue({ outcome: 'error', code });

      await expect(transform()).rejects.toBeInstanceOf(Exception);
      expect(savedRow()).toMatchObject({
        status: 'error',
        errorCode: code,
        outputSize: null,
      });
      await expectNoTempFiles();
    },
  );

  it('records a timeout as gateway_timeout and throws 504', async () => {
    const timeout = new GatewayTimeoutException(
      apiError(ErrorCode.GATEWAY_TIMEOUT, 'too slow'),
    );
    run.mockRejectedValue(timeout);

    await expect(transform()).rejects.toBe(timeout);
    expect(savedRow()).toMatchObject({
      status: 'error',
      errorCode: 'gateway_timeout',
    });
    await expectNoTempFiles();
  });

  it('records a crashed transformer as internal_error', async () => {
    run.mockRejectedValue(new TransformerCrashedError());

    await expect(transform()).rejects.toBeInstanceOf(TransformerCrashedError);
    expect(savedRow()).toMatchObject({
      status: 'error',
      errorCode: 'internal_error',
    });
    await expectNoTempFiles();
  });

  it('records an unloadable library as service_unavailable and throws 503', async () => {
    const unavailable = new ServiceUnavailableException(
      apiError(ErrorCode.SERVICE_UNAVAILABLE, 'library missing'),
    );
    run.mockRejectedValue(unavailable);

    await expect(transform()).rejects.toBe(unavailable);
    expect(savedRow()).toMatchObject({
      status: 'error',
      errorCode: 'service_unavailable',
      outputSize: null,
    });
    await expectNoTempFiles();
  });

  it('records a result over the limit as payload_too_large', async () => {
    await expect(
      transform({ ...operation, maxOutputBytes: 5 }),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(savedRow()).toMatchObject({
      status: 'error',
      errorCode: 'payload_too_large',
      outputSize: null,
    });
    await expectNoTempFiles();
  });

  it('records service_unavailable and answers 503 when the result cannot be opened', async () => {
    run.mockImplementation(async (job) => {
      // A complete result that the app can no longer read.
      await writeFile(job.outputPath, OUTPUT, { mode: 0o000 });
      return {
        outcome: 'success',
        contentType: 'application/json',
        extension: 'json',
        size: OUTPUT.length,
      };
    });

    await expect(transform()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(savedRow()).toMatchObject({
      status: 'error',
      errorCode: 'service_unavailable',
      outputSize: null,
    });
    await expectNoTempFiles();
  });

  it('returns no file and answers 503 when the history write fails', async () => {
    history.save.mockRejectedValue(new Error('connection lost'));

    const error = await transform().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as ServiceUnavailableException).getStatus()).toBe(
      HttpStatus.SERVICE_UNAVAILABLE,
    );
    await expectNoTempFiles();
  });

  it('answers 503 without a file when a failed attempt cannot be recorded', async () => {
    run.mockResolvedValue({
      outcome: 'error',
      code: TransformerErrorCode.BAD_REQUEST,
    });
    history.save.mockRejectedValue(new Error('connection lost'));

    await expect(transform()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expectNoTempFiles();
  });

  it('answers 415 for an unknown pair without running or recording', async () => {
    jest
      .mocked(readTransformationUpload)
      .mockImplementationOnce(async (_request, _rules, sink) => ({
        file: await sink(Readable.from([Buffer.from(INPUT)])),
        size: INPUT.length,
        mimetype: 'text/csv',
        extension: 'csv',
        fields: { targetFormat: 'xml' },
      }));

    await expect(transform()).rejects.toBeInstanceOf(
      UnsupportedMediaTypeException,
    );
    expect(run).not.toHaveBeenCalled();
    expect(history.save).not.toHaveBeenCalled();
    await expectNoTempFiles();
  });

  it('answers 415 for a direction of the other type', async () => {
    await expect(
      transform({ ...operation, type: TransformationType.IMAGE }),
    ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
    expect(run).not.toHaveBeenCalled();
    await expectNoTempFiles();
  });

  it('deletes the upload when the operation rejects its fields', async () => {
    const invalid = new BadRequestException('bad field');

    await expect(
      transform({
        ...operation,
        prepare: () => {
          throw invalid;
        },
      }),
    ).rejects.toBe(invalid);
    expect(history.save).not.toHaveBeenCalled();
    await expectNoTempFiles();
  });

  it('answers 503 when the upload cannot be written to the temporary area', async () => {
    jest
      .mocked(readTransformationUpload)
      .mockImplementationOnce(async (_request, _rules, sink) => ({
        file: await sink(
          new Readable({
            read() {
              this.destroy(new Error('disk full'));
            },
          }),
        ),
        size: 1,
        mimetype: 'text/csv',
        extension: 'csv',
        fields: { targetFormat: 'json' },
      }));

    await expect(transform()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expectNoTempFiles();
  });

  describe('saving the result (2.4)', () => {
    const saving: typeof operation = {
      ...operation,
      prepare: ({ upload }) => ({
        source: upload.extension ?? '',
        target: upload.fields.targetFormat ?? '',
        params: {},
        save: true,
      }),
    };

    it('with save=false records not_requested and makes no copy', async () => {
      const result = await transform();

      expect(result.saveStatus).toBe('not_requested');
      expect(savedRow()).toMatchObject({
        storageStatus: 'not_requested',
        storedFileKey: null,
        storageErrorCode: null,
      });
      expect(await text(result.file)).toBe(OUTPUT);
      expect(await pendingCopies()).toEqual([]);
    });

    it('with save=true copies the result under a new key and records pending', async () => {
      const result = await transform(saving);

      expect(result.saveStatus).toBe('pending');
      // The save worker logs the outcome.
      expect(storageAudit).not.toHaveBeenCalled();
      const { storedFileKey } = savedRow();
      expect(storedFileKey).toMatch(/^transformations\/[0-9a-f]{32}$/);
      expect(savedRow()).toMatchObject({
        status: 'success',
        storageStatus: 'pending',
        storageErrorCode: null,
      });
      // The client still gets the whole file at once.
      expect(await text(result.file)).toBe(OUTPUT);
      // The copy outlives the workspace, for the background write.
      await expectNoTempFiles();
      expect(
        await readFile(path.join(pendingRoot, storedFileKey!), 'utf8'),
      ).toBe(OUTPUT);
    });

    it('gives every saved attempt its own key', async () => {
      (await transform(saving)).file.destroy();
      (await transform(saving)).file.destroy();

      const keys = history.save.mock.calls.map(([row]) => row.storedFileKey);
      expect(new Set(keys).size).toBe(2);
      expect(await pendingCopies()).toHaveLength(2);
    });

    it('still returns the file and records error when the copy fails', async () => {
      // A read-only waiting area: the copy can't be written.
      await chmod(path.join(pendingRoot, 'transformations'), 0o500);

      const result = await transform(saving);

      expect(result.saveStatus).toBe('error');
      expect(savedRow()).toMatchObject({
        status: 'success',
        storageStatus: 'error',
        storedFileKey: null,
        storageErrorCode: 'copy_failed',
      });
      expect(await text(result.file)).toBe(OUTPUT);
      expect(auditLine().result).toBe('success');
      expect(storageAudit.mock.calls).toEqual([
        [
          {
            action: 'save',
            userId: 'user-1',
            transformationId: 'transformation-1',
            size: OUTPUT.length,
            result: 'error',
            reason: 'copy_failed',
            durationMs: expect.any(Number) as number,
          },
        ],
      ]);
    });

    it.each([
      ['is being deleted', { id: 'user-1', status: 'deleting' }],
      ['is gone', null],
    ])(
      'answers 401 and keeps neither row nor copy when the user %s',
      async (_name, user) => {
        findUser.mockResolvedValue(user);

        const error = await transform(saving).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(UnauthorizedException);
        expect(errorCodeOf(error)).toBe('invalid_session');
        expect(findUser).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            where: { id: 'user-1' },
            lock: { mode: 'pessimistic_read' },
          }),
        );
        expect(history.save).not.toHaveBeenCalled();
        expect(await pendingCopies()).toEqual([]);
        await expectNoTempFiles();
      },
    );

    it('deletes the copy when the history write fails (503)', async () => {
      history.save.mockRejectedValue(new Error('connection lost'));

      await expect(transform(saving)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(await pendingCopies()).toEqual([]);
      await expectNoTempFiles();
    });

    it('makes no copy of a failed attempt and records not_requested', async () => {
      run.mockResolvedValue({
        outcome: 'error',
        code: TransformerErrorCode.BAD_REQUEST,
      });

      await expect(transform(saving)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(savedRow()).toMatchObject({
        status: 'error',
        storageStatus: 'not_requested',
        storedFileKey: null,
        storageErrorCode: null,
      });
      expect(await pendingCopies()).toEqual([]);
    });
  });

  describe('audit log', () => {
    it('logs a success with the history id, formats, sizes and duration', async () => {
      const result = await transform();
      result.file.destroy();

      expect(auditLine()).toEqual({
        transformationId: 'transformation-1',
        userId: 'user-1',
        type: 'file',
        sourceFormat: 'csv',
        targetFormat: 'json',
        inputSize: INPUT.length,
        outputSize: OUTPUT.length,
        result: 'success',
        durationMs: savedRow().durationMs,
      });
      await expectNoTempFiles();
    });

    it('logs the final width and height the transformer reported', async () => {
      run.mockImplementation(async (job) => {
        await writeFile(job.outputPath, OUTPUT);
        return {
          outcome: 'success',
          contentType: 'image/png',
          extension: 'png',
          size: OUTPUT.length,
          width: 640,
          height: 480,
        };
      });

      const result = await transform();
      result.file.destroy();

      expect(auditLine()).toMatchObject({ width: 640, height: 480 });
      // Only logged: the history has no columns for them.
      expect(savedRow()).not.toHaveProperty('width');
      await expectNoTempFiles();
    });

    it('logs only real pixel counts from the process', async () => {
      run.mockImplementation(async (job) => {
        await writeFile(job.outputPath, OUTPUT);
        return {
          outcome: 'success',
          contentType: 'image/png',
          extension: 'png',
          size: OUTPUT.length,
          width: 'secret.png' as unknown as number,
          height: -1,
        };
      });

      const result = await transform();
      result.file.destroy();

      expect(auditLine().width).toBeUndefined();
      expect(auditLine().height).toBeUndefined();
      await expectNoTempFiles();
    });

    it('logs a recorded error with its safe code and no output size', async () => {
      run.mockRejectedValue(new TransformerCrashedError());

      await expect(transform()).rejects.toBeInstanceOf(TransformerCrashedError);
      expect(auditLine()).toMatchObject({
        transformationId: 'transformation-1',
        result: 'error',
        errorCode: 'internal_error',
        durationMs: savedRow().durationMs,
      });
      expect(auditLine().outputSize).toBeUndefined();
      expect(auditLine()).not.toHaveProperty('width');
    });

    it('logs a failed history write as 503 without a transformation id', async () => {
      history.save.mockRejectedValue(new Error('connection lost'));

      await expect(transform()).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(auditLine()).toMatchObject({
        sourceFormat: 'csv',
        result: 'error',
        errorCode: 'service_unavailable',
      });
      expect(auditLine().transformationId).toBeUndefined();
    });

    it('logs a refusal before the library without the client formats', async () => {
      jest
        .mocked(readTransformationUpload)
        .mockImplementationOnce(async (_request, _rules, sink) => ({
          file: await sink(Readable.from([Buffer.from(INPUT)])),
          size: INPUT.length,
          mimetype: 'text/csv',
          extension: 'csv',
          fields: { targetFormat: 'xml\nfake=line' },
        }));

      await expect(transform()).rejects.toBeInstanceOf(
        UnsupportedMediaTypeException,
      );
      const line = auditLine();
      expect(line).toMatchObject({
        userId: 'user-1',
        type: 'file',
        inputSize: INPUT.length,
        result: 'error',
        errorCode: 'unsupported_media_type',
      });
      expect(line.sourceFormat).toBeUndefined();
      expect(line.targetFormat).toBeUndefined();
      expect(line.durationMs).toBeGreaterThanOrEqual(0);
    });
  });
});
