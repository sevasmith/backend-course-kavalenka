import { TransformerErrorCode } from '../transformer.types';

/**
 * An expected problem with a text file (2.1): invalid UTF-8, broken syntax,
 * a shape the target can't hold.
 *
 * The text readers and writers throw it, and the transformer (task 8)
 * catches it and returns `{ outcome: 'error', code }`, as the `Transformer`
 * contract asks. Any other error is a bug and stays a crash (500).
 *
 * The message is a fixed text written by us, never a library message or a
 * piece of the file, but it still never reaches the client or the logs:
 * only `code` leaves the transformer (2.0 §1.5).
 */
export class TextFormatError extends Error {
  constructor(
    message: string,
    readonly code: TransformerErrorCode = TransformerErrorCode.BAD_REQUEST,
  ) {
    super(message);
    this.name = 'TextFormatError';
  }
}
