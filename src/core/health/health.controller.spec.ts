import { Test, TestingModule } from '@nestjs/testing';
import { HealthController } from './health.controller';
import { HealthService } from './health.service';

describe('HealthController', () => {
  const checkHealth = jest.fn();
  let controller: HealthController;

  beforeEach(async () => {
    checkHealth.mockReset();
    const module: TestingModule = await Test.createTestingModule({
      controllers: [HealthController],
      // No ConfigService: no setting can switch the check off.
      providers: [{ provide: HealthService, useValue: { checkHealth } }],
    }).compile();

    controller = module.get<HealthController>(HealthController);
  });

  it('returns the result of the full check', async () => {
    const result = { status: 'ok', details: { rbac: { status: 'up' } } };
    checkHealth.mockResolvedValue(result);

    await expect(controller.check()).resolves.toBe(result);
  });

  it('fails when the check fails', async () => {
    const notReady = new Error('not ready');
    checkHealth.mockRejectedValue(notReady);

    await expect(controller.check()).rejects.toBe(notReady);
  });
});
