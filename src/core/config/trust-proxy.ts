import { isIP } from 'node:net';

/** What Fastify's `trustProxy` option gets. `false`: trust nobody. */
export type TrustProxy = false | number | string[];

/**
 * Our choice: no real setup has more proxies in a row. Without a bound, a
 * huge hop count would trust everyone, just like the rejected `true`.
 */
const MAX_PROXY_HOPS = 10;

const INVALID_TRUST_PROXY =
  `TRUST_PROXY must be a number of proxies (0-${MAX_PROXY_HOPS}) or a ` +
  'comma-separated list of IP addresses and CIDR ranges, never "true"';

/**
 * Turns the text of `TRUST_PROXY` into Fastify's `trustProxy` option. The
 * only parser of this setting: the startup validation and
 * `createFastifyOptions()` both use it, so they can't disagree.
 *
 * - Not set or empty: `false`. `X-Forwarded-For` is ignored and `request.ip`
 *   is the address of the connection.
 * - A number: how many proxies stand in front of the app. It must become a
 *   real number, because Fastify reads the string `"1"` as an IP address.
 *   Fastify then trusts the connection itself, whoever opened it, so use a
 *   number only when clients can't reach the app past the proxy.
 * - A list: the exact proxies. `X-Forwarded-For` from anyone else is ignored.
 *
 * `true` is an error: any client could send a fake `X-Forwarded-For` and get
 * a new "IP", and with it new rate limits, for every request. A `/0` range
 * means the same and is an error too.
 */
export function parseTrustProxy(value: string | undefined): TrustProxy {
  const text = value?.trim() ?? '';
  if (text === '') {
    return false;
  }

  if (/^\d+$/.test(text)) {
    const hops = Number(text);
    if (hops > MAX_PROXY_HOPS) {
      throw new Error(INVALID_TRUST_PROXY);
    }
    return hops;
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
