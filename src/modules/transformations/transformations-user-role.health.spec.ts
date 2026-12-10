import { HealthIndicatorService } from '@nestjs/terminus';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { Role } from '@/modules/rbac/role.entity';
import { TransformationsUserRoleHealthIndicator } from './transformations-user-role.health';

describe('TransformationsUserRoleHealthIndicator', () => {
  let indicator: TransformationsUserRoleHealthIndicator;
  let existsBy: jest.Mock;

  beforeEach(async () => {
    existsBy = jest.fn();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TransformationsUserRoleHealthIndicator,
        HealthIndicatorService,
        { provide: getRepositoryToken(Role), useValue: { existsBy } },
      ],
    }).compile();

    indicator = module.get(TransformationsUserRoleHealthIndicator);
  });

  it('looks for the `user` role by name', async () => {
    existsBy.mockResolvedValue(true);

    await indicator.isHealthy();

    expect(existsBy).toHaveBeenCalledWith({ name: 'user' });
  });

  it('is up when the `user` role exists', async () => {
    existsBy.mockResolvedValue(true);

    await expect(indicator.isHealthy()).resolves.toEqual({
      transformationsUserRole: { status: 'up' },
    });
  });

  it('is down when there is no `user` role', async () => {
    existsBy.mockResolvedValue(false);

    await expect(indicator.isHealthy()).resolves.toEqual({
      transformationsUserRole: {
        status: 'down',
        message: 'Transformations are not ready',
      },
    });
  });

  it('is down, with no DB details, when the roles cannot be read', async () => {
    existsBy.mockRejectedValue(new Error('connection refused to db:5432'));

    await expect(indicator.isHealthy()).resolves.toEqual({
      transformationsUserRole: {
        status: 'down',
        message: 'Transformations are not ready',
      },
    });
  });

  it('becomes up again once the role is created', async () => {
    existsBy.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await expect(indicator.isHealthy()).resolves.toMatchObject({
      transformationsUserRole: { status: 'down' },
    });
    await expect(indicator.isHealthy()).resolves.toEqual({
      transformationsUserRole: { status: 'up' },
    });
  });
});
