import { ConfigService } from '@/core/config/config.service';
import { Config } from '@/core/config/config.types';
import { UserListCursorKeys } from './user-list-cursor-keys';

const keysWith = (
  activeKid: string,
  ring: Record<string, string>,
): UserListCursorKeys => {
  const values: Partial<Config> = {
    USER_LIST_CURSOR_ACTIVE_KEY_ID: activeKid,
    USER_LIST_CURSOR_HMAC_KEYS: new Map(Object.entries(ring)),
  };
  const config = {
    get: (key: keyof Config) => values[key],
  } as unknown as ConfigService;
  return new UserListCursorKeys(config);
};

describe('UserListCursorKeys', () => {
  const k1 = 'a'.repeat(32);
  const k2 = 'b'.repeat(32);

  it('is ready and gives the active key as bytes', () => {
    const keys = keysWith('k2', { k1, k2 });

    expect(keys.isReady()).toBe(true);
    expect(keys.activeKey()).toEqual({ kid: 'k2', key: Buffer.from(k2) });
  });

  it('gives an older key for verification', () => {
    const keys = keysWith('k2', { k1, k2 });

    expect(keys.keyFor('k1')).toEqual(Buffer.from(k1));
    expect(keys.keyFor('k3')).toBeUndefined();
  });

  it('does not look up Object.prototype for an unknown kid', () => {
    expect(keysWith('k1', { k1 }).keyFor('constructor')).toBeUndefined();
  });

  it.each([
    ['the active kid is missing', 'k3', { k1, k2 }],
    ['a key is shorter than 32 bytes', 'k1', { k1, k2: 'b'.repeat(31) }],
    ['a key is blank', 'k1', { k1, k2: ' '.repeat(32) }],
    ['the ring is empty', 'k1', {}],
  ])('is not ready when %s', (_, activeKid, ring) => {
    const keys = keysWith(activeKid, ring);

    expect(keys.isReady()).toBe(false);
    expect(keys.activeKey()).toBeNull();
  });
});
