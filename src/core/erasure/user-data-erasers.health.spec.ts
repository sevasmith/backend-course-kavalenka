import { HealthIndicatorService } from '@nestjs/terminus';
import { Test, TestingModule } from '@nestjs/testing';

import { UserDataEraserRegistry } from './user-data-eraser.registry';
import {
  PROFILE_PHOTO_ERASER,
  TRANSFORMATIONS_ERASER,
} from './user-data-eraser.types';
import { UserDataErasersHealthIndicator } from './user-data-erasers.health';

describe('UserDataErasersHealthIndicator', () => {
  let indicator: UserDataErasersHealthIndicator;
  let registry: UserDataEraserRegistry;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserDataErasersHealthIndicator,
        UserDataEraserRegistry,
        HealthIndicatorService,
      ],
    }).compile();

    indicator = module.get(UserDataErasersHealthIndicator);
    registry = module.get(UserDataEraserRegistry);
  });

  it('is up when every required eraser is registered', () => {
    registry.register({
      name: PROFILE_PHOTO_ERASER,
      eraseUserData: jest.fn(),
    });
    registry.register({
      name: TRANSFORMATIONS_ERASER,
      eraseUserData: jest.fn(),
    });

    expect(indicator.isHealthy()).toEqual({ erasers: { status: 'up' } });
  });

  it('is down, without module names, when a required eraser is missing', () => {
    expect(indicator.isHealthy()).toEqual({
      erasers: { status: 'down', message: 'User data erasers are not ready' },
    });
  });

  it('is still down when only some required erasers are registered', () => {
    registry.register({
      name: TRANSFORMATIONS_ERASER,
      eraseUserData: jest.fn(),
    });

    expect(indicator.isHealthy()).toMatchObject({
      erasers: { status: 'down' },
    });
  });
});
