/** The smallest cursor key, in bytes (theory 1.7). */
const MIN_KEY_BYTES = 32;

/** A cursor signing key with its non-secret id. */
export interface CursorKey {
  kid: string;
  key: Buffer;
}

/**
 * A key ring that signs and verifies a list cursor: the user list (1.7) and
 * the transformation history (2.3) each have one, from their own settings.
 *
 * The config check already stops the app on a bad ring, so here it is read
 * once and kept as bytes. `isReady()` checks the same rules again for the
 * readiness probe: if the config ever comes from somewhere that skips Joi,
 * `/health` still fails instead of signing cursors with a weak or missing key.
 */
export class CursorKeyRing {
  private readonly activeKid: string | undefined;
  private readonly keys: ReadonlyMap<string, Buffer>;

  constructor(
    activeKid: string | undefined,
    ring: ReadonlyMap<string, string> | undefined,
  ) {
    this.activeKid = activeKid;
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
  activeKey(): CursorKey | null {
    const kid = this.activeKid;
    const key = kid && this.isReady() ? this.keys.get(kid) : undefined;
    return kid && key ? { kid, key } : null;
  }

  /** The key that verifies a cursor signed with `kid`, if it is in the ring. */
  keyFor(kid: string): Buffer | undefined {
    return this.keys.get(kid);
  }
}
