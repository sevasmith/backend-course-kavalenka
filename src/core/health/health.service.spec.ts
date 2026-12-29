import { Test, TestingModule } from '@nestjs/testing';
import { HealthCheckService } from '@nestjs/terminus';
import { HealthService } from './health.service';
import { UserDataErasersHealthIndicator } from '@/core/erasure/user-data-erasers.health';
import { RbacPolicyHealthIndicator } from '@/modules/rbac/rbac-policy.health';
import { TransformationHistoryCursorKeysHealthIndicator } from '@/modules/transformations/history/transformation-history-cursor-keys.health';
import { TransformationsUserRoleHealthIndicator } from '@/modules/transformations/transformations-user-role.health';
import { UserListCursorKeysHealthIndicator } from '@/modules/users/user-list-cursor-keys.health';

describe('HealthService', () => {
  let service: HealthService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HealthService,
        { provide: HealthCheckService, useValue: { check: jest.fn() } },
        {
          provide: RbacPolicyHealthIndicator,
          useValue: { isHealthy: jest.fn() },
        },
        {
          provide: UserDataErasersHealthIndicator,
          useValue: { isHealthy: jest.fn() },
        },
        {
          provide: UserListCursorKeysHealthIndicator,
          useValue: { isHealthy: jest.fn() },
        },
        {
          provide: TransformationsUserRoleHealthIndicator,
          useValue: { isHealthy: jest.fn() },
        },
        {
          provide: TransformationHistoryCursorKeysHealthIndicator,
          useValue: { isHealthy: jest.fn() },
        },
      ],
    }).compile();

    service = module.get<HealthService>(HealthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
