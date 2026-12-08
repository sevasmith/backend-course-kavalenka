import { Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';

/** The smallest cursor key, in bytes (theory 1.7). */
const MIN_KEY_BYTES = 32;

/** A cursor signing key with its non-secret id. */
export interface UserListCursorKey {
  kid: string;
  key: Buffer;
}

/**
 * The key ring that signs and verifies the user-list cursor (1.7).
 *
 * The config check already stops the app on a bad ring, so here it is read
 * once and kept as bytes. `isReady()` checks the same rules again for the
 * readiness probe: if the config ever comes from somewhere that skips Joi,
 * `/health` still fails instead of signing cursors with a weak or missing key.
 */
@Injectable()
export class UserListCursorKeys {
  private readonly activeKid: string;
  private readonly keys: ReadonlyMap<string, Buffer>;

  constructor(config: ConfigService) {
    this.activeKid = config.get('USER_LIST_CURSOR_ACTIVE_KEY_ID');
    const ring = config.get('USER_LIST_CURSOR_HMAC_KEYS');
    this.keys = new Map(
      [...(ring ?? [])].map(([kid, secret]) => [
        kid,
        Buffer.from(secret, 'utf8'),
      ]),
    );
  }

  /** Ready when the active key exists and every key is long and not blank. */
  isReady(): boolean {
    if (!this.activeKid || !this.keys.has(this.activeKid)) {
      return false;
    }
    for (const key of this.keys.values()) {
      if (key.length < MIN_KEY_BYTES || key.toString('utf8').trim() === '') {
        return false;
      }
    }
    return true;
  }

  /** The key that signs new cursors, or `null` when the ring is not ready. */
  activeKey(): UserListCursorKey | null {
    const key = this.isReady() ? this.keys.get(this.activeKid) : undefined;
    return key ? { kid: this.activeKid, key } : null;
  }

  /** The key that verifies a cursor signed with `kid`, if it is in the ring. */
  keyFor(kid: string): Buffer | undefined {
    return this.keys.get(kid);
  }
}
