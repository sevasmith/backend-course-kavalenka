import { Readable } from 'node:stream';

import { StreamableFile } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import type { TransformedFile } from './transformation.service';
import { transformedFileResponse } from './transformed-file-response';

describe('transformedFileResponse', () => {
  const header = jest.fn();
  const reply = { header } as unknown as FastifyReply;
  const result: TransformedFile = {
    transformationId: 'a1b2',
    saveStatus: 'pending',
    contentType: 'image/jpeg',
    extension: 'jpeg',
    size: 3,
    file: Readable.from([Buffer.from([1, 2, 3])]),
  };

  beforeEach(() => header.mockReset().mockReturnValue(reply));

  it('is a download named converted.<ext> with the type and size of the result', () => {
    const file = transformedFileResponse(reply, result);

    expect(file).toBeInstanceOf(StreamableFile);
    expect(file.getStream()).toBe(result.file);
    expect(file.getHeaders()).toEqual({
      type: 'image/jpeg',
      disposition: 'attachment; filename="converted.jpeg"',
      length: 3,
    });
  });

  it('forbids sniffing and caching, and names the attempt and its save status', () => {
    transformedFileResponse(reply, result);

    expect(header.mock.calls).toEqual([
      ['X-Content-Type-Options', 'nosniff'],
      ['Cache-Control', 'no-store'],
      ['X-Transformation-Id', 'a1b2'],
      ['X-Save-Status', 'pending'],
    ]);
  });

  it.each(['not_requested', 'error'] as const)(
    'sends X-Save-Status: %s as the service reported it',
    (saveStatus) => {
      transformedFileResponse(reply, { ...result, saveStatus });

      expect(header).toHaveBeenCalledWith('X-Save-Status', saveStatus);
    },
  );
});
