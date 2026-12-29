import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { waitForStreamStart } from './stream-start';

describe('waitForStreamStart', () => {
  it('is true once there are bytes, and loses none of them', async () => {
    const stream = Readable.from([Buffer.from('a,'), Buffer.from('b')]);

    await expect(waitForStreamStart(stream)).resolves.toBe(true);
    // Piped, as the HTTP response does it.
    const bytes = await buffer(stream.pipe(new PassThrough()));
    expect(bytes.toString()).toBe('a,b');
  });

  it('is true for an empty stream', async () => {
    const stream = Readable.from([]);

    await expect(waitForStreamStart(stream)).resolves.toBe(true);
    expect((await buffer(stream)).length).toBe(0);
  });

  it.each([
    ['fails before the first byte', new Error('connection reset')],
    ['closes without an error', undefined],
  ])('is false when the stream %s', async (_name, error) => {
    const stream = new Readable({
      read() {
        this.destroy(error);
      },
    });

    await expect(waitForStreamStart(stream)).resolves.toBe(false);
  });

  it('is false for a stream that is already closed', async () => {
    const stream = Readable.from(['a']).destroy();

    await expect(waitForStreamStart(stream)).resolves.toBe(false);
  });

  it('gives up on a silent stream and destroys it', async () => {
    const stream = new Readable({ read: () => undefined });

    await expect(waitForStreamStart(stream, 20)).resolves.toBe(false);
    expect(stream.destroyed).toBe(true);
  });
});
