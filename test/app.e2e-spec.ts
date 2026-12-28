import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import request from 'supertest';
import {
  initializeTransactionalContext,
  StorageDriver,
} from 'typeorm-transactional';
import { AppModule } from '../src/core/app/app.module';
import { UserDataEraserRegistry } from '../src/core/erasure/user-data-eraser.registry';

describe('AppController (e2e)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    initializeTransactionalContext({ storageDriver: StorageDriver.AUTO });

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
    // See `createTestApp` for why not a port per request.
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
  });

  it('/health (GET)', () => {
    return request(app.getHttpServer())
      .get('/health')
      .expect(200)
      .expect((res) => {
        expect(res.body).toMatchObject({ status: 'ok' });
        // The users module registered the profile-photo eraser (1.6).
        expect(res.body).toMatchObject({
          details: { erasers: { status: 'up' } },
        });
      });
  });

  it('/health (GET) fails while a required eraser is missing', async () => {
    const registry = app.get(UserDataEraserRegistry);
    const missing = jest
      .spyOn(registry, 'missingRequired')
      .mockReturnValue(['transformations']);
    try {
      const res = await request(app.getHttpServer()).get('/health').expect(503);
      // The global filter answers with the generic 503 body.
      expect(res.body).toMatchObject({ code: 'service_unavailable' });
      expect(JSON.stringify(res.body)).not.toContain('transformations');
    } finally {
      missing.mockRestore();
    }
  });
});
