/** How an email step delivers its secret: a 6-digit code or a link. */
export type EmailConfirmationMethod = 'otp' | 'magic_link';

/** The `SameSite` value of the auth cookies (1.2, "Cookies, CORS, and CSRF"). */
export type AuthCookieSameSite = 'strict' | 'none';

/** Which StorageAdapter keeps files (task.md, "File storage layer"). */
export type StorageDriver = 'local' | 's3';

export interface Config {
  PORT: number;
  /** The address the HTTP server listens on; `localhost` by default. */
  HOST: string;
  NODE_ENV: 'development' | 'production' | 'test';

  /**
   * Proxies allowed to name the client in `X-Forwarded-For`: a hop count or
   * a list of IPs/CIDRs. Raw text: `createFastifyOptions()` reads it with
   * `parseTrustProxy()`. Not set: trust nobody.
   */
  TRUST_PROXY?: string;

  /**
   * Throttler options
   */
  THROTTLE_GLOBAL_TTL?: number;
  THROTTLE_GLOBAL_LIMIT?: number;
  THROTTLE_REGISTRATION_TTL?: number;
  THROTTLE_REGISTRATION_LIMIT?: number;
  THROTTLE_LOGIN_TTL?: number;
  THROTTLE_LOGIN_LIMIT?: number;
  /** Window of the per-user read limits on `GET /users/{userId}[/photo]`, ms. */
  THROTTLE_USERS_READ_TTL?: number;
  /** Reads of one's own profile and photo per window (theory 1.4: 120). */
  THROTTLE_USERS_READ_SELF_LIMIT?: number;
  /** Reads of someone else's profile and photo per window (theory 1.4: 60). */
  THROTTLE_USERS_READ_FOREIGN_LIMIT?: number;
  /** Window of the per-user limit on PATCH and photo changes, ms. */
  THROTTLE_USERS_WRITE_TTL?: number;
  /** Changing requests per window (theory 1.5: 30 per hour). */
  THROTTLE_USERS_WRITE_LIMIT?: number;
  /** Window of the per-user limit on email-change emails, ms. */
  THROTTLE_EMAIL_CHANGE_TTL?: number;
  /** Email-change emails (start + resend) per window (theory 1.5: 5 per hour). */
  THROTTLE_EMAIL_CHANGE_LIMIT?: number;
  /** Window of the per-user limit on deletion-challenge emails, ms. */
  THROTTLE_DELETION_CHALLENGE_TTL?: number;
  /** Deletion-challenge emails (start + resend) per window (theory 1.6: 5 per hour). */
  THROTTLE_DELETION_CHALLENGE_LIMIT?: number;
  /** Window of the per-IP limit on the deletion job status endpoint, ms. */
  THROTTLE_DELETION_STATUS_TTL?: number;
  /** Status requests per window (theory 1.6: 60 per minute). */
  THROTTLE_DELETION_STATUS_LIMIT?: number;
  /** Window of both user-list limits (per actor and per IP), ms. */
  THROTTLE_USERS_LIST_TTL?: number;
  /** List requests per actor per window (theory 1.7: 60 per minute). */
  THROTTLE_USERS_LIST_ACTOR_LIMIT?: number;
  /** List requests per IP per window (theory 1.7: 120 per minute). */
  THROTTLE_USERS_LIST_IP_LIMIT?: number;
  /** Window of the per-actor transformation history limit, ms. */
  THROTTLE_TRANSFORMATION_HISTORY_TTL?: number;
  /** History requests per actor per window, Self and Admin together (theory 2.3: 60 per minute). */
  THROTTLE_TRANSFORMATION_HISTORY_LIMIT?: number;

  /**
   * Registration options
   */
  REGISTRATION_EMAIL_CONFIRMATION_ENABLED?: boolean;
  REGISTRATION_EMAIL_CONFIRMATION_METHOD: EmailConfirmationMethod;
  REGISTRATION_CHALLENGE_HMAC_KEY: string;
  REGISTRATION_CONFIRM_URL?: string;

  /**
   * Authentication options (1.2)
   */
  /** Signs access tokens (HS256). At least 32 bytes. */
  JWT_ACCESS_SECRET: string;
  /** Signs refresh tokens (HS256). At least 32 bytes. */
  JWT_REFRESH_SECRET: string;
  /** The `iss` claim, set on issue and checked on verify. */
  JWT_ISSUER: string;
  /** The `aud` claim, set on issue and checked on verify. */
  JWT_AUDIENCE: string;
  /** Turns on the email step after a correct password at login. */
  LOGIN_EMAIL_CONFIRMATION_ENABLED: boolean;
  /** The single method the server uses for new login attempts. */
  LOGIN_EMAIL_CONFIRMATION_METHOD: EmailConfirmationMethod;
  /** HMAC-SHA256 key for login codes and link secrets. At least 32 bytes. */
  LOGIN_CHALLENGE_HMAC_KEY: string;
  /**
   * HMAC-SHA256 key for the log identifier of an unknown email, so attacks
   * can be correlated without logging the address. Also hashes the keys of
   * the shared rate-limit counters, so all instances need the same value.
   * At least 32 bytes.
   */
  AUDIT_LOG_HMAC_KEY: string;
  /** Page the login magic link opens; the token goes after `#`. */
  LOGIN_CONFIRM_URL?: string;
  /**
   * Exact origins of trusted frontends on another origin (CORS and CSRF).
   * Empty when the frontend and the API share one origin.
   */
  TRUSTED_ORIGINS: string[];
  /**
   * `SameSite` of both auth cookies. `strict` (default) for the same origin
   * or a same-site frontend; `none` only for a frontend on another site.
   */
  AUTH_COOKIE_SAME_SITE: AuthCookieSameSite;

  /**
   * Email change options (1.5)
   */
  /** The single method the server uses for new email-change challenges. */
  EMAIL_CHANGE_METHOD: EmailConfirmationMethod;
  /** HMAC-SHA256 key for email-change codes and link secrets. At least 32 bytes. */
  EMAIL_CHANGE_HMAC_KEY: string;
  /** Page the email-change magic link opens; the token goes after `#`. */
  EMAIL_CHANGE_CONFIRM_URL?: string;

  /**
   * User deletion options (1.6)
   */
  /** The single method the server uses for new deletion challenges. */
  DELETION_CONFIRMATION_METHOD: EmailConfirmationMethod;
  /** HMAC-SHA256 key for deletion codes and link secrets. At least 32 bytes. */
  DELETION_CHALLENGE_HMAC_KEY: string;
  /** Page the deletion magic link opens; the token goes after `#`. */
  DELETION_CONFIRM_URL?: string;
  /** How long a worker owns a claimed deletion job, seconds (theory 1.6: 300). */
  DELETION_WORKER_LEASE_SECONDS: number;

  /**
   * User list options (1.7)
   */
  /** The `kid` that signs new list cursors. Must be in the key ring. */
  USER_LIST_CURSOR_ACTIVE_KEY_ID: string;
  /**
   * The cursor key ring: `kid` → HMAC-SHA256 secret (at least 32 bytes
   * each). Set as a JSON object in the env, parsed into a `Map`.
   */
  USER_LIST_CURSOR_HMAC_KEYS: ReadonlyMap<string, string>;

  /**
   * RBAC options
   */
  /**
   * The user who gets the `admin` role during the one-time RBAC bootstrap.
   * Optional: while it is unset or the user doesn't exist, the bootstrap is
   * skipped and retried on the next start.
   */
  RBAC_BOOTSTRAP_ADMIN_USER_ID?: string;

  /**
   * Public API options (1.4)
   */
  /**
   * The address clients use to reach this API, without a trailing slash.
   * `photoUrl` = this + `/users/{id}/photo`, and `CsrfGuard` takes the API's
   * own origin from it. HTTPS; HTTP only outside production.
   */
  PUBLIC_API_BASE_URL: string;

  /**
   * File storage options (StorageAdapter)
   */
  /** `local` (development and test stands only) or `s3` (production). */
  STORAGE_DRIVER: StorageDriver;
  /** Folder for the `local` driver. Required when the driver is `local`. */
  STORAGE_LOCAL_DIR?: string;
  /** Custom S3 endpoint, e.g. MinIO. Omit for AWS S3. */
  STORAGE_S3_ENDPOINT?: string;
  /** The rest are required when the driver is `s3`. */
  STORAGE_S3_REGION?: string;
  STORAGE_S3_BUCKET?: string;
  STORAGE_S3_ACCESS_KEY_ID?: string;
  STORAGE_S3_SECRET_ACCESS_KEY?: string;

  /**
   * File transformation core (2.0)
   */
  /**
   * Private folder for temporary results. Never served publicly; must not
   * be, contain or sit inside `STORAGE_LOCAL_DIR`.
   */
  TRANSFORMATION_TMP_DIR: string;
  /** Hard limit of one transformation, ms (task.md: 30 s → 504). */
  TRANSFORMATION_TIMEOUT_MS: number;
  /** Number of worker processes that run transformers outside the app. */
  TRANSFORMATION_WORKER_POOL_SIZE: number;
  /** Jobs that may wait for a free process (503 above it); 0: none wait. */
  TRANSFORMATION_MAX_WAITING: number;
  /**
   * Heap limit of one worker process, MiB (413 above it). The processes
   * together can use this times `TRANSFORMATION_WORKER_POOL_SIZE`.
   */
  TRANSFORMATION_WORKER_MAX_HEAP_MB: number;

  /**
   * Transformation history options (2.3)
   */
  /** History rows older than this are deleted, days (theory 2.3: 90). */
  TRANSFORMATION_HISTORY_RETENTION_DAYS: number;
  /** Rows deleted per batch by the retention cleanup (100, at most 1000). */
  TRANSFORMATION_HISTORY_CLEANUP_BATCH_SIZE: number;
  /** How often the retention cleanup runs, ms (task.md: every 24 hours). */
  TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS: number;
  /** The `kid` that signs new history cursors. Must be in the key ring. */
  TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID: string;
  /**
   * The history cursor key ring: `kid` → HMAC-SHA256 secret (at least 32
   * bytes each, none shared with any other key). JSON in the env, a `Map` here.
   */
  TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS: ReadonlyMap<string, string>;

  /**
   * Saving transformation results options (2.4). The files themselves go
   * through the `STORAGE_*` adapter.
   */
  /**
   * Private folder for copies of results waiting to be saved, on this
   * instance's own disk: each instance saves only the copies in its folder.
   * Must not overlap `STORAGE_LOCAL_DIR` or `TRANSFORMATION_TMP_DIR`.
   */
  TRANSFORMATION_SAVE_PENDING_DIR: string;
  /** How often the save worker runs, ms (10 s by default, our choice). */
  TRANSFORMATION_SAVE_INTERVAL_MS: number;
  /** Waiting copies the save worker saves per run (10, at most 100). */
  TRANSFORMATION_SAVE_BATCH_SIZE: number;
  /**
   * A `pending` row older than this becomes `error`, ms (24 h by default,
   * plan 2.4 Note 5). Greater than `TRANSFORMATION_SAVE_INTERVAL_MS`.
   */
  TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS: number;
  /** How long a saved result is kept, days (theory 2.4: 90). */
  TRANSFORMATION_SAVED_FILE_RETENTION_DAYS: number;
  /** How often the saved-file cleanup runs, ms (task.md: every 24 hours). */
  TRANSFORMATION_SAVED_FILE_CLEANUP_INTERVAL_MS: number;
  /** Expired saved files deleted per batch (100, at most 1000). */
  TRANSFORMATION_SAVED_FILE_CLEANUP_BATCH_SIZE: number;

  /**
   * Text format transformation options (2.1)
   */
  /** Largest CSV input, bytes (theory 2.1: 10 MiB by default → 413). */
  TRANSFORMATION_TEXT_CSV_MAX_BYTES: number;
  /** Largest JSON input, bytes (theory 2.1: 10 MiB by default → 413). */
  TRANSFORMATION_TEXT_JSON_MAX_BYTES: number;
  /** Largest XML input, bytes (theory 2.1: 10 MiB by default → 413). */
  TRANSFORMATION_TEXT_XML_MAX_BYTES: number;
  /** Largest YAML input, bytes (theory 2.1: 10 MiB by default → 413). */
  TRANSFORMATION_TEXT_YAML_MAX_BYTES: number;
  /** Largest converted result, bytes; at most 50 MiB (theory 2.1 → 413). */
  TRANSFORMATION_TEXT_RESULT_MAX_BYTES: number;

  /**
   * Image transformation options (2.2)
   */
  /** Largest PNG input, bytes (theory 2.2: 10 MiB by default → 413). */
  TRANSFORMATION_IMAGE_PNG_MAX_BYTES: number;
  /** Largest JPEG input, bytes (theory 2.2: 10 MiB by default → 413). */
  TRANSFORMATION_IMAGE_JPEG_MAX_BYTES: number;
  /** Largest SVG input, bytes (theory 2.2: 10 MiB by default → 413). */
  TRANSFORMATION_IMAGE_SVG_MAX_BYTES: number;
  /** Largest converted image, bytes (50 MiB by default, our choice → 413). */
  TRANSFORMATION_IMAGE_RESULT_MAX_BYTES: number;

  /**
   * SMTP options
   */
  SMTP_HOST: string;
  SMTP_PORT: number;
  SMTP_SECURE?: boolean;
  SMTP_USER?: string;
  SMTP_PASSWORD?: string;
  SMTP_FROM: string;

  /**
   * PostgreSQL database options
   */
  POSTGRES_HOST: string;
  POSTGRES_PORT: number;
  POSTGRES_USER: string;
  POSTGRES_PASSWORD: string;
  POSTGRES_DB: string;
  POSTGRES_SYNCHRONIZE?: boolean;
  POSTGRES_LOGGING?: boolean;
  POSTGRES_MIGRATIONS_RUN?: boolean;
}
