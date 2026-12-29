import Joi from 'joi';
import path from 'node:path';

import { Config } from './config.types';
import { parseTrustProxy } from './trust-proxy';

const MIN_SECRET_BYTES = 32;

/** task.md: a transformation running longer than 30 s ends with 504. */
const MAX_TRANSFORMATION_TIMEOUT_MS = 30_000;

/**
 * Our choice: the docs give no number. With 2 processes the tenth waiting job
 * starts in time if a job takes up to about 5 s; more would mostly wait for
 * their own 504. Together they hold at most about 100 MiB of uploads.
 */
const DEFAULT_TRANSFORMATION_MAX_WAITING = 10;

/** A longer line only hides a pool that is too small. */
const MAX_TRANSFORMATION_MAX_WAITING = 1000;

/**
 * Our choice, measured: the costliest valid 10 MiB YAML files that finish in
 * 30 s need a heap of up to about 3840 MiB. Valid files of the other formats
 * kept the whole process under 2 GiB. It is also what Node picks by itself on
 * a computer with 16 GiB.
 */
const DEFAULT_TRANSFORMATION_WORKER_MAX_HEAP_MB = 4096;

/** Catches a value written in GiB; a small file needs less than this. */
const MIN_TRANSFORMATION_WORKER_MAX_HEAP_MB = 128;

/** Far over any need; catches a value written in KiB or bytes. */
const MAX_TRANSFORMATION_WORKER_MAX_HEAP_MB = 65_536;

const MIB = 1024 * 1024;

/** Theory 2.1: the input limit of each text format defaults to 10 MiB. */
export const DEFAULT_TEXT_INPUT_MAX_BYTES = 10 * MIB;

/** Theory 2.1: a text transformation result does not exceed 50 MiB. */
export const MAX_TEXT_RESULT_BYTES = 50 * MIB;

/** Theory 2.3: history is kept 90 days by default. */
export const DEFAULT_HISTORY_RETENTION_DAYS = 90;

/**
 * Our choice: theory 2.3 asks for "small batches" but gives no number. A
 * batch this size deletes quickly and keeps locks short.
 */
export const DEFAULT_HISTORY_CLEANUP_BATCH_SIZE = 100;

/** The upper bound that keeps a cleanup batch "small". */
const MAX_HISTORY_CLEANUP_BATCH_SIZE = 1000;

/** task.md: the retention worker runs once every 24 hours. */
export const DEFAULT_HISTORY_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * The longest delay Node.js timers support (2^31 - 1 ms, about 24.8 days).
 * A longer interval is not an error in Node: it silently becomes 1 ms, and
 * the cleanup would run in a tight loop.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Theory 2.4: a saved transformation result is kept 90 days by default. */
export const DEFAULT_SAVED_FILE_RETENTION_DAYS = 90;

/**
 * Our choice: theory 2.4 gives no number. Every 10 s, a saved result shows
 * up in the history soon after the response, without polling the database
 * all the time.
 */
export const DEFAULT_SAVE_INTERVAL_MS = 10 * 1000;

/**
 * Our choice: each save writes a file of up to 50 MiB, so a batch is
 * smaller than a cleanup batch, which only deletes.
 */
export const DEFAULT_SAVE_BATCH_SIZE = 10;

/** The upper bound that keeps a save batch "small". */
const MAX_SAVE_BATCH_SIZE = 100;

/**
 * Our choice (plan 2.4, Note 5): a `pending` row older than this is a
 * permanent failure and becomes `error`. A day covers a long storage outage
 * or a stopped instance, while still giving the user an answer.
 */
export const DEFAULT_SAVE_PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** task.md: the retention worker runs once every 24 hours. */
export const DEFAULT_SAVED_FILE_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The same choice as for the history cleanup: small, quick batches. */
export const DEFAULT_SAVED_FILE_CLEANUP_BATCH_SIZE = 100;

/** The upper bound that keeps a saved-file cleanup batch "small". */
const MAX_SAVED_FILE_CLEANUP_BATCH_SIZE = 1000;

/** Theory 2.2: the input limit of each image format defaults to 10 MiB. */
export const DEFAULT_IMAGE_INPUT_MAX_BYTES = 10 * MIB;

/**
 * Our choice, the same as for text: theory 2.2 answers 413 for a result over
 * the limit but gives no number (Note 5 of the 2.2 plan).
 */
export const DEFAULT_IMAGE_RESULT_MAX_BYTES = 50 * MIB;

/** A size limit in bytes: a whole number above zero. */
const byteLimit = (defaultBytes: number) =>
  Joi.number().integer().positive().optional().default(defaultBytes);

/** True when `child` is `parent` itself or a folder inside it. */
function isSameOrInside(child: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/**
 * Private folders that must not overlap, checked both ways:
 * - the temp area and the local storage: temp cleanup could delete saved
 *   files, or a temp result could be reached as a stored object;
 * - the waiting area of saves (2.4) and the local storage: a copy waiting
 *   to be saved could be read as a stored object, or retention could
 *   delete it;
 * - the waiting area and the temp area: the temp area is deleted after
 *   each response, and the copy must outlive it.
 */
const PRIVATE_DIR_PAIRS = [
  ['TRANSFORMATION_TMP_DIR', 'STORAGE_LOCAL_DIR'],
  ['TRANSFORMATION_SAVE_PENDING_DIR', 'STORAGE_LOCAL_DIR'],
  ['TRANSFORMATION_SAVE_PENDING_DIR', 'TRANSFORMATION_TMP_DIR'],
] as const satisfies readonly (readonly [keyof Config, keyof Config])[];

/**
 * The first pair of private folders that overlap, or `null`. A folder that
 * is not set (the local storage with the `s3` driver) overlaps nothing.
 */
function findOverlappingDirs(
  config: Config,
): (typeof PRIVATE_DIR_PAIRS)[number] | null {
  return (
    PRIVATE_DIR_PAIRS.find(([a, b]) => {
      const dirA = config[a];
      const dirB = config[b];
      return (
        dirA !== undefined &&
        dirB !== undefined &&
        (isSameOrInside(dirA, dirB) || isSameOrInside(dirB, dirA))
      );
    }) ?? null
  );
}

/**
 * A required secret key of at least 32 bytes (`task.md`). Joi's `.min()`
 * counts characters, and one character can take several bytes in UTF-8,
 * so the length is checked in bytes. A key of only whitespace is rejected
 * too: it passes the length check but is no secret at all. No default: the
 * app must never make up a key, and a missing one stops it at startup.
 */
const secretKey = () =>
  Joi.string()
    .required()
    .custom((value: string, helpers) => {
      if (value.trim() === '') {
        return helpers.error('string.blank');
      }
      if (Buffer.byteLength(value, 'utf8') < MIN_SECRET_BYTES) {
        return helpers.error('string.minBytes', { limit: MIN_SECRET_BYTES });
      }
      return value;
    })
    .messages({
      'string.blank': '{{#label}} must not be only whitespace',
      'string.minBytes': '{{#label}} must be at least {{#limit}} bytes long',
    });

/**
 * A comma-separated list of exact origins, e.g.
 * `http://localhost:4200,https://app.example.com`. Converted to an array.
 * Each entry must be a bare origin (scheme, host, optional port): no path,
 * no trailing slash, because the CSRF check compares `Origin` exactly.
 */
const originList = () =>
  Joi.string()
    // Missing or empty means "no other origins". Joi applies a default
    // without running `.custom()`, so the default is already the array.
    .empty('')
    .default([])
    .custom((value: string, helpers) => {
      const origins = value
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);

      for (const origin of origins) {
        if (!isExactOrigin(origin)) {
          return helpers.error('string.origin', { value: origin });
        }
      }
      return origins;
    })
    .messages({
      'string.origin': '{{#label}} contains an invalid origin: {{#value}}',
    });

function isExactOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.origin === value
    );
  } catch {
    return false;
  }
}

/**
 * The public address of this API, e.g. `https://api.example.com` or
 * `https://example.com/api`. `photoUrl` is built from it (1.4), so it must
 * be an absolute URL with no query, fragment or credentials. A trailing
 * slash is removed so `${base}/users/{id}/photo` never has `//`.
 *
 * HTTPS is required (1.4). HTTP is accepted only outside production,
 * because local development usually runs on `http://localhost`; see the
 * open question in `docs/plans/1.4_viewing_user_data.md`.
 */
const publicApiBaseUrl = () =>
  Joi.string()
    .required()
    .custom((value: string, helpers) => {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        return helpers.error('string.baseUrl');
      }
      if (url.search || url.hash || url.username || url.password) {
        return helpers.error('string.baseUrl');
      }
      // `ancestors[0]` is the whole env object being validated.
      const [env] = helpers.state.ancestors as Partial<Config>[];
      const httpAllowed = env.NODE_ENV !== 'production';
      if (
        url.protocol !== 'https:' &&
        !(httpAllowed && url.protocol === 'http:')
      ) {
        return helpers.error('string.httpsOnly');
      }
      return value.replace(/\/+$/, '');
    })
    .messages({
      'string.baseUrl':
        '{{#label}} must be an absolute URL without query, fragment or credentials',
      'string.httpsOnly': '{{#label}} must use https',
    });

/**
 * `TRUST_PROXY`, checked with the same parser `createFastifyOptions()` uses.
 * The value stays text on purpose: Fastify's options are built before
 * `ConfigService` exists, so they parse `process.env.TRUST_PROXY` themselves.
 */
const trustProxySetting = () =>
  Joi.string()
    .empty('')
    .optional()
    .custom((value: string) => {
      parseTrustProxy(value);
      return value;
    })
    // The parser's own message: it names the variable and the valid formats.
    .messages({ 'any.custom': '{{#error.message}}' });

/** A cursor key id: short, non-secret, safe to put into the cursor payload. */
const CURSOR_KID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * The top-level keys of a JSON object, in order and with repeats.
 * `JSON.parse` silently keeps the last value of a repeated key, so a
 * duplicate `kid` can't be seen in the parsed object. Call it only on text
 * already known to be a flat object of strings: then the string tokens
 * alternate key, value, so every even token is a key.
 */
function jsonObjectKeys(text: string): string[] {
  const tokens = text.match(/"(?:[^"\\]|\\.)*"/g) ?? [];
  // `JSON.parse` decodes escapes, so `"k\u0031"` and `"k1"` are the same kid.
  return tokens
    .filter((_, index) => index % 2 === 0)
    .map((token) => JSON.parse(token) as string);
}

/**
 * A key ring that signs a list cursor (the user list in 1.7, the
 * transformation history in 2.3), as a JSON object
 * `{"<kid>":"<secret>", ...}`, e.g. `{"k1":"...","k2":"..."}`. Converted to a
 * `Map` so a `kid` like `constructor` never hits `Object.prototype`.
 *
 * Several keys exist for rotation: new cursors use the active one, older
 * ones still verify cursors they signed until those expire. Each secret
 * follows the same rules as `secretKey()`: not blank, at least 32 bytes.
 *
 * The theory names a key ring but no format; JSON was chosen here and must
 * be confirmed with the course mentor (see the 1.7 plan, Notes).
 */
const cursorKeyRing = () =>
  Joi.string()
    .required()
    .custom((value: string, helpers) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        return helpers.error('keyRing.format');
      }
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return helpers.error('keyRing.format');
      }

      const entries = Object.entries(parsed as Record<string, unknown>);
      if (entries.length === 0) {
        return helpers.error('keyRing.empty');
      }
      for (const [kid, secret] of entries) {
        // Errors name the kid only: the secret must never reach the log.
        if (!CURSOR_KID_PATTERN.test(kid)) {
          return helpers.error('keyRing.kid');
        }
        if (typeof secret !== 'string') {
          return helpers.error('keyRing.format');
        }
        if (secret.trim() === '') {
          return helpers.error('keyRing.blank', { kid });
        }
        if (Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) {
          return helpers.error('keyRing.minBytes', {
            kid,
            limit: MIN_SECRET_BYTES,
          });
        }
      }

      const kids = jsonObjectKeys(value);
      const duplicate = kids.find((kid, index) => kids.indexOf(kid) !== index);
      if (duplicate !== undefined) {
        return helpers.error('keyRing.duplicateKid', { kid: duplicate });
      }

      return new Map(entries as [string, string][]);
    })
    .messages({
      'keyRing.format':
        '{{#label}} must be a JSON object of key ids to secret strings',
      'keyRing.empty': '{{#label}} must contain at least one key',
      'keyRing.kid':
        '{{#label}} key ids must be 1-32 letters, digits, "_" or "-"',
      'keyRing.blank': '{{#label}} key {{#kid}} must not be only whitespace',
      'keyRing.minBytes':
        '{{#label}} key {{#kid}} must be at least {{#limit}} bytes long',
      'keyRing.duplicateKid': '{{#label}} has the key id {{#kid}} twice',
    });

/** A setting required only by the S3 storage driver. */
const s3Setting = (schema: Joi.StringSchema) =>
  schema.when('STORAGE_DRIVER', {
    is: 's3',
    then: Joi.required(),
    otherwise: Joi.optional(),
  });

/**
 * Keys that must never share a value (1.2: "a shared key for access, refresh,
 * and the email challenge is forbidden"). With one key, a token signed for
 * one purpose would verify for another, e.g. a refresh token passing the
 * access check if `token_use` were ever skipped. The registration and
 * email-change keys (1.5: "the keys are not combined") and the deletion key
 * (1.6: it "does not match the JWT, registration, login, or email-change
 * key") are included so a code made for one flow never verifies in another.
 */
const SECRET_KEYS = [
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'LOGIN_CHALLENGE_HMAC_KEY',
  'REGISTRATION_CHALLENGE_HMAC_KEY',
  'AUDIT_LOG_HMAC_KEY',
  'EMAIL_CHANGE_HMAC_KEY',
  'DELETION_CHALLENGE_HMAC_KEY',
] as const satisfies readonly (keyof Config)[];

/**
 * Each cursor key ring and the setting that names its active key. A cursor
 * of one list must never verify as a cursor of another, so each list has
 * its own ring (1.7, 2.3).
 */
const CURSOR_KEY_RINGS = [
  {
    ring: 'USER_LIST_CURSOR_HMAC_KEYS',
    activeKid: 'USER_LIST_CURSOR_ACTIVE_KEY_ID',
  },
  {
    ring: 'TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS',
    activeKid: 'TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID',
  },
] as const satisfies readonly {
  ring: keyof Config;
  activeKid: keyof Config;
}[];

/**
 * Names of the first two places that hold the same secret, or `null`. The
 * cursor keys (1.7, 2.3) take part too, each named by its `kid`: they must
 * not match the JWT and challenge keys, the other ring, or each other.
 */
function findSharedSecretKeys(
  config: Pick<
    Config,
    (typeof SECRET_KEYS)[number] | (typeof CURSOR_KEY_RINGS)[number]['ring']
  >,
): [string, string] | null {
  const secrets: [name: string, value: string][] = [
    ...SECRET_KEYS.map((key): [string, string] => [key, config[key]]),
    ...CURSOR_KEY_RINGS.flatMap(({ ring }) =>
      [...config[ring]].map(([kid, value]): [string, string] => [
        `${ring} key ${kid}`,
        value,
      ]),
    ),
  ];
  const seen = new Map<string, string>();
  for (const [name, value] of secrets) {
    const other = seen.get(value);
    if (other) {
      return [other, name];
    }
    seen.set(value, name);
  }
  return null;
}

export const configValidationSchema = Joi.object<Config>({
  PORT: Joi.number().port().required(),
  // Not `0.0.0.0`: that would open a local app to everyone on its network.
  HOST: Joi.string().hostname().optional().default('localhost'),
  NODE_ENV: Joi.string().valid('development', 'production', 'test').required(),

  /**
   * Proxies in front of the app. Not set: trust nobody.
   */
  TRUST_PROXY: trustProxySetting(),

  /**
   * Throttler options
   */
  THROTTLE_GLOBAL_TTL: Joi.number().optional().default(10000),
  THROTTLE_GLOBAL_LIMIT: Joi.number().optional().default(10),
  THROTTLE_REGISTRATION_TTL: Joi.number().optional().default(60000),
  THROTTLE_REGISTRATION_LIMIT: Joi.number().optional().default(5),
  // task.md: no more than 30 login requests per minute from one IP.
  THROTTLE_LOGIN_TTL: Joi.number().optional().default(60000),
  THROTTLE_LOGIN_LIMIT: Joi.number().optional().default(30),
  // 1.4: reading a user's profile and photo, per user per minute.
  THROTTLE_USERS_READ_TTL: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(60000),
  THROTTLE_USERS_READ_SELF_LIMIT: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(120),
  THROTTLE_USERS_READ_FOREIGN_LIMIT: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(60),
  // 1.5: changing requests (PATCH, photo upload and removal), per user.
  THROTTLE_USERS_WRITE_TTL: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(3600000),
  THROTTLE_USERS_WRITE_LIMIT: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(30),
  // 1.5: email-change emails (start and resend), per user. The 60 s pause
  // between emails is part of the API contract, not a setting.
  THROTTLE_EMAIL_CHANGE_TTL: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(3600000),
  THROTTLE_EMAIL_CHANGE_LIMIT: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(5),
  // 1.6: deletion-challenge emails (start and resend), per user. The 60 s
  // pause between emails is part of the API contract, not a setting.
  THROTTLE_DELETION_CHALLENGE_TTL: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(3600000),
  THROTTLE_DELETION_CHALLENGE_LIMIT: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(5),
  // 1.6: the deletion job status endpoint, per IP per minute.
  THROTTLE_DELETION_STATUS_TTL: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(60000),
  THROTTLE_DELETION_STATUS_LIMIT: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(60),
  // 1.7: the user list, per actor and per IP, one shared window.
  THROTTLE_USERS_LIST_TTL: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(60000),
  THROTTLE_USERS_LIST_ACTOR_LIMIT: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(60),
  THROTTLE_USERS_LIST_IP_LIMIT: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(120),
  // 2.3: both transformation history routes, per actor, one shared counter.
  THROTTLE_TRANSFORMATION_HISTORY_TTL: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(60000),
  THROTTLE_TRANSFORMATION_HISTORY_LIMIT: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(60),

  /**
   * Registration options
   */
  REGISTRATION_EMAIL_CONFIRMATION_ENABLED: Joi.boolean()
    .optional()
    .default(false),
  REGISTRATION_EMAIL_CONFIRMATION_METHOD: Joi.string()
    .valid('otp', 'magic_link')
    .optional()
    .default('otp'),
  REGISTRATION_CHALLENGE_HMAC_KEY: secretKey(),
  REGISTRATION_CONFIRM_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .when('REGISTRATION_EMAIL_CONFIRMATION_METHOD', {
      is: 'magic_link',
      then: Joi.required(),
      otherwise: Joi.optional(),
    }),

  /**
   * Authentication options (1.2)
   */
  JWT_ACCESS_SECRET: secretKey(),
  JWT_REFRESH_SECRET: secretKey(),
  JWT_ISSUER: Joi.string().required(),
  JWT_AUDIENCE: Joi.string().required(),
  LOGIN_EMAIL_CONFIRMATION_ENABLED: Joi.boolean().optional().default(false),
  LOGIN_EMAIL_CONFIRMATION_METHOD: Joi.string()
    .valid('otp', 'magic_link')
    .optional()
    .default('otp'),
  LOGIN_CHALLENGE_HMAC_KEY: secretKey(),
  AUDIT_LOG_HMAC_KEY: secretKey(),
  LOGIN_CONFIRM_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .when('LOGIN_EMAIL_CONFIRMATION_METHOD', {
      is: 'magic_link',
      then: Joi.required(),
      otherwise: Joi.optional(),
    }),
  TRUSTED_ORIGINS: originList(),
  AUTH_COOKIE_SAME_SITE: Joi.string()
    .valid('strict', 'none')
    .optional()
    .default('strict'),

  /**
   * Email change options (1.5)
   */
  EMAIL_CHANGE_METHOD: Joi.string()
    .valid('otp', 'magic_link')
    .optional()
    .default('otp'),
  EMAIL_CHANGE_HMAC_KEY: secretKey(),
  EMAIL_CHANGE_CONFIRM_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .when('EMAIL_CHANGE_METHOD', {
      is: 'magic_link',
      then: Joi.required(),
      otherwise: Joi.optional(),
    }),

  /**
   * User deletion options (1.6)
   */
  DELETION_CONFIRMATION_METHOD: Joi.string()
    .valid('otp', 'magic_link')
    .optional()
    .default('otp'),
  DELETION_CHALLENGE_HMAC_KEY: secretKey(),
  DELETION_CONFIRM_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .when('DELETION_CONFIRMATION_METHOD', {
      is: 'magic_link',
      then: Joi.required(),
      otherwise: Joi.optional(),
    }),
  // How long a worker owns a claimed job before another may take it over.
  DELETION_WORKER_LEASE_SECONDS: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(300),

  /**
   * User list options (1.7). Must be present in the key ring (checked on
   * the whole object below, after the ring is parsed).
   */
  USER_LIST_CURSOR_ACTIVE_KEY_ID: Joi.string()
    .pattern(CURSOR_KID_PATTERN)
    .required(),
  USER_LIST_CURSOR_HMAC_KEYS: cursorKeyRing(),

  /**
   * RBAC options
   */
  RBAC_BOOTSTRAP_ADMIN_USER_ID: Joi.string().uuid().optional(),

  /**
   * Public API address (1.4): the base of `photoUrl`
   */
  PUBLIC_API_BASE_URL: publicApiBaseUrl(),

  /**
   * File storage (StorageAdapter). No default: the app must not silently
   * fall back to the local disk. `local` is for development and test
   * stands only (task.md), so production must use `s3`.
   */
  STORAGE_DRIVER: Joi.string()
    .valid('local', 's3')
    .required()
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.invalid('local').messages({
        // Removing `local` leaves `s3` as the only allowed value, so Joi
        // reports `any.only`.
        'any.only': '{{#label}} must be s3 in production',
      }),
    }),
  STORAGE_LOCAL_DIR: Joi.string().when('STORAGE_DRIVER', {
    is: 'local',
    then: Joi.required(),
    otherwise: Joi.optional(),
  }),
  // Omitted for AWS S3; set for MinIO or another S3-compatible service.
  STORAGE_S3_ENDPOINT: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .optional(),
  STORAGE_S3_REGION: s3Setting(Joi.string()),
  STORAGE_S3_BUCKET: s3Setting(Joi.string()),
  STORAGE_S3_ACCESS_KEY_ID: s3Setting(Joi.string()),
  STORAGE_S3_SECRET_ACCESS_KEY: s3Setting(Joi.string()),

  /**
   * File transformation core (2.0). The temp folder has no default, like
   * `STORAGE_LOCAL_DIR`: where private files go is an explicit choice.
   * The timeout can be lowered but not raised above the task.md limit.
   * No waiting at all (0) is a valid choice: a busy pool answers 503 at once.
   */
  TRANSFORMATION_TMP_DIR: Joi.string().trim().required(),
  TRANSFORMATION_TIMEOUT_MS: Joi.number()
    .integer()
    .positive()
    .max(MAX_TRANSFORMATION_TIMEOUT_MS)
    .optional()
    .default(MAX_TRANSFORMATION_TIMEOUT_MS),
  TRANSFORMATION_WORKER_POOL_SIZE: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(2),
  TRANSFORMATION_MAX_WAITING: Joi.number()
    .integer()
    .min(0)
    .max(MAX_TRANSFORMATION_MAX_WAITING)
    .optional()
    .default(DEFAULT_TRANSFORMATION_MAX_WAITING),
  TRANSFORMATION_WORKER_MAX_HEAP_MB: Joi.number()
    .integer()
    .min(MIN_TRANSFORMATION_WORKER_MAX_HEAP_MB)
    .max(MAX_TRANSFORMATION_WORKER_MAX_HEAP_MB)
    .optional()
    .default(DEFAULT_TRANSFORMATION_WORKER_MAX_HEAP_MB),

  /**
   * Transformation history (2.3). The cursor has its own key ring, so a
   * user-list cursor can never pass as a history cursor. The active key
   * must be in the ring (checked on the whole object below).
   */
  TRANSFORMATION_HISTORY_RETENTION_DAYS: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(DEFAULT_HISTORY_RETENTION_DAYS),
  TRANSFORMATION_HISTORY_CLEANUP_BATCH_SIZE: Joi.number()
    .integer()
    .positive()
    .max(MAX_HISTORY_CLEANUP_BATCH_SIZE)
    .optional()
    .default(DEFAULT_HISTORY_CLEANUP_BATCH_SIZE),
  TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS: Joi.number()
    .integer()
    .positive()
    .max(MAX_TIMER_DELAY_MS)
    .optional()
    .default(DEFAULT_HISTORY_CLEANUP_INTERVAL_MS),
  TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID: Joi.string()
    .pattern(CURSOR_KID_PATTERN)
    .required(),
  TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS: cursorKeyRing(),

  /**
   * Saving transformation results (2.4). The saved files go through the
   * `STORAGE_*` adapter above; these settings only add their lifetime and
   * the two background jobs. The waiting area has no default, like the
   * temp folder: where private files go is an explicit choice. The pending
   * age must be longer than the save interval (checked on the whole object
   * below), so a row gets at least one retry before it becomes `error`.
   */
  TRANSFORMATION_SAVE_PENDING_DIR: Joi.string().trim().required(),
  TRANSFORMATION_SAVE_INTERVAL_MS: Joi.number()
    .integer()
    .positive()
    .max(MAX_TIMER_DELAY_MS)
    .optional()
    .default(DEFAULT_SAVE_INTERVAL_MS),
  TRANSFORMATION_SAVE_BATCH_SIZE: Joi.number()
    .integer()
    .positive()
    .max(MAX_SAVE_BATCH_SIZE)
    .optional()
    .default(DEFAULT_SAVE_BATCH_SIZE),
  TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(DEFAULT_SAVE_PENDING_MAX_AGE_MS),
  TRANSFORMATION_SAVED_FILE_RETENTION_DAYS: Joi.number()
    .integer()
    .positive()
    .optional()
    .default(DEFAULT_SAVED_FILE_RETENTION_DAYS),
  TRANSFORMATION_SAVED_FILE_CLEANUP_INTERVAL_MS: Joi.number()
    .integer()
    .positive()
    .max(MAX_TIMER_DELAY_MS)
    .optional()
    .default(DEFAULT_SAVED_FILE_CLEANUP_INTERVAL_MS),
  TRANSFORMATION_SAVED_FILE_CLEANUP_BATCH_SIZE: Joi.number()
    .integer()
    .positive()
    .max(MAX_SAVED_FILE_CLEANUP_BATCH_SIZE)
    .optional()
    .default(DEFAULT_SAVED_FILE_CLEANUP_BATCH_SIZE),

  /**
   * Text format transformation (2.1). One input limit per source format,
   * so e.g. YAML (costlier to parse) can get a lower limit than CSV. The
   * result limit, like the timeout, can be lowered but not raised above
   * the theory's 50 MiB.
   */
  TRANSFORMATION_TEXT_CSV_MAX_BYTES: byteLimit(DEFAULT_TEXT_INPUT_MAX_BYTES),
  TRANSFORMATION_TEXT_JSON_MAX_BYTES: byteLimit(DEFAULT_TEXT_INPUT_MAX_BYTES),
  TRANSFORMATION_TEXT_XML_MAX_BYTES: byteLimit(DEFAULT_TEXT_INPUT_MAX_BYTES),
  TRANSFORMATION_TEXT_YAML_MAX_BYTES: byteLimit(DEFAULT_TEXT_INPUT_MAX_BYTES),
  TRANSFORMATION_TEXT_RESULT_MAX_BYTES: byteLimit(MAX_TEXT_RESULT_BYTES).max(
    MAX_TEXT_RESULT_BYTES,
  ),

  /**
   * Image transformation (2.2). One input limit per source format, so e.g.
   * SVG (costlier to draw) can get a lower limit than PNG. The result limit
   * has no upper bound here, unlike the text one: the docs set none, and
   * the 16,777,216-pixel limit already keeps a result from growing freely.
   */
  TRANSFORMATION_IMAGE_PNG_MAX_BYTES: byteLimit(DEFAULT_IMAGE_INPUT_MAX_BYTES),
  TRANSFORMATION_IMAGE_JPEG_MAX_BYTES: byteLimit(DEFAULT_IMAGE_INPUT_MAX_BYTES),
  TRANSFORMATION_IMAGE_SVG_MAX_BYTES: byteLimit(DEFAULT_IMAGE_INPUT_MAX_BYTES),
  TRANSFORMATION_IMAGE_RESULT_MAX_BYTES: byteLimit(
    DEFAULT_IMAGE_RESULT_MAX_BYTES,
  ),

  /**
   * SMTP options
   */
  SMTP_HOST: Joi.string().hostname().required(),
  SMTP_PORT: Joi.number().port().required(),
  SMTP_SECURE: Joi.boolean().optional().default(false),
  SMTP_USER: Joi.string().optional(),
  SMTP_PASSWORD: Joi.string().when('SMTP_USER', {
    is: Joi.exist(),
    then: Joi.required(),
    otherwise: Joi.forbidden(),
  }),
  SMTP_FROM: Joi.string().required(),

  /**
   * PostgreSQL database options
   */
  POSTGRES_HOST: Joi.string().hostname().required(),
  POSTGRES_PORT: Joi.number().port().required(),
  POSTGRES_USER: Joi.string().required(),
  POSTGRES_PASSWORD: Joi.string().required(),
  POSTGRES_DB: Joi.string().required(),
  // Theory 0.1: production changes its schema only by migrations. An
  // automatic sync could drop a column together with its data.
  POSTGRES_SYNCHRONIZE: Joi.boolean()
    .optional()
    .default(false)
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.invalid(true).messages({
        'any.invalid': '{{#label}} must be false in production',
      }),
    }),
  POSTGRES_LOGGING: Joi.boolean().optional().default(false),
  POSTGRES_MIGRATIONS_RUN: Joi.boolean().optional().default(false),
})
  .custom((config: Config, helpers) => {
    const shared = findSharedSecretKeys(config);
    return shared
      ? helpers.error('object.sharedSecret', { keys: shared.join(' and ') })
      : config;
  })
  .custom((config: Config, helpers) => {
    // New cursors are signed with the active key, so it must be in the ring.
    const missing = CURSOR_KEY_RINGS.find(
      ({ ring, activeKid }) => !config[ring].has(config[activeKid]),
    );
    return missing
      ? helpers.error('object.activeCursorKeyMissing', missing)
      : config;
  })
  .custom((config: Config, helpers) =>
    // `SameSite=None` exists only for a frontend on another site. Without a
    // trusted origin it would just weaken the cookies for nothing.
    config.AUTH_COOKIE_SAME_SITE === 'none' &&
    config.TRUSTED_ORIGINS.length === 0
      ? helpers.error('object.sameSiteWithoutOrigin')
      : config,
  )
  .custom((config: Config, helpers) => {
    const overlap = findOverlappingDirs(config);
    return overlap
      ? helpers.error('object.dirsOverlap', { a: overlap[0], b: overlap[1] })
      : config;
  })
  .custom((config: Config, helpers) =>
    config.TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS <=
    config.TRANSFORMATION_SAVE_INTERVAL_MS
      ? helpers.error('object.savePendingMaxAgeTooShort')
      : config,
  )
  .messages({
    // Names the variables only: the error goes to the startup log, so it
    // must never contain the key values.
    'object.sharedSecret': '{{#keys}} must be different keys',
    'object.activeCursorKeyMissing':
      '{{#activeKid}} must be a key id in {{#ring}}',
    'object.sameSiteWithoutOrigin':
      'AUTH_COOKIE_SAME_SITE=none needs at least one TRUSTED_ORIGINS entry',
    'object.dirsOverlap': '{{#a}} and {{#b}} must not be or contain each other',
    'object.savePendingMaxAgeTooShort':
      'TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS must be greater than TRANSFORMATION_SAVE_INTERVAL_MS',
  });
