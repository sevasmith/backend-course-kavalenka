import { Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { CursorKey, CursorKeyRing } from '@/core/cursor/cursor-key-ring';

/** A user-list cursor signing key with its non-secret id. */
export type UserListCursorKey = CursorKey;

/**
 * The key ring that signs and verifies the user-list cursor (1.7). The
 * rules live in `CursorKeyRing`; this class only picks the 1.7 settings.
 */
@Injectable()
export class UserListCursorKeys extends CursorKeyRing {
  constructor(config: ConfigService) {
    super(
      config.get('USER_LIST_CURSOR_ACTIVE_KEY_ID'),
      config.get('USER_LIST_CURSOR_HMAC_KEYS'),
    );
  }
}
