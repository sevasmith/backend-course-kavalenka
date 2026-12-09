import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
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
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { Repository } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import type { Transformation } from './transformation.entity';
import {
  TransformationRunner,
  TransformerCrashedError,
} from './transformation-runner';
import {
  TransformationService,
  type TransformationOperation,
} from './transformation.service';
import { TransformationTempArea } from './transformation-temp-area';
import type { TransformationJob } from './transformation-thread';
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
  let registry: TransformerRegistry;
  let run: jest.Mock<Promise<TransformerResult>, [TransformationJob]>;
  let history: {
    create: jest.Mock;
    save: jest.Mock<
      Promise<Partial<Transformation>>,
      [Partial<Transformation>]
    >;
  };
  let service: TransformationService;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'transformation-service-'));
    const tempArea = new TransformationTempArea({
      get: () => root,
    } as unknown as ConfigService);

    registry = new TransformerRegistry();
    registry.register({
      type: TransformationType.FILE,
      source: 'csv',
      target: 'json',
      modulePath: __filename,
      transform: jest.fn(),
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

    service = new TransformationService(
      registry,
      tempArea,
      { run } as unknown as TransformationRunner,
      history as unknown as Repository<Transformation>,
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
  });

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
});
