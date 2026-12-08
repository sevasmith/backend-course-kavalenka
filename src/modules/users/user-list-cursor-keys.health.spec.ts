import { Logger } from '@nestjs/common';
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

  it('logs a failure once when it starts, not on every probe', () => {
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    keys.isReady.mockReturnValue(true);
    indicator.isHealthy();
    keys.isReady.mockReturnValue(false);
    indicator.isHealthy();
    indicator.isHealthy();
    keys.isReady.mockReturnValue(true);
    indicator.isHealthy();
    keys.isReady.mockReturnValue(false);
    indicator.isHealthy();

    expect(logError).toHaveBeenCalledTimes(2);
    expect(logError).toHaveBeenCalledWith('users.list.cursor_keys_not_ready');
    logError.mockRestore();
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
