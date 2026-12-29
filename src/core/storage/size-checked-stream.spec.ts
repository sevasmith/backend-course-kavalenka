import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { sizeCheckedStream, StreamSizeError } from './size-checked-stream';

const source = (...chunks: string[]): Readable =>
  Readable.from(chunks.map((chunk) => Buffer.from(chunk)));

describe('sizeCheckedStream', () => {
  it.each([
    ['several chunks', ['ab', 'cd', 'e'], 5],
    ['one chunk', ['abcde'], 5],
    ['no bytes', [], 0],
  ])('passes %s of the right size through', async (_name, chunks, size) => {
    const checked = sizeCheckedStream({ stream: source(...chunks), size });

    expect((await buffer(checked)).toString()).toBe(chunks.join(''));
  });

  it.each([
    ['too short', ['ab', 'cd'], 5],
    ['too long', ['ab', 'cd', 'ef'], 5],
    ['too long after exactly its size', ['ab', 'cde', 'f'], 5],
    ['not empty', ['a'], 0],
  ])(
    'fails for a source that is %s, without giving out all the expected bytes',
    async (_name, chunks, size) => {
      const checked = sizeCheckedStream({ stream: source(...chunks), size });
      let received = 0;
      checked.on('data', (chunk: Buffer) => (received += chunk.length));

      await expect(
        new Promise((resolve, reject) =>
          checked.on('end', resolve).on('error', reject),
        ),
      ).rejects.toBeInstanceOf(StreamSizeError);
      expect(received).toBeLessThan(Math.max(size, 1));
    },
  );

  it('fails when the source fails or is closed early', async () => {
    const broken = new Readable({ read: () => undefined });
    const failed = buffer(sizeCheckedStream({ stream: broken, size: 5 }));
    broken.destroy(new Error('EIO'));
    await expect(failed).rejects.toThrow('EIO');

    const closed = new Readable({ read: () => undefined });
    const cutOff = buffer(sizeCheckedStream({ stream: closed, size: 5 }));
    closed.push('ab');
    closed.destroy();
    await expect(cutOff).rejects.toThrow('Premature close');
  });
});
