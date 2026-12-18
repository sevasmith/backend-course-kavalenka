import { Logger } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';
import { Test, TestingModule } from '@nestjs/testing';

import { TransformationHistoryCursorKeys } from './transformation-history-cursor-keys';
import { TransformationHistoryCursorKeysHealthIndicator } from './transformation-history-cursor-keys.health';

describe('TransformationHistoryCursorKeysHealthIndicator', () => {
  let indicator: TransformationHistoryCursorKeysHealthIndicator;
  const keys = { isReady: jest.fn<boolean, []>() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TransformationHistoryCursorKeysHealthIndicator,
        HealthIndicatorService,
        { provide: TransformationHistoryCursorKeys, useValue: keys },
      ],
    }).compile();

    indicator = module.get(TransformationHistoryCursorKeysHealthIndicator);
  });

  it('is up when the cursor keys are ready', () => {
    keys.isReady.mockReturnValue(true);

    expect(indicator.isHealthy()).toEqual({
      transformationHistoryCursorKeys: { status: 'up' },
    });
  });

  it('logs a failure once when it starts, not on every probe', () => {
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    keys.isReady.mockReturnValue(false);
    indicator.isHealthy();
    indicator.isHealthy();

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(
      'transformations.history.cursor_keys_not_ready',
    );
    logError.mockRestore();
  });

  it('is down, without key ids, when the cursor keys are not ready', () => {
    keys.isReady.mockReturnValue(false);

    expect(indicator.isHealthy()).toEqual({
      transformationHistoryCursorKeys: {
        status: 'down',
        message: 'Transformation history cursor keys are not ready',
      },
    });
  });
});
