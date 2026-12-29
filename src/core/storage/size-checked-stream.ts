import { finished, Transform } from 'node:stream';

import type { SizedStream } from './storage.types';

/** The stream had fewer or more bytes than its known size. */
export class StreamSizeError extends Error {
  constructor() {
    super('The stream does not have the expected size');
    this.name = 'StreamSizeError';
  }
}

/**
 * The bytes of `source.stream`, checked against `source.size`: a stream that
 * is cut off, too long or broken makes the returned stream fail instead of
 * ending normally.
 *
 * It always holds back the last chunk until the source has ended and the size
 * is right. So the receiver never has all the expected bytes of a wrong
 * source, and can't take it for a complete object: S3 would otherwise accept
 * the first `size` bytes of a longer one.
 *
 * The caller must listen to `error` and destroy both streams at the end:
 * destroying only the returned one leaves the source, and its file, open.
 */
export function sizeCheckedStream({ stream, size }: SizedStream): Transform {
  let bytes = 0;
  let held: Buffer | undefined;

  const checked = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > size) {
        callback(new StreamSizeError());
        return;
      }
      const ready = held;
      held = chunk;
      callback(null, ready);
    },
    flush(callback) {
      if (bytes === size) {
        callback(null, held);
      } else {
        callback(new StreamSizeError());
      }
    },
  });

  // `pipe()` does not pass errors on. Not `pipeline()`: it would destroy the
  // source with the receiver's error, and the caller could no longer tell a
  // failed read from a failed write.
  finished(stream, { writable: false }, (error) => {
    if (error) {
      checked.destroy(error);
    }
  });
  return stream.pipe(checked);
}
