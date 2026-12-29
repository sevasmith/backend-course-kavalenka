import { Config } from './config.types';
import { configValidationSchema } from './config.validation';

/**
 * Validates a config expected to be valid and returns the parsed values.
 * `validate()` types `value` as `any` when there is an error; checking the
 * error first narrows it to `Config`.
 */
const parse = (env: Record<string, string | undefined>): Config => {
  const result = configValidationSchema.validate(env);
  if (result.error) {
    throw result.error;
  }
  return result.value;
};

describe('configValidationSchema', () => {
  const validEnv = {
    PORT: '3007',
    NODE_ENV: 'test',
    REGISTRATION_CHALLENGE_HMAC_KEY: 'x'.repeat(32),
    JWT_ACCESS_SECRET: 'a'.repeat(32),
    JWT_REFRESH_SECRET: 'r'.repeat(32),
    LOGIN_CHALLENGE_HMAC_KEY: 'l'.repeat(32),
    AUDIT_LOG_HMAC_KEY: 'g'.repeat(32),
    EMAIL_CHANGE_HMAC_KEY: 'e'.repeat(32),
    DELETION_CHALLENGE_HMAC_KEY: 'd'.repeat(32),
    USER_LIST_CURSOR_ACTIVE_KEY_ID: 'k1',
    USER_LIST_CURSOR_HMAC_KEYS: JSON.stringify({ k1: 'c'.repeat(32) }),
    TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID: 'h1',
    TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS: JSON.stringify({
      h1: 'h'.repeat(32),
    }),
    JWT_ISSUER: 'test-issuer',
    JWT_AUDIENCE: 'test-audience',
    SMTP_HOST: 'localhost',
    SMTP_PORT: '1025',
    SMTP_FROM: 'no-reply@example.com',
    POSTGRES_HOST: 'localhost',
    POSTGRES_PORT: '5432',
    POSTGRES_USER: 'postgres',
    POSTGRES_PASSWORD: 'postgres',
    POSTGRES_DB: 'app',
    PUBLIC_API_BASE_URL: 'https://api.example.test',
    STORAGE_DRIVER: 'local',
    STORAGE_LOCAL_DIR: './storage',
    TRANSFORMATION_TMP_DIR: './tmp/transformations',
    TRANSFORMATION_SAVE_PENDING_DIR: './tmp/transformations-pending',
  };

  const s3Env = {
    ...validEnv,
    STORAGE_DRIVER: 's3',
    STORAGE_LOCAL_DIR: undefined,
    STORAGE_S3_REGION: 'us-east-1',
    STORAGE_S3_BUCKET: 'avatars',
    STORAGE_S3_ACCESS_KEY_ID: 'access-key',
    STORAGE_S3_SECRET_ACCESS_KEY: 'secret-key',
  };

  describe('HOST', () => {
    it('defaults to localhost', () => {
      expect(parse(validEnv).HOST).toBe('localhost');
    });

    it.each(['0.0.0.0', '127.0.0.1', '::', 'app.internal'])(
      'accepts %p',
      (host) => {
        expect(parse({ ...validEnv, HOST: host }).HOST).toBe(host);
      },
    );

    it.each(['', 'http://localhost', '0.0.0.0:3007', 'my host'])(
      'rejects %p',
      (host) => {
        const { error } = configValidationSchema.validate({
          ...validEnv,
          HOST: host,
        });

        expect(error?.message).toContain('HOST');
      },
    );
  });

  describe('POSTGRES_SYNCHRONIZE', () => {
    it.each(['true', 'TRUE'])('rejects %p in production', (synchronize) => {
      const { error } = configValidationSchema.validate({
        ...s3Env,
        NODE_ENV: 'production',
        POSTGRES_SYNCHRONIZE: synchronize,
      });

      expect(error?.message).toBe(
        '"POSTGRES_SYNCHRONIZE" must be false in production',
      );
    });

    it.each([undefined, 'false'])('accepts %p in production', (synchronize) => {
      const config = parse({
        ...s3Env,
        NODE_ENV: 'production',
        POSTGRES_SYNCHRONIZE: synchronize,
      });

      expect(config.POSTGRES_SYNCHRONIZE).toBe(false);
    });

    it.each(['development', 'test'])('accepts true in %s', (env) => {
      const config = parse({
        ...validEnv,
        NODE_ENV: env,
        POSTGRES_SYNCHRONIZE: 'true',
      });

      expect(config.POSTGRES_SYNCHRONIZE).toBe(true);
    });
  });

  describe('RBAC_BOOTSTRAP_ADMIN_USER_ID', () => {
    it('is optional', () => {
      const { error } = configValidationSchema.validate(validEnv);

      expect(error).toBeUndefined();
    });

    it('accepts a UUID', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        RBAC_BOOTSTRAP_ADMIN_USER_ID: '3f6c1b8e-2a4d-4c5e-9f1a-7b2d3e4f5a6b',
      });

      expect(error).toBeUndefined();
    });

    it.each(['not-a-uuid', '123', ''])('rejects %p', (id) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        RBAC_BOOTSTRAP_ADMIN_USER_ID: id,
      });

      expect(error?.message).toContain('RBAC_BOOTSTRAP_ADMIN_USER_ID');
    });
  });

  describe('secret keys', () => {
    const keys = [
      'JWT_ACCESS_SECRET',
      'JWT_REFRESH_SECRET',
      'LOGIN_CHALLENGE_HMAC_KEY',
      'REGISTRATION_CHALLENGE_HMAC_KEY',
      'AUDIT_LOG_HMAC_KEY',
      'EMAIL_CHANGE_HMAC_KEY',
      'DELETION_CHALLENGE_HMAC_KEY',
    ] as const;

    it.each(keys)('%s is required', (key) => {
      const env: Record<string, string> = { ...validEnv };
      delete env[key];

      const { error } = configValidationSchema.validate(env);

      expect(error?.message).toContain(key);
    });

    it.each(keys)('%s rejects an empty value', (key) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        [key]: '',
      });

      expect(error?.message).toContain(key);
    });

    it.each(keys)('%s rejects 31 bytes', (key) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        [key]: 'k'.repeat(31),
      });

      expect(error?.message).toContain('at least 32 bytes');
    });

    it.each(keys)('%s rejects a key of only whitespace', (key) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        [key]: ' '.repeat(32),
      });

      expect(error?.message).toBe(`"${key}" must not be only whitespace`);
    });

    it.each(keys)('%s counts bytes, not characters', (key) => {
      // 16 characters of 2 bytes each in UTF-8 = 32 bytes.
      const { error } = configValidationSchema.validate({
        ...validEnv,
        [key]: 'й'.repeat(16),
      });

      expect(error).toBeUndefined();
    });
  });

  describe('different secret keys', () => {
    it.each([
      ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'],
      ['JWT_ACCESS_SECRET', 'LOGIN_CHALLENGE_HMAC_KEY'],
      ['JWT_REFRESH_SECRET', 'LOGIN_CHALLENGE_HMAC_KEY'],
      ['LOGIN_CHALLENGE_HMAC_KEY', 'REGISTRATION_CHALLENGE_HMAC_KEY'],
      ['LOGIN_CHALLENGE_HMAC_KEY', 'AUDIT_LOG_HMAC_KEY'],
      ['JWT_ACCESS_SECRET', 'EMAIL_CHANGE_HMAC_KEY'],
      ['LOGIN_CHALLENGE_HMAC_KEY', 'EMAIL_CHANGE_HMAC_KEY'],
      ['REGISTRATION_CHALLENGE_HMAC_KEY', 'EMAIL_CHANGE_HMAC_KEY'],
      ['JWT_ACCESS_SECRET', 'DELETION_CHALLENGE_HMAC_KEY'],
      ['JWT_REFRESH_SECRET', 'DELETION_CHALLENGE_HMAC_KEY'],
      ['LOGIN_CHALLENGE_HMAC_KEY', 'DELETION_CHALLENGE_HMAC_KEY'],
      ['REGISTRATION_CHALLENGE_HMAC_KEY', 'DELETION_CHALLENGE_HMAC_KEY'],
      ['EMAIL_CHANGE_HMAC_KEY', 'DELETION_CHALLENGE_HMAC_KEY'],
    ])('rejects %s equal to %s', (first, second) => {
      const shared = 's'.repeat(32);

      const { error } = configValidationSchema.validate({
        ...validEnv,
        [first]: shared,
        [second]: shared,
      });

      expect(error?.message).toBe(
        `${first} and ${second} must be different keys`,
      );
    });

    it('never puts a key value in the error message', () => {
      const shared = 'super-secret-value-'.padEnd(32, 'x');

      const { error } = configValidationSchema.validate({
        ...validEnv,
        JWT_ACCESS_SECRET: shared,
        JWT_REFRESH_SECRET: shared,
      });

      expect(error?.message).not.toContain(shared);
    });
  });

  describe('user list cursor keys', () => {
    const ring = (keys: Record<string, string>) => JSON.stringify(keys);

    it('parses the key ring into a Map', () => {
      const config = parse({
        ...validEnv,
        USER_LIST_CURSOR_HMAC_KEYS: ring({
          k1: 'c'.repeat(32),
          k2: 'n'.repeat(32),
        }),
      });

      expect(config.USER_LIST_CURSOR_HMAC_KEYS).toEqual(
        new Map([
          ['k1', 'c'.repeat(32)],
          ['k2', 'n'.repeat(32)],
        ]),
      );
    });

    it.each(['USER_LIST_CURSOR_ACTIVE_KEY_ID', 'USER_LIST_CURSOR_HMAC_KEYS'])(
      '%s is required',
      (key) => {
        const env: Record<string, string> = { ...validEnv };
        delete env[key];

        const { error } = configValidationSchema.validate(env);

        expect(error?.message).toContain(key);
      },
    );

    it.each(['not json', '[]', '"k1"', 'null', '{"k1":42}'])(
      'rejects %p as the key ring',
      (value) => {
        const { error } = configValidationSchema.validate({
          ...validEnv,
          USER_LIST_CURSOR_HMAC_KEYS: value,
        });

        expect(error?.message).toBe(
          '"USER_LIST_CURSOR_HMAC_KEYS" must be a JSON object of key ids to secret strings',
        );
      },
    );

    it('rejects an empty key ring', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        USER_LIST_CURSOR_HMAC_KEYS: '{}',
      });

      expect(error?.message).toContain('at least one key');
    });

    it('rejects a key of 31 bytes', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        USER_LIST_CURSOR_HMAC_KEYS: ring({ k1: 'k'.repeat(31) }),
      });

      expect(error?.message).toBe(
        '"USER_LIST_CURSOR_HMAC_KEYS" key k1 must be at least 32 bytes long',
      );
    });

    it('counts bytes, not characters', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        USER_LIST_CURSOR_HMAC_KEYS: ring({ k1: 'й'.repeat(16) }),
      });

      expect(error).toBeUndefined();
    });

    it.each(['', ' '.repeat(32)])('rejects a blank key %p', (secret) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        USER_LIST_CURSOR_HMAC_KEYS: ring({ k1: secret }),
      });

      expect(error?.message).toBe(
        '"USER_LIST_CURSOR_HMAC_KEYS" key k1 must not be only whitespace',
      );
    });

    it('rejects a key id that is not safe for the cursor', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        USER_LIST_CURSOR_HMAC_KEYS: ring({ 'k 1': 'c'.repeat(32) }),
      });

      expect(error?.message).toContain('key ids must be');
    });

    it.each([
      `{"k1":"${'c'.repeat(32)}","k1":"${'n'.repeat(32)}"}`,
      // The same kid written with an escape.
      `{"k1":"${'c'.repeat(32)}","k\\u0031":"${'n'.repeat(32)}"}`,
    ])('detects a duplicate kid in %s', (value) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        USER_LIST_CURSOR_HMAC_KEYS: value,
      });

      expect(error?.message).toBe(
        '"USER_LIST_CURSOR_HMAC_KEYS" has the key id k1 twice',
      );
    });

    it('does not mistake a value that looks like a kid for a key', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        USER_LIST_CURSOR_HMAC_KEYS: `{"k1":"\\"k2\\":${'c'.repeat(32)}","k2":"${'n'.repeat(32)}"}`,
      });

      expect(error).toBeUndefined();
    });

    it('rejects an active key id that is not in the ring', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        USER_LIST_CURSOR_ACTIVE_KEY_ID: 'k2',
      });

      expect(error?.message).toBe(
        'USER_LIST_CURSOR_ACTIVE_KEY_ID must be a key id in USER_LIST_CURSOR_HMAC_KEYS',
      );
    });

    it.each([
      'JWT_ACCESS_SECRET',
      'JWT_REFRESH_SECRET',
      'LOGIN_CHALLENGE_HMAC_KEY',
      'REGISTRATION_CHALLENGE_HMAC_KEY',
      'EMAIL_CHANGE_HMAC_KEY',
      'DELETION_CHALLENGE_HMAC_KEY',
    ])('rejects a cursor key equal to %s', (key) => {
      const shared = 's'.repeat(32);

      const { error } = configValidationSchema.validate({
        ...validEnv,
        [key]: shared,
        USER_LIST_CURSOR_HMAC_KEYS: ring({ k1: shared }),
      });

      expect(error?.message).toBe(
        `${key} and USER_LIST_CURSOR_HMAC_KEYS key k1 must be different keys`,
      );
      expect(error?.message).not.toContain(shared);
    });

    it('rejects two kids with the same key', () => {
      const shared = 's'.repeat(32);

      const { error } = configValidationSchema.validate({
        ...validEnv,
        USER_LIST_CURSOR_HMAC_KEYS: ring({ k1: shared, k2: shared }),
      });

      expect(error?.message).toBe(
        'USER_LIST_CURSOR_HMAC_KEYS key k1 and USER_LIST_CURSOR_HMAC_KEYS key k2 must be different keys',
      );
    });

    it('never puts a cursor key in the error message', () => {
      const secret = 'super-secret-value-'.padEnd(31, 'x');

      const { error } = configValidationSchema.validate({
        ...validEnv,
        USER_LIST_CURSOR_HMAC_KEYS: ring({ k1: secret }),
      });

      expect(error?.message).not.toContain(secret);
    });
  });

  describe('transformation history', () => {
    const ring = (keys: Record<string, string>) => JSON.stringify(keys);

    it('defaults to 90 days, batches of 100 and a 24-hour interval', () => {
      const config = parse(validEnv);

      expect(config.TRANSFORMATION_HISTORY_RETENTION_DAYS).toBe(90);
      expect(config.TRANSFORMATION_HISTORY_CLEANUP_BATCH_SIZE).toBe(100);
      expect(config.TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS).toBe(
        24 * 60 * 60 * 1000,
      );
    });

    it('accepts custom values', () => {
      const config = parse({
        ...validEnv,
        TRANSFORMATION_HISTORY_RETENTION_DAYS: '30',
        TRANSFORMATION_HISTORY_CLEANUP_BATCH_SIZE: '1000',
        TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS: '60000',
      });

      expect(config.TRANSFORMATION_HISTORY_RETENTION_DAYS).toBe(30);
      expect(config.TRANSFORMATION_HISTORY_CLEANUP_BATCH_SIZE).toBe(1000);
      expect(config.TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS).toBe(60000);
    });

    it.each([
      ['TRANSFORMATION_HISTORY_RETENTION_DAYS', '0'],
      ['TRANSFORMATION_HISTORY_RETENTION_DAYS', '-1'],
      ['TRANSFORMATION_HISTORY_RETENTION_DAYS', '1.5'],
      ['TRANSFORMATION_HISTORY_RETENTION_DAYS', 'abc'],
      ['TRANSFORMATION_HISTORY_CLEANUP_BATCH_SIZE', '0'],
      ['TRANSFORMATION_HISTORY_CLEANUP_BATCH_SIZE', '1001'],
      ['TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS', '0'],
      // Above the Node.js timer limit, which would turn it into 1 ms.
      ['TRANSFORMATION_HISTORY_CLEANUP_INTERVAL_MS', '2147483648'],
    ])('rejects %s=%p', (key, value) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        [key]: value,
      });

      expect(error?.message).toContain(key);
    });

    it.each([
      'TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID',
      'TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS',
    ])('%s is required', (key) => {
      const env: Record<string, string> = { ...validEnv };
      delete env[key];

      const { error } = configValidationSchema.validate(env);

      expect(error?.message).toContain(key);
    });

    it('parses the cursor key ring into a Map', () => {
      const config = parse({
        ...validEnv,
        TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS: ring({
          h1: 'h'.repeat(32),
          h2: 'i'.repeat(32),
        }),
      });

      expect(config.TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS).toEqual(
        new Map([
          ['h1', 'h'.repeat(32)],
          ['h2', 'i'.repeat(32)],
        ]),
      );
    });

    it('checks the key ring with the same rules as the user list', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS: ring({ h1: 'h'.repeat(31) }),
      });

      expect(error?.message).toBe(
        '"TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS" key h1 must be at least 32 bytes long',
      );
    });

    it('rejects an active key id that is not in the ring', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID: 'h2',
      });

      expect(error?.message).toBe(
        'TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID must be a key id in TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS',
      );
    });

    it('rejects a history cursor key equal to a user-list cursor key', () => {
      const shared = 's'.repeat(32);

      const { error } = configValidationSchema.validate({
        ...validEnv,
        USER_LIST_CURSOR_HMAC_KEYS: ring({ k1: shared }),
        TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS: ring({ h1: shared }),
      });

      expect(error?.message).toBe(
        'USER_LIST_CURSOR_HMAC_KEYS key k1 and TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS key h1 must be different keys',
      );
      expect(error?.message).not.toContain(shared);
    });

    it('rejects a history cursor key equal to the JWT access secret', () => {
      const shared = 's'.repeat(32);

      const { error } = configValidationSchema.validate({
        ...validEnv,
        JWT_ACCESS_SECRET: shared,
        TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS: ring({ h1: shared }),
      });

      expect(error?.message).toBe(
        'JWT_ACCESS_SECRET and TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS key h1 must be different keys',
      );
    });
  });

  describe('JWT_ISSUER and JWT_AUDIENCE', () => {
    it.each(['JWT_ISSUER', 'JWT_AUDIENCE'])('%s is required', (key) => {
      const env: Record<string, string> = { ...validEnv };
      delete env[key];

      const { error } = configValidationSchema.validate(env);

      expect(error?.message).toContain(key);
    });
  });

  describe('login email confirmation', () => {
    it('is off with the otp method by default', () => {
      const value = parse(validEnv);

      expect(value.LOGIN_EMAIL_CONFIRMATION_ENABLED).toBe(false);
      expect(value.LOGIN_EMAIL_CONFIRMATION_METHOD).toBe('otp');
    });

    it('rejects an unknown method', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        LOGIN_EMAIL_CONFIRMATION_METHOD: 'sms',
      });

      expect(error?.message).toContain('LOGIN_EMAIL_CONFIRMATION_METHOD');
    });

    it('requires LOGIN_CONFIRM_URL for magic_link', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        LOGIN_EMAIL_CONFIRMATION_METHOD: 'magic_link',
      });

      expect(error?.message).toContain('LOGIN_CONFIRM_URL');
    });

    it('accepts magic_link with a URL', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        LOGIN_EMAIL_CONFIRMATION_METHOD: 'magic_link',
        LOGIN_CONFIRM_URL: 'http://localhost:3000/login/confirm',
      });

      expect(error).toBeUndefined();
    });
  });

  describe('email change', () => {
    it('uses the otp method by default', () => {
      expect(parse(validEnv).EMAIL_CHANGE_METHOD).toBe('otp');
    });

    it.each(['sms', 'OTP', ''])('rejects the method %p', (method) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        EMAIL_CHANGE_METHOD: method,
      });

      expect(error?.message).toContain('EMAIL_CHANGE_METHOD');
    });

    it('requires EMAIL_CHANGE_CONFIRM_URL for magic_link', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        EMAIL_CHANGE_METHOD: 'magic_link',
      });

      expect(error?.message).toContain('EMAIL_CHANGE_CONFIRM_URL');
    });

    it('accepts magic_link with a URL', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        EMAIL_CHANGE_METHOD: 'magic_link',
        EMAIL_CHANGE_CONFIRM_URL: 'http://localhost:3000/email-change/confirm',
      });

      expect(error).toBeUndefined();
    });

    it('rejects a confirm URL that is not http(s)', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        EMAIL_CHANGE_METHOD: 'magic_link',
        EMAIL_CHANGE_CONFIRM_URL: 'javascript:alert(1)',
      });

      expect(error?.message).toContain('EMAIL_CHANGE_CONFIRM_URL');
    });
  });

  describe('user deletion', () => {
    it('uses the otp method and a 300 s lease by default', () => {
      const value = parse(validEnv);

      expect(value.DELETION_CONFIRMATION_METHOD).toBe('otp');
      expect(value.DELETION_WORKER_LEASE_SECONDS).toBe(300);
    });

    it.each(['sms', 'OTP', ''])('rejects the method %p', (method) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        DELETION_CONFIRMATION_METHOD: method,
      });

      expect(error?.message).toContain('DELETION_CONFIRMATION_METHOD');
    });

    it('does not need DELETION_CONFIRM_URL for otp', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        DELETION_CONFIRMATION_METHOD: 'otp',
      });

      expect(error).toBeUndefined();
    });

    it('requires DELETION_CONFIRM_URL for magic_link', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        DELETION_CONFIRMATION_METHOD: 'magic_link',
      });

      expect(error?.message).toContain('DELETION_CONFIRM_URL');
    });

    it('accepts magic_link with a URL', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        DELETION_CONFIRMATION_METHOD: 'magic_link',
        DELETION_CONFIRM_URL: 'http://localhost:3000/delete-account/confirm',
      });

      expect(error).toBeUndefined();
    });

    it('rejects a confirm URL that is not http(s)', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        DELETION_CONFIRMATION_METHOD: 'magic_link',
        DELETION_CONFIRM_URL: 'javascript:alert(1)',
      });

      expect(error?.message).toContain('DELETION_CONFIRM_URL');
    });

    it.each(['0', '-1', '1.5', 'abc'])(
      'DELETION_WORKER_LEASE_SECONDS rejects %p',
      (lease) => {
        const { error } = configValidationSchema.validate({
          ...validEnv,
          DELETION_WORKER_LEASE_SECONDS: lease,
        });

        expect(error?.message).toContain('DELETION_WORKER_LEASE_SECONDS');
      },
    );
  });

  describe('deletion throttling', () => {
    it('defaults to the theory limits', () => {
      const value = parse(validEnv);

      expect(value.THROTTLE_DELETION_CHALLENGE_TTL).toBe(3600000);
      expect(value.THROTTLE_DELETION_CHALLENGE_LIMIT).toBe(5);
      expect(value.THROTTLE_DELETION_STATUS_TTL).toBe(60000);
      expect(value.THROTTLE_DELETION_STATUS_LIMIT).toBe(60);
    });

    it.each([
      'THROTTLE_DELETION_CHALLENGE_TTL',
      'THROTTLE_DELETION_CHALLENGE_LIMIT',
      'THROTTLE_DELETION_STATUS_TTL',
      'THROTTLE_DELETION_STATUS_LIMIT',
    ])('%s rejects zero and fractions', (key) => {
      for (const value of ['0', '-1', '1.5']) {
        const { error } = configValidationSchema.validate({
          ...validEnv,
          [key]: value,
        });

        expect(error?.message).toContain(key);
      }
    });
  });

  describe('user list throttling', () => {
    it('defaults to the theory limits', () => {
      const value = parse(validEnv);

      expect(value.THROTTLE_USERS_LIST_TTL).toBe(60000);
      expect(value.THROTTLE_USERS_LIST_ACTOR_LIMIT).toBe(60);
      expect(value.THROTTLE_USERS_LIST_IP_LIMIT).toBe(120);
    });

    it.each([
      'THROTTLE_USERS_LIST_TTL',
      'THROTTLE_USERS_LIST_ACTOR_LIMIT',
      'THROTTLE_USERS_LIST_IP_LIMIT',
    ])('%s rejects zero and fractions', (key) => {
      for (const value of ['0', '-1', '1.5']) {
        const { error } = configValidationSchema.validate({
          ...validEnv,
          [key]: value,
        });

        expect(error?.message).toContain(key);
      }
    });
  });

  describe('transformation history throttling', () => {
    it('defaults to the theory limit', () => {
      const value = parse(validEnv);

      expect(value.THROTTLE_TRANSFORMATION_HISTORY_TTL).toBe(60000);
      expect(value.THROTTLE_TRANSFORMATION_HISTORY_LIMIT).toBe(60);
    });

    it.each([
      'THROTTLE_TRANSFORMATION_HISTORY_TTL',
      'THROTTLE_TRANSFORMATION_HISTORY_LIMIT',
    ])('%s rejects zero and fractions', (key) => {
      for (const value of ['0', '-1', '1.5']) {
        const { error } = configValidationSchema.validate({
          ...validEnv,
          [key]: value,
        });

        expect(error?.message).toContain(key);
      }
    });
  });

  describe('users write and email-change throttling', () => {
    it('defaults to the theory limits', () => {
      const value = parse(validEnv);

      expect(value.THROTTLE_USERS_WRITE_TTL).toBe(3600000);
      expect(value.THROTTLE_USERS_WRITE_LIMIT).toBe(30);
      expect(value.THROTTLE_EMAIL_CHANGE_TTL).toBe(3600000);
      expect(value.THROTTLE_EMAIL_CHANGE_LIMIT).toBe(5);
    });

    it.each([
      'THROTTLE_USERS_WRITE_TTL',
      'THROTTLE_USERS_WRITE_LIMIT',
      'THROTTLE_EMAIL_CHANGE_TTL',
      'THROTTLE_EMAIL_CHANGE_LIMIT',
    ])('%s rejects zero and fractions', (key) => {
      for (const value of ['0', '-1', '1.5']) {
        const { error } = configValidationSchema.validate({
          ...validEnv,
          [key]: value,
        });

        expect(error?.message).toContain(key);
      }
    });
  });

  describe('TRUSTED_ORIGINS', () => {
    it('is an empty list by default', () => {
      const value = parse(validEnv);

      expect(value.TRUSTED_ORIGINS).toEqual([]);
    });

    it('treats an empty value as an empty list', () => {
      const value = parse({
        ...validEnv,
        TRUSTED_ORIGINS: '',
      });

      expect(value.TRUSTED_ORIGINS).toEqual([]);
    });

    it('splits a comma-separated list and trims spaces', () => {
      const value = parse({
        ...validEnv,
        TRUSTED_ORIGINS: 'http://localhost:4200, https://app.example.com',
      });

      expect(value.TRUSTED_ORIGINS).toEqual([
        'http://localhost:4200',
        'https://app.example.com',
      ]);
    });

    it.each([
      'https://app.example.com/',
      'https://app.example.com/path',
      'ftp://app.example.com',
      'app.example.com',
      '*',
    ])('rejects %p', (origin) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        TRUSTED_ORIGINS: origin,
      });

      expect(error?.message).toContain('invalid origin');
    });
  });

  describe('TRUST_PROXY', () => {
    it.each([undefined, ''])('is not set for %p', (value) => {
      expect(
        parse({ ...validEnv, TRUST_PROXY: value }).TRUST_PROXY,
      ).toBeUndefined();
    });

    // Text, not the parsed value: `createFastifyOptions()` parses it.
    it.each(['0', '1', '10.0.0.5', '10.0.0.0/8, ::1'])(
      'accepts %p',
      (value) => {
        expect(parse({ ...validEnv, TRUST_PROXY: value }).TRUST_PROXY).toBe(
          value,
        );
      },
    );

    // The formats one by one are in `trust-proxy.spec.ts`.
    it.each(['true', 'garbage', '10.0.0.0/99', '0.0.0.0/0', '-1'])(
      'rejects %p and says what is allowed',
      (value) => {
        const { error } = configValidationSchema.validate({
          ...validEnv,
          TRUST_PROXY: value,
        });

        expect(error?.message).toBe(
          'TRUST_PROXY must be a number of proxies (0-10) or a ' +
            'comma-separated list of IP addresses and CIDR ranges, never "true"',
        );
      },
    );
  });

  describe('AUTH_COOKIE_SAME_SITE', () => {
    it('is strict by default', () => {
      expect(parse(validEnv).AUTH_COOKIE_SAME_SITE).toBe('strict');
    });

    it('accepts none together with a trusted origin', () => {
      const value = parse({
        ...validEnv,
        AUTH_COOKIE_SAME_SITE: 'none',
        TRUSTED_ORIGINS: 'https://app.other.com',
      });

      expect(value.AUTH_COOKIE_SAME_SITE).toBe('none');
    });

    it('rejects none without a trusted origin', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        AUTH_COOKIE_SAME_SITE: 'none',
      });

      expect(error?.message).toContain('TRUSTED_ORIGINS');
    });

    it.each(['lax', 'None', ''])('rejects %p', (value) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        AUTH_COOKIE_SAME_SITE: value,
      });

      expect(error).toBeDefined();
    });
  });

  describe('PUBLIC_API_BASE_URL', () => {
    it('is required', () => {
      const env: Record<string, string> = { ...validEnv };
      delete env.PUBLIC_API_BASE_URL;

      const { error } = configValidationSchema.validate(env);

      expect(error?.message).toContain('PUBLIC_API_BASE_URL');
    });

    it.each([
      ['https://api.example.test', 'https://api.example.test'],
      ['https://api.example.test/', 'https://api.example.test'],
      ['https://example.test/api/', 'https://example.test/api'],
    ])('accepts %p as %p', (input, expected) => {
      const value = parse({ ...validEnv, PUBLIC_API_BASE_URL: input });

      expect(value.PUBLIC_API_BASE_URL).toBe(expected);
    });

    it.each([
      'api.example.test',
      'ftp://api.example.test',
      'https://api.example.test?x=1',
      'https://api.example.test#top',
      'https://user:pass@api.example.test',
      '',
    ])('rejects %p', (url) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        PUBLIC_API_BASE_URL: url,
      });

      expect(error?.message).toContain('PUBLIC_API_BASE_URL');
    });

    it.each(['development', 'test'])('accepts http in %s', (env) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        NODE_ENV: env,
        PUBLIC_API_BASE_URL: 'http://localhost:3007',
      });

      expect(error).toBeUndefined();
    });

    it('rejects http in production', () => {
      const { error } = configValidationSchema.validate({
        ...s3Env,
        NODE_ENV: 'production',
        PUBLIC_API_BASE_URL: 'http://api.example.test',
      });

      expect(error?.message).toBe('"PUBLIC_API_BASE_URL" must use https');
    });
  });

  describe('storage', () => {
    it('is required', () => {
      const env: Record<string, string> = { ...validEnv };
      delete env.STORAGE_DRIVER;

      const { error } = configValidationSchema.validate(env);

      expect(error?.message).toContain('STORAGE_DRIVER');
    });

    it.each(['disk', 'S3', ''])('rejects the driver %p', (driver) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        STORAGE_DRIVER: driver,
      });

      expect(error?.message).toContain('STORAGE_DRIVER');
    });

    it('requires STORAGE_LOCAL_DIR for local', () => {
      const env: Record<string, string> = { ...validEnv };
      delete env.STORAGE_LOCAL_DIR;

      const { error } = configValidationSchema.validate(env);

      expect(error?.message).toContain('STORAGE_LOCAL_DIR');
    });

    it('does not need S3 settings for local', () => {
      const { error } = configValidationSchema.validate(validEnv);

      expect(error).toBeUndefined();
    });

    it('accepts s3 without an endpoint (AWS)', () => {
      const { error } = configValidationSchema.validate(s3Env);

      expect(error).toBeUndefined();
    });

    it('accepts s3 with a MinIO endpoint', () => {
      const { error } = configValidationSchema.validate({
        ...s3Env,
        STORAGE_S3_ENDPOINT: 'http://localhost:9000',
      });

      expect(error).toBeUndefined();
    });

    it('rejects an endpoint that is not a URL', () => {
      const { error } = configValidationSchema.validate({
        ...s3Env,
        STORAGE_S3_ENDPOINT: 'localhost:9000',
      });

      expect(error?.message).toContain('STORAGE_S3_ENDPOINT');
    });

    it.each([
      'STORAGE_S3_REGION',
      'STORAGE_S3_BUCKET',
      'STORAGE_S3_ACCESS_KEY_ID',
      'STORAGE_S3_SECRET_ACCESS_KEY',
    ] as const)('requires %s for s3', (key) => {
      const env: Record<string, string | undefined> = { ...s3Env };
      delete env[key];

      const { error } = configValidationSchema.validate(env);

      expect(error?.message).toContain(key);
    });

    it('rejects local in production', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        NODE_ENV: 'production',
      });

      expect(error?.message).toBe('"STORAGE_DRIVER" must be s3 in production');
    });

    it('accepts s3 in production', () => {
      const { error } = configValidationSchema.validate({
        ...s3Env,
        NODE_ENV: 'production',
      });

      expect(error).toBeUndefined();
    });
  });

  describe('transformation core', () => {
    it('defaults the timeout to 30 s and the pool to 2 workers', () => {
      const value = parse(validEnv);

      expect(value.TRANSFORMATION_TIMEOUT_MS).toBe(30000);
      expect(value.TRANSFORMATION_WORKER_POOL_SIZE).toBe(2);
    });

    it.each([undefined, '', '   '])('rejects the temp dir %p', (tmpDir) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        TRANSFORMATION_TMP_DIR: tmpDir,
      });

      expect(error?.message).toContain('TRANSFORMATION_TMP_DIR');
    });

    it('accepts a shorter timeout', () => {
      const value = parse({ ...validEnv, TRANSFORMATION_TIMEOUT_MS: '5000' });

      expect(value.TRANSFORMATION_TIMEOUT_MS).toBe(5000);
    });

    it.each(['0', '-1', '1.5', '30001', 'abc'])(
      'rejects the timeout %p',
      (timeout) => {
        const { error } = configValidationSchema.validate({
          ...validEnv,
          TRANSFORMATION_TIMEOUT_MS: timeout,
        });

        expect(error?.message).toContain('TRANSFORMATION_TIMEOUT_MS');
      },
    );

    it.each(['0', '-1', '1.5', 'abc'])('rejects the pool size %p', (size) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        TRANSFORMATION_WORKER_POOL_SIZE: size,
      });

      expect(error?.message).toContain('TRANSFORMATION_WORKER_POOL_SIZE');
    });

    it('defaults the runner limits to 10 waiting jobs and a 4 GiB heap', () => {
      const value = parse(validEnv);

      expect(value.TRANSFORMATION_MAX_WAITING).toBe(10);
      expect(value.TRANSFORMATION_WORKER_MAX_HEAP_MB).toBe(4096);
    });

    it.each([
      ['TRANSFORMATION_MAX_WAITING', '0', 0],
      ['TRANSFORMATION_MAX_WAITING', '1000', 1000],
      ['TRANSFORMATION_WORKER_MAX_HEAP_MB', '128', 128],
      ['TRANSFORMATION_WORKER_MAX_HEAP_MB', '65536', 65536],
    ] as const)('accepts %s=%s', (name, value, expected) => {
      expect(parse({ ...validEnv, [name]: value })[name]).toBe(expected);
    });

    it.each([
      ['TRANSFORMATION_MAX_WAITING', '-1'],
      ['TRANSFORMATION_MAX_WAITING', '1.5'],
      ['TRANSFORMATION_MAX_WAITING', '1001'],
      ['TRANSFORMATION_MAX_WAITING', 'abc'],
      ['TRANSFORMATION_WORKER_MAX_HEAP_MB', '0'],
      ['TRANSFORMATION_WORKER_MAX_HEAP_MB', '127'],
      ['TRANSFORMATION_WORKER_MAX_HEAP_MB', '512.5'],
      ['TRANSFORMATION_WORKER_MAX_HEAP_MB', '65537'],
      ['TRANSFORMATION_WORKER_MAX_HEAP_MB', 'abc'],
    ])('rejects %s=%s', (name, value) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        [name]: value,
      });

      expect(error?.message).toContain(name);
    });

    it.each([
      ['the same as', './storage'],
      ['the same (other spelling) as', 'storage/'],
      ['inside', './storage/tmp'],
      ['a parent of', '.'],
    ])('rejects a temp dir %s STORAGE_LOCAL_DIR', (_, tmpDir) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        TRANSFORMATION_TMP_DIR: tmpDir,
      });

      expect(error?.message).toBe(
        'TRANSFORMATION_TMP_DIR and STORAGE_LOCAL_DIR must not be or contain each other',
      );
    });

    it('accepts a sibling folder whose name starts like the storage', () => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        TRANSFORMATION_TMP_DIR: './storage-tmp',
      });

      expect(error).toBeUndefined();
    });

    it('does not compare with the storage for s3', () => {
      const { error } = configValidationSchema.validate({
        ...s3Env,
        TRANSFORMATION_TMP_DIR: './storage',
      });

      expect(error).toBeUndefined();
    });
  });

  describe('saving transformation results', () => {
    it('defaults to 90 days, a 10 s save worker and a daily cleanup', () => {
      const config = parse(validEnv);

      expect(config.TRANSFORMATION_SAVED_FILE_RETENTION_DAYS).toBe(90);
      expect(config.TRANSFORMATION_SAVE_INTERVAL_MS).toBe(10_000);
      expect(config.TRANSFORMATION_SAVE_BATCH_SIZE).toBe(10);
      expect(config.TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS).toBe(
        24 * 60 * 60 * 1000,
      );
      expect(config.TRANSFORMATION_SAVED_FILE_CLEANUP_INTERVAL_MS).toBe(
        24 * 60 * 60 * 1000,
      );
      expect(config.TRANSFORMATION_SAVED_FILE_CLEANUP_BATCH_SIZE).toBe(100);
    });

    it('accepts custom values', () => {
      const config = parse({
        ...validEnv,
        TRANSFORMATION_SAVED_FILE_RETENTION_DAYS: '1',
        TRANSFORMATION_SAVE_INTERVAL_MS: '1000',
        TRANSFORMATION_SAVE_BATCH_SIZE: '100',
        TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS: '60000',
        TRANSFORMATION_SAVED_FILE_CLEANUP_INTERVAL_MS: '60000',
        TRANSFORMATION_SAVED_FILE_CLEANUP_BATCH_SIZE: '1000',
      });

      expect(config.TRANSFORMATION_SAVED_FILE_RETENTION_DAYS).toBe(1);
      expect(config.TRANSFORMATION_SAVE_INTERVAL_MS).toBe(1000);
      expect(config.TRANSFORMATION_SAVE_BATCH_SIZE).toBe(100);
      expect(config.TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS).toBe(60000);
      expect(config.TRANSFORMATION_SAVED_FILE_CLEANUP_INTERVAL_MS).toBe(60000);
      expect(config.TRANSFORMATION_SAVED_FILE_CLEANUP_BATCH_SIZE).toBe(1000);
    });

    it.each([
      ['TRANSFORMATION_SAVED_FILE_RETENTION_DAYS', '0'],
      ['TRANSFORMATION_SAVED_FILE_RETENTION_DAYS', '1.5'],
      ['TRANSFORMATION_SAVED_FILE_RETENTION_DAYS', 'abc'],
      ['TRANSFORMATION_SAVE_INTERVAL_MS', '0'],
      // Above the Node.js timer limit, which would turn it into 1 ms.
      ['TRANSFORMATION_SAVE_INTERVAL_MS', '2147483648'],
      ['TRANSFORMATION_SAVE_BATCH_SIZE', '0'],
      ['TRANSFORMATION_SAVE_BATCH_SIZE', '101'],
      ['TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS', '-1'],
      ['TRANSFORMATION_SAVED_FILE_CLEANUP_INTERVAL_MS', '0'],
      ['TRANSFORMATION_SAVED_FILE_CLEANUP_INTERVAL_MS', '2147483648'],
      ['TRANSFORMATION_SAVED_FILE_CLEANUP_BATCH_SIZE', '0'],
      ['TRANSFORMATION_SAVED_FILE_CLEANUP_BATCH_SIZE', '1001'],
    ])('rejects %s=%p', (key, value) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        [key]: value,
      });

      expect(error?.message).toContain(key);
    });

    it.each([undefined, '', '   '])('rejects the waiting dir %p', (dir) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        TRANSFORMATION_SAVE_PENDING_DIR: dir,
      });

      expect(error?.message).toContain('TRANSFORMATION_SAVE_PENDING_DIR');
    });

    it.each(['10000', '5000'])(
      'rejects a pending max age of %p ms with a 10 s save interval',
      (maxAge) => {
        const { error } = configValidationSchema.validate({
          ...validEnv,
          TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS: maxAge,
        });

        expect(error?.message).toBe(
          'TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS must be greater than TRANSFORMATION_SAVE_INTERVAL_MS',
        );
      },
    );

    it.each([
      ['the same as', './storage'],
      ['inside', './storage/pending'],
      ['a parent of', '.'],
    ])('rejects a waiting dir %s STORAGE_LOCAL_DIR', (_, dir) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        TRANSFORMATION_TMP_DIR: '/var/app-tmp',
        TRANSFORMATION_SAVE_PENDING_DIR: dir,
      });

      expect(error?.message).toBe(
        'TRANSFORMATION_SAVE_PENDING_DIR and STORAGE_LOCAL_DIR must not be or contain each other',
      );
    });

    it.each([
      ['the same as', './tmp/transformations'],
      ['inside', './tmp/transformations/pending'],
      ['a parent of', './tmp'],
    ])('rejects a waiting dir %s TRANSFORMATION_TMP_DIR', (_, dir) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        TRANSFORMATION_SAVE_PENDING_DIR: dir,
      });

      expect(error?.message).toBe(
        'TRANSFORMATION_SAVE_PENDING_DIR and TRANSFORMATION_TMP_DIR must not be or contain each other',
      );
    });

    it('still checks the temp dir for s3, where there is no local storage', () => {
      const { error } = configValidationSchema.validate({
        ...s3Env,
        TRANSFORMATION_SAVE_PENDING_DIR: './storage',
      });
      expect(error).toBeUndefined();

      const overlap = configValidationSchema.validate({
        ...s3Env,
        TRANSFORMATION_SAVE_PENDING_DIR: './tmp/transformations',
      });
      expect(overlap.error?.message).toBe(
        'TRANSFORMATION_SAVE_PENDING_DIR and TRANSFORMATION_TMP_DIR must not be or contain each other',
      );
    });
  });

  describe('text format transformation', () => {
    const MIB = 1024 * 1024;
    const inputLimits = [
      'TRANSFORMATION_TEXT_CSV_MAX_BYTES',
      'TRANSFORMATION_TEXT_JSON_MAX_BYTES',
      'TRANSFORMATION_TEXT_XML_MAX_BYTES',
      'TRANSFORMATION_TEXT_YAML_MAX_BYTES',
    ] as const;

    it('defaults every input limit to 10 MiB and the result to 50 MiB', () => {
      const value = parse(validEnv);

      for (const key of inputLimits) {
        expect(value[key]).toBe(10 * MIB);
      }
      expect(value.TRANSFORMATION_TEXT_RESULT_MAX_BYTES).toBe(50 * MIB);
    });

    it.each(inputLimits)('accepts its own value for %s', (key) => {
      const value = parse({ ...validEnv, [key]: '1024' });

      expect(value[key]).toBe(1024);
    });

    it.each(
      inputLimits.flatMap((key) =>
        ['0', '-1', '1.5', 'abc'].map((limit) => [key, limit]),
      ),
    )('rejects %s = %p', (key, limit) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        [key]: limit,
      });

      expect(error?.message).toContain(key);
    });

    it('accepts a smaller result limit', () => {
      const value = parse({
        ...validEnv,
        TRANSFORMATION_TEXT_RESULT_MAX_BYTES: '1048576',
      });

      expect(value.TRANSFORMATION_TEXT_RESULT_MAX_BYTES).toBe(MIB);
    });

    it.each(['0', '-1', '1.5', String(50 * MIB + 1), 'abc'])(
      'rejects the result limit %p',
      (limit) => {
        const { error } = configValidationSchema.validate({
          ...validEnv,
          TRANSFORMATION_TEXT_RESULT_MAX_BYTES: limit,
        });

        expect(error?.message).toContain(
          'TRANSFORMATION_TEXT_RESULT_MAX_BYTES',
        );
      },
    );
  });

  describe('image transformation', () => {
    const MIB = 1024 * 1024;
    const inputLimits = [
      'TRANSFORMATION_IMAGE_PNG_MAX_BYTES',
      'TRANSFORMATION_IMAGE_JPEG_MAX_BYTES',
      'TRANSFORMATION_IMAGE_SVG_MAX_BYTES',
    ] as const;
    const limits = [
      ...inputLimits,
      'TRANSFORMATION_IMAGE_RESULT_MAX_BYTES',
    ] as const;

    it('defaults every input limit to 10 MiB and the result to 50 MiB', () => {
      const value = parse(validEnv);

      for (const key of inputLimits) {
        expect(value[key]).toBe(10 * MIB);
      }
      expect(value.TRANSFORMATION_IMAGE_RESULT_MAX_BYTES).toBe(50 * MIB);
    });

    it.each(limits)('changes only %s when it is set', (key) => {
      const defaults = parse(validEnv);

      const value = parse({ ...validEnv, [key]: '1024' });

      expect(value).toEqual({ ...defaults, [key]: 1024 });
    });

    it.each(
      limits.flatMap((key) =>
        ['0', '-1', '1.5', 'abc'].map((limit) => [key, limit]),
      ),
    )('rejects %s = %p', (key, limit) => {
      const { error } = configValidationSchema.validate({
        ...validEnv,
        [key]: limit,
      });

      expect(error?.message).toContain(key);
    });
  });
});
