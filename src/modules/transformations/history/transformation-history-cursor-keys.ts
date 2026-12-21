import { Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { CursorKeyRing } from '@/core/cursor/cursor-key-ring';

/**
 * The key ring that signs and verifies the transformation history cursor
 * (2.3). A ring of its own, separate from the user list's (1.7): a cursor
 * from one list can then never verify in the other.
 */
@Injectable()
export class TransformationHistoryCursorKeys extends CursorKeyRing {
  constructor(config: ConfigService) {
    super(
      config.get('TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID'),
      config.get('TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS'),
    );
  }
}
