import { isIP } from 'node:net';

/** What Fastify's `trustProxy` option gets. `false`: trust nobody. */
export type TrustProxy = false | string[];

const INVALID_TRUST_PROXY =
  'TRUST_PROXY must be a comma-separated list of IP addresses and CIDR ' +
  'ranges, never "true" or a number of proxies';

/**
 * Turns the text of `TRUST_PROXY` into Fastify's `trustProxy` option. The
 * only parser of this setting: the startup validation and
 * `createFastifyOptions()` both use it, so they can't disagree.
 *
 * - Not set or empty: `false`. `X-Forwarded-For` is ignored and `request.ip`
 *   is the address of the connection.
 * - A list: the exact proxies. `X-Forwarded-For` from anyone else is ignored.
 *
 * `true` is an error: any client could send a fake `X-Forwarded-For` and get
 * a new "IP", and with it new rate limits, for every request. A `/0` range
 * means the same and is an error too.
 *
 * A number of proxies is an error as well: it says nothing about who opened
 * the connection, so a client that reaches the app past the proxy could fake
 * its IP. Fastify ignores such a number, and an error is clearer than that.
 */
export function parseTrustProxy(value: string | undefined): TrustProxy {
  const text = value?.trim() ?? '';
  if (text === '') {
    return false;
  }

  const addresses = text.split(',').map((address) => address.trim());
  if (!addresses.every(isIpOrCidr)) {
    throw new Error(INVALID_TRUST_PROXY);
  }
  return addresses;
}

function isIpOrCidr(value: string): boolean {
  const [address, prefix, ...rest] = value.split('/');
  const version = isIP(address);
  if (version === 0 || rest.length > 0) {
    return false;
  }
  return (
    prefix === undefined ||
    (/^[1-9]\d*$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128))
  );
}
