import fastifyCookie from '@fastify/cookie';
import { InjectionToken, Type, ValidationPipe } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import {
  initializeTransactionalContext,
  StorageDriver,
} from 'typeorm-transactional';

import { setupCors } from '../src/core/http/cors';
import { MailService } from '../src/core/mail/mail.service';
import { createFastifyOptions } from '../src/core/http/fastify-options';
import { registerMultipart } from '../src/core/http/multipart';

/**
 * Stands in for the SMTP mailer: keeps the last secret sent to each address,
 * so a test can confirm with it. `fail()` makes the next send throw.
 */
export class FakeMailService {
  private readonly secrets = new Map<string, string>();
  private failNext = false;

  sendRegistrationOtp(to: string, code: string): Promise<void> {
    return this.deliver(to, code);
  }

  sendRegistrationMagicLink(to: string, url: string): Promise<void> {
    return this.deliver(to, new URL(url).hash.slice(1));
  }

  sendLoginOtp(to: string, code: string): Promise<void> {
    return this.deliver(to, code);
  }

  /** Keeps the whole `attemptId.secret` token from the fragment. */
  sendLoginMagicLink(to: string, url: string): Promise<void> {
    return this.deliver(to, new URL(url).hash.slice(1));
  }

  sendEmailChangeOtp(to: string, code: string): Promise<void> {
    return this.deliver(to, code);
  }

  /** Keeps the whole `challengeId.secret` token from the fragment. */
  sendEmailChangeMagicLink(to: string, url: string): Promise<void> {
    return this.deliver(to, new URL(url).hash.slice(1));
  }

  sendDeletionOtp(to: string, code: string): Promise<void> {
    return this.deliver(to, code);
  }

  /** Keeps the whole `challengeId.secret` token from the fragment. */
  sendDeletionMagicLink(to: string, url: string): Promise<void> {
    return this.deliver(to, new URL(url).hash.slice(1));
  }

  lastSecret(to: string): string {
    const secret = this.secrets.get(to);
    if (secret === undefined) {
      throw new Error(`No email was sent to ${to}`);
    }
    return secret;
  }

  fail(): void {
    this.failNext = true;
  }

  private deliver(to: string, secret: string): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error('ECONNREFUSED'));
    }
    this.secrets.set(to, secret);
    return Promise.resolve();
  }
}

/** A provider replaced by a test double (`createTestApp`'s `overrides`). */
export interface ProviderOverride {
  token: InjectionToken;
  value: unknown;
}

/**
 * The real application (database, guards, validation) with the fake mailer.
 * Config comes from `.env`; `env` overrides single values.
 *
 * `ConfigModule.forRoot()` reads the config when its file is imported, so
 * `AppModule` is imported only after `process.env` is set. Jest gives every
 * test file its own module registry, so each file gets its own config.
 *
 * `extraImports` adds test-only modules (e.g. routes no real endpoint has
 * yet). They go through the same guards and startup route scan.
 *
 * `overrides` replaces single providers (e.g. the storage adapter) with a
 * test double, the same way the mailer is replaced.
 */
export async function createTestApp(
  env: Record<string, string> = {},
  extraImports: Type[] = [],
  overrides: ProviderOverride[] = [],
): Promise<{
  app: NestFastifyApplication;
  mail: FakeMailService;
}> {
  Object.assign(process.env, env);
  // A synchronous require: Jest does not support `import()` without flags.
  const { AppModule } = jest.requireActual<
    typeof import('../src/core/app/app.module')
  >('../src/core/app/app.module');

  initializeTransactionalContext({ storageDriver: StorageDriver.AUTO });

  const mail = new FakeMailService();
  const builder = Test.createTestingModule({
    imports: [AppModule, ...extraImports],
  })
    .overrideProvider(MailService)
    .useValue(mail);
  for (const { token, value } of overrides) {
    builder.overrideProvider(token).useValue(value);
  }
  const moduleFixture = await builder.compile();

  const app = moduleFixture.createNestApplication<NestFastifyApplication>(
    // The same request ids, router limits and raw body as in main.ts.
    new FastifyAdapter(createFastifyOptions()),
    { logger: false, rawBody: true },
  );
  // The same pipe as in main.ts.
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  // The same cookie plugin and CORS as in main.ts.
  await app.register(fastifyCookie);
  // The same multipart parser and limits as in main.ts.
  await registerMultipart(app);
  setupCors(app);
  await app.init();
  // One fixed port on 127.0.0.1. Otherwise supertest opens a new port on all
  // addresses for every request, and macOS allows that even if another local
  // program already has the port on 127.0.0.1: that program then answers.
  await app.listen(0, '127.0.0.1');

  return { app, mail };
}
