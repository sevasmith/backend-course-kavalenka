import { NestFactory } from '@nestjs/core';

import { ConfigService } from '@/core/config/config.service';

// The real module validates `.env` and connects to the database.
jest.mock('./core/app/app.module', () => ({ AppModule: class {} }));

/** `main.ts` starts the app as soon as it is imported. */
describe('main', () => {
  it('listens on the configured port and host', async () => {
    const config: Record<string, unknown> = {
      PORT: 3007,
      HOST: '0.0.0.0',
      // No API docs: they would need a real app.
      NODE_ENV: 'production',
    };
    const configService = { get: (key: string) => config[key] };

    const listening = new Promise<unknown[]>((resolve) => {
      jest.spyOn(NestFactory, 'create').mockResolvedValue({
        get: (token: unknown) =>
          token === ConfigService ? configService : undefined,
        useLogger: jest.fn(),
        register: jest.fn(),
        useGlobalPipes: jest.fn(),
        enableCors: jest.fn(),
        listen: (...args: unknown[]) => resolve(args),
      } as never);
    });

    jest.requireActual('./main');

    expect(await listening).toEqual([3007, '0.0.0.0']);
  });
});
