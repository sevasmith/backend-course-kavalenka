/**
 * The `itemId` format of the download routes (2.4): a UUID in any case.
 *
 * Stricter than `USER_ID_PATTERN`: the id goes straight into a query on a
 * `uuid` column, where e.g. `abc` would be a database error (503) instead
 * of a client error (400).
 *
 * Checked by `ParamFormatPipe`, so after authentication and the rights.
 */
export const TRANSFORMATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
