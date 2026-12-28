import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import compression from '@fastify/compress';
import fastifyCookie from '@fastify/cookie';
import { ValidationPipe } from '@nestjs/common';
import {
  initializeTransactionalContext,
  StorageDriver,
} from 'typeorm-transactional';

import { AppModule } from './core/app/app.module';
import { ConfigService } from '@/core/config/config.service';
import { setupCors } from '@/core/http/cors';
import { setupOpenApi } from '@/core/http/openapi';
import { createFastifyOptions } from '@/core/http/fastify-options';
import { registerMultipart } from '@/core/http/multipart';
import { RequestIdLogger } from '@/core/logging/request-id.logger';

async function bootstrap() {
  initializeTransactionalContext({ storageDriver: StorageDriver.AUTO });

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter(createFastifyOptions()),
    // Startup lines wait until the logger below is set, so they use it too.
    // `rawBody`: keeps the request bytes in `request.rawBody`, so strict
    // routes can find a repeated JSON key (`@UpdateUserBody()`).
    { bufferLogs: true, rawBody: true },
  );
  app.useLogger(new RequestIdLogger());

  await app.register(compression);
  // `multipart/form-data` for the photo upload (1.5).
  await registerMultipart(app);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
    }),
  );

  const configService = app.get(ConfigService);

  setupCors(app);

  await app.register(fastifyCookie, {
    secret: configService.get('COOKIE_SECRET'),
  });

  // Does nothing in production.
  setupOpenApi(app);

  const port = configService.get('PORT');

  await app.listen(port);
}

bootstrap().catch((error) => {
  console.error('Failed to start the application', error);
  process.exit(1);
});
