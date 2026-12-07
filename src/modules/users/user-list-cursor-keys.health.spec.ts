import { HealthIndicatorService } from '@nestjs/terminus';
import { Test, TestingModule } from '@nestjs/testing';

import { UserListCursorKeys } from './user-list-cursor-keys';
import { UserListCursorKeysHealthIndicator } from './user-list-cursor-keys.health';

describe('UserListCursorKeysHealthIndicator', () => {
  let indicator: UserListCursorKeysHealthIndicator;
  const keys = { isReady: jest.fn<boolean, []>() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserListCursorKeysHealthIndicator,
        HealthIndicatorService,
        { provide: UserListCursorKeys, useValue: keys },
      ],
    }).compile();

    indicator = module.get(UserListCursorKeysHealthIndicator);
  });

  it('is up when the cursor keys are ready', () => {
    keys.isReady.mockReturnValue(true);

    expect(indicator.isHealthy()).toEqual({
      userListCursorKeys: { status: 'up' },
    });
  });

  it('is down, without key ids, when the cursor keys are not ready', () => {
    keys.isReady.mockReturnValue(false);

    expect(indicator.isHealthy()).toEqual({
      userListCursorKeys: {
        status: 'down',
        message: 'User list cursor keys are not ready',
      },
    });
  });
});
