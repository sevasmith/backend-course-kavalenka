import type { ConfigService } from '@/core/config/config.service';
import { RateLimitKeyHasher } from './rate-limit-key-hasher';

describe('RateLimitKeyHasher', () => {
  const withKey = (key: string) =>
    new RateLimitKeyHasher({ get: () => key } as unknown as ConfigService);
  const hasher = withKey('k'.repeat(32));

  it('gives the same hash for the same limit and subject', () => {
    expect(hasher.hash('login', '203.0.113.7')).toBe(
      withKey('k'.repeat(32)).hash('login', '203.0.113.7'),
    );
  });

  it('never contains the subject', () => {
    expect(hasher.hash('login', '203.0.113.7')).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ['limit', hasher.hash('other', 'a')],
    ['subject', hasher.hash('login', 'b')],
    ['secret key', withKey('z'.repeat(32)).hash('login', 'a')],
  ])('differs for another %s', (_, other) => {
    expect(other).not.toBe(hasher.hash('login', 'a'));
  });

  it('keeps the limit and the subject apart', () => {
    expect(hasher.hash('a', 'b:c')).not.toBe(hasher.hash('a:b', 'c'));
  });
});
