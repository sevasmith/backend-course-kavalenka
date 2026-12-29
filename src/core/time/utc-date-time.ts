/**
 * RFC 3339 in UTC only (`Z`), with up to 6 fraction digits. An offset such
 * as `+03:00` is refused: the periods of the history (theory 2.3) and of the
 * user list are in UTC.
 */
const UTC_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

/**
 * Checks a UTC date-time and returns it in the canonical form
 * (`YYYY-MM-DDTHH:MM:SS.ffffffZ`), or `null` when it is not a real moment:
 * `2026-02-30`, year `0000`, hour `24` or second `60` are refused.
 *
 * Not `new Date(value)`: it accepts many other formats, rounds to
 * milliseconds and quietly turns `2026-02-30` into March 2.
 */
export function parseUtcDateTime(value: string): string | null {
  const match = UTC_DATE_TIME.exec(value);
  if (!match) {
    return null;
  }
  const [, year, month, day, hour, minute, second, fraction = ''] = match;

  // `setUTCFullYear`, not `Date.UTC`: `Date.UTC` reads years 0–99 as 19xx.
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  const isRealDay =
    date.getUTCFullYear() === Number(year) &&
    date.getUTCMonth() === Number(month) - 1 &&
    date.getUTCDate() === Number(day);
  if (
    // Postgres has no year 0 ("date/time field value out of range"), so it
    // would fail the query with a 503 instead of this 400.
    Number(year) < 1 ||
    !isRealDay ||
    Number(hour) > 23 ||
    Number(minute) > 59 ||
    Number(second) > 59
  ) {
    return null;
  }

  return `${year}-${month}-${day}T${hour}:${minute}:${second}.${fraction.padEnd(6, '0')}Z`;
}
