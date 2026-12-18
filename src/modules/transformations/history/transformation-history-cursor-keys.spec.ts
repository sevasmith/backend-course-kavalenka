import { ConfigService } from '@/core/config/config.service';
import { Config } from '@/core/config/config.types';
import { TransformationHistoryCursorKeys } from './transformation-history-cursor-keys';

const keysWith = (values: Partial<Config>): TransformationHistoryCursorKeys => {
  const config = {
    get: (key: keyof Config) => values[key],
  } as unknown as ConfigService;
  return new TransformationHistoryCursorKeys(config);
};

describe('TransformationHistoryCursorKeys', () => {
  const h1 = 'h'.repeat(32);

  it('reads its own ring, not the user-list one', () => {
    const keys = keysWith({
      USER_LIST_CURSOR_ACTIVE_KEY_ID: 'k1',
      USER_LIST_CURSOR_HMAC_KEYS: new Map([['k1', 'c'.repeat(32)]]),
      TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID: 'h1',
      TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS: new Map([['h1', h1]]),
    });

    expect(keys.isReady()).toBe(true);
    expect(keys.activeKey()).toEqual({ kid: 'h1', key: Buffer.from(h1) });
    expect(keys.keyFor('k1')).toBeUndefined();
  });

  it('is not ready without its settings', () => {
    const keys = keysWith({});

    expect(keys.isReady()).toBe(false);
    expect(keys.activeKey()).toBeNull();
  });
});
