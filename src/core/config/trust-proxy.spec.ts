import { parseTrustProxy } from './trust-proxy';

describe('parseTrustProxy', () => {
  it.each([undefined, '', '  '])('trusts nobody for %p', (value) => {
    expect(parseTrustProxy(value)).toBe(false);
  });

  it.each([
    ['0', 0],
    ['1', 1],
    [' 2 ', 2],
    ['10', 10],
  ])('turns the hop count %p into a number', (value, hops) => {
    expect(parseTrustProxy(value)).toBe(hops);
  });

  it.each([
    ['10.0.0.5', ['10.0.0.5']],
    ['10.0.0.0/8, 192.168.1.1', ['10.0.0.0/8', '192.168.1.1']],
    ['::1,fd00::/8', ['::1', 'fd00::/8']],
  ])('splits the address list %p', (value, addresses) => {
    expect(parseTrustProxy(value)).toEqual(addresses);
  });

  it.each([
    ['trusting everyone', 'true'],
    ['trusting everyone, in capitals', 'TRUE'],
    ['a boolean', 'false'],
    ['a host name', 'proxy.internal'],
    ['a named range', 'loopback'],
    ['a negative hop count', '-1'],
    ['a fractional hop count', '1.5'],
    ['a hop count that trusts everyone', '1000'],
    ['an octet out of range', '10.0.0.256'],
    ['a short IPv4 form', '10.1'],
    ['a range with everyone', '0.0.0.0/0'],
    ['an IPv6 range with everyone', '::/0'],
    ['an IPv4 prefix over 32', '10.0.0.0/33'],
    ['an empty prefix', '10.0.0.0/'],
    ['two prefixes', '10.0.0.0/8/8'],
    ['a good entry next to a bad one', '10.0.0.1,true'],
    ['a trailing comma', '10.0.0.1,'],
    ['only a comma', ','],
  ])('rejects %s (%p)', (_name, value) => {
    expect(() => parseTrustProxy(value)).toThrow(
      'TRUST_PROXY must be a number of proxies (0-10) or a comma-separated ' +
        'list of IP addresses and CIDR ranges',
    );
  });
});
