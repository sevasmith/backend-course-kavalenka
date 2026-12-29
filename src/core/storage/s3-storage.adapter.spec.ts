import {
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectCommandOutput,
  HeadObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  NotFound,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { Readable } from 'node:stream';

import { S3StorageAdapter } from './s3-storage.adapter';

const BUCKET = 'avatars';

const readAll = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
};

/** An S3 error as the SDK throws it: a name and the HTTP status. */
const s3Error = (name: string, httpStatusCode: number): Error =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });

describe('S3StorageAdapter', () => {
  const client = new S3Client({ region: 'us-east-1' });
  const s3 = mockClient(client);
  let adapter: S3StorageAdapter;

  beforeEach(() => {
    s3.reset();
    adapter = new S3StorageAdapter(client, BUCKET);
  });

  describe('read', () => {
    it('streams the bytes of an existing object', async () => {
      const bytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0xff]);
      s3.on(GetObjectCommand, { Bucket: BUCKET, Key: 'a.webp' }).resolves({
        Body: Readable.from([bytes]) as GetObjectCommandOutput['Body'],
        ContentLength: bytes.length,
      });

      const result = await adapter.read('a.webp');

      expect(result.status).toBe('found');
      if (result.status === 'found') {
        expect(result.size).toBe(bytes.length);
        expect(await readAll(result.stream)).toEqual(bytes);
      }
    });

    it('returns not_found for NoSuchKey', async () => {
      s3.on(GetObjectCommand).rejects(
        new NoSuchKey({ message: 'NoSuchKey', $metadata: {} }),
      );

      expect(await adapter.read('missing.webp')).toEqual({
        status: 'not_found',
      });
    });

    it.each([
      // A 404 too, but it means broken storage, not a missing object.
      ['a missing bucket', s3Error('NoSuchBucket', 404)],
      ['an unknown 404', s3Error('UnknownError', 404)],
      ['access denied', s3Error('AccessDenied', 403)],
      ['a server error', s3Error('InternalError', 500)],
      ['a network error', new Error('connect ECONNREFUSED')],
    ])('returns unavailable for %s', async (_case, error) => {
      s3.on(GetObjectCommand).rejects(error);

      expect(await adapter.read('a.webp')).toEqual({ status: 'unavailable' });
    });

    it('returns unavailable when the body is not a stream', async () => {
      s3.on(GetObjectCommand).resolves({});

      expect(await adapter.read('a.webp')).toEqual({ status: 'unavailable' });
    });

    it('returns not_found for an empty key without calling S3', async () => {
      expect(await adapter.read('')).toEqual({ status: 'not_found' });
      expect(s3.calls()).toHaveLength(0);
    });
  });

  describe('write', () => {
    const bytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0xff]);

    it('puts the bytes under the key', async () => {
      s3.on(PutObjectCommand).resolves({});

      expect(await adapter.write('a.webp', bytes)).toEqual({
        status: 'written',
      });
      expect(s3.commandCalls(PutObjectCommand)[0].args[0].input).toEqual({
        Bucket: BUCKET,
        Key: 'a.webp',
        Body: bytes,
        ContentLength: bytes.length,
      });
    });

    // What goes over the network is tested in `storage.module.spec.ts`.
    it('sends a stream with its size as ContentLength', async () => {
      const received: Buffer[] = [];
      s3.on(PutObjectCommand).callsFake(async (input: { Body: Readable }) => {
        received.push(await readAll(input.Body));
        return {};
      });

      expect(
        await adapter.write('a', {
          stream: Readable.from([bytes]),
          size: bytes.length,
        }),
      ).toEqual({ status: 'written' });
      expect(received).toEqual([bytes]);
      expect(s3.commandCalls(PutObjectCommand)[0].args[0].input).toMatchObject({
        Bucket: BUCKET,
        Key: 'a',
        ContentLength: bytes.length,
      });
    });

    it('closes the stream for an empty key without calling S3', async () => {
      const stream = Readable.from([bytes]);

      expect(await adapter.write('', { stream, size: bytes.length })).toEqual({
        status: 'unavailable',
      });
      expect(s3.calls()).toHaveLength(0);
      expect(stream.destroyed).toBe(true);
    });

    it.each([
      ['a missing bucket', s3Error('NoSuchBucket', 404)],
      ['access denied', s3Error('AccessDenied', 403)],
      ['a server error', s3Error('InternalError', 500)],
      ['a network error', new Error('connect ECONNREFUSED')],
    ])('returns unavailable for %s', async (_case, error) => {
      s3.on(PutObjectCommand).rejects(error);

      expect(await adapter.write('a.webp', bytes)).toEqual({
        status: 'unavailable',
      });
    });

    it('returns unavailable for an empty key without calling S3', async () => {
      expect(await adapter.write('', bytes)).toEqual({ status: 'unavailable' });
      expect(s3.calls()).toHaveLength(0);
    });
  });

  describe('delete', () => {
    it('deletes an existing object', async () => {
      s3.on(HeadObjectCommand).resolves({});
      s3.on(DeleteObjectCommand).resolves({});

      expect(await adapter.delete('a.webp')).toEqual({ status: 'found' });
      expect(s3.commandCalls(DeleteObjectCommand)[0].args[0].input).toEqual({
        Bucket: BUCKET,
        Key: 'a.webp',
      });
    });

    it('returns not_found without deleting when the object is missing', async () => {
      s3.on(HeadObjectCommand).rejects(
        new NotFound({ message: 'NotFound', $metadata: {} }),
      );

      expect(await adapter.delete('missing.webp')).toEqual({
        status: 'not_found',
      });
      expect(s3.commandCalls(DeleteObjectCommand)).toHaveLength(0);
    });

    it('returns unavailable when the check fails', async () => {
      s3.on(HeadObjectCommand).rejects(s3Error('AccessDenied', 403));

      expect(await adapter.delete('a.webp')).toEqual({ status: 'unavailable' });
      expect(s3.commandCalls(DeleteObjectCommand)).toHaveLength(0);
    });

    it('returns unavailable when the delete fails', async () => {
      s3.on(HeadObjectCommand).resolves({});
      s3.on(DeleteObjectCommand).rejects(new Error('connect ECONNREFUSED'));

      expect(await adapter.delete('a.webp')).toEqual({ status: 'unavailable' });
    });
  });

  describe('list', () => {
    const t1 = new Date('2026-01-01T00:00:00Z');
    const t2 = new Date('2026-01-02T00:00:00Z');

    it('follows continuation tokens and returns every page', async () => {
      s3.on(ListObjectsV2Command, { ContinuationToken: undefined }).resolves({
        Contents: [{ Key: 'avatars/a.webp', LastModified: t1 }],
        IsTruncated: true,
        NextContinuationToken: 'page-2',
      });
      s3.on(ListObjectsV2Command, { ContinuationToken: 'page-2' }).resolves({
        Contents: [{ Key: 'avatars/b.webp', LastModified: t2 }],
        IsTruncated: false,
      });

      expect(await adapter.list('avatars/')).toEqual({
        status: 'listed',
        objects: [
          { key: 'avatars/a.webp', lastModified: t1 },
          { key: 'avatars/b.webp', lastModified: t2 },
        ],
      });
      expect(
        s3.commandCalls(ListObjectsV2Command)[0].args[0].input,
      ).toMatchObject({ Bucket: BUCKET, Prefix: 'avatars/' });
    });

    it('is an empty list when there are no objects', async () => {
      s3.on(ListObjectsV2Command).resolves({ IsTruncated: false });

      expect(await adapter.list('avatars/')).toEqual({
        status: 'listed',
        objects: [],
      });
    });

    it('returns unavailable when any page fails, not a partial list', async () => {
      s3.on(ListObjectsV2Command, { ContinuationToken: undefined }).resolves({
        Contents: [{ Key: 'avatars/a.webp', LastModified: t1 }],
        IsTruncated: true,
        NextContinuationToken: 'page-2',
      });
      s3.on(ListObjectsV2Command, { ContinuationToken: 'page-2' }).rejects(
        s3Error('AccessDenied', 403),
      );

      expect(await adapter.list('avatars/')).toEqual({ status: 'unavailable' });
    });
  });

  it('closes the client on shutdown', () => {
    const destroy = jest.spyOn(client, 'destroy');

    adapter.onModuleDestroy();

    expect(destroy).toHaveBeenCalled();
  });
});
