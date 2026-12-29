import { TransformerErrorCode } from '../transformer.types';

/**
 * An expected problem with an image file (2.2): broken data or a size that
 * is not allowed. The same idea as `TextFormatError` in 2.1.
 *
 * The transformer catches it and returns `{ outcome: 'error', code }`. Any
 * other error is a bug and stays a crash (500).
 *
 * The message is our own fixed text, never the library's, and it never
 * leaves the transformer: only `code` does (2.0 §1.5).
 */
export class ImageFormatError extends Error {
  constructor(
    message: string,
    readonly code: TransformerErrorCode = TransformerErrorCode.BAD_REQUEST,
  ) {
    super(message);
    this.name = 'ImageFormatError';
  }
}
