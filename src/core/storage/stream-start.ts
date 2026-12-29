import type { Readable } from 'node:stream';

/** How long a stream may take to give its first bytes. */
export const STREAM_START_TIMEOUT_MS = 5000;

/**
 * Waits until the stream has its first bytes (or has ended, if it is
 * empty). `false` when it failed, was closed or stayed silent; it is then
 * already destroyed.
 *
 * Why: storage can say "found" and still fail on the first read, e.g. a
 * dropped S3 connection. Before the response starts this can still become
 * a 503. After the first byte is sent the status can't change any more, so
 * a later failure can only cut the connection.
 *
 * Nothing is consumed: `readable` only tells that data is in the buffer.
 */
export async function waitForStreamStart(
  stream: Readable,
  timeoutMs = STREAM_START_TIMEOUT_MS,
): Promise<boolean> {
  // Stays attached: an `error` event nobody listens to stops the process,
  // and the response adds its own listener only a moment later.
  stream.on('error', () => undefined);

  const started =
    !stream.destroyed &&
    (await new Promise<boolean>((resolve) => {
      const onReadable = () => settle(true);
      // Every failure ends with `close`, with or without an `error`.
      const onClose = () => settle(false);
      const timer = setTimeout(() => settle(false), timeoutMs);
      const settle = (result: boolean) => {
        clearTimeout(timer);
        stream.off('readable', onReadable);
        stream.off('close', onClose);
        resolve(result);
      };
      stream.on('readable', onReadable);
      stream.on('close', onClose);
    }));

  if (!started) {
    stream.destroy();
  }
  return started;
}
