import { TransformationErrors } from './transformation-errors';

/**
 * Reads the `save` text field, the same in 2.1 and 2.2: optional, `true` or
 * `false`, anything else → **400**. Missing means `false`. What it does
 * comes in 2.4.
 */
export function saveFlagOf(value: string | undefined): boolean {
  if (value === undefined || value === 'false') {
    return false;
  }
  if (value === 'true') {
    return true;
  }
  throw TransformationErrors.badRequest('save must be true or false');
}
