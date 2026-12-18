import { MODULE_METADATA } from '@nestjs/common/constants';
import { APP_GUARD } from '@nestjs/core';

import { CsrfGuard } from '@/core/http/csrf.guard';
import { ParamFormatGuard } from '@/core/http/param-format.guard';
import { AccessCheckGuard } from '@/modules/auth/access-check.guard';
import { RbacGuard } from '@/modules/rbac/rbac.guard';
import { AppModule } from './app.module';

interface GuardProvider {
  provide: unknown;
  useClass?: unknown;
  useExisting?: unknown;
}

/**
 * Global guards run in the order they are registered. The chain order is a
 * security rule (1.3 §1.3.1): who is calling, then CSRF, then RBAC. Swapping
 * them would, for example, turn a missing cookie into a 403. The path
 * parameter format comes before all of them (1.4 §1.3.1, step 1).
 */
describe('AppModule security chain', () => {
  it('registers the guards in the order param format → access → CSRF → RBAC', () => {
    const providers = Reflect.getMetadata(
      MODULE_METADATA.PROVIDERS,
      AppModule,
    ) as GuardProvider[];

    const guards = providers
      .filter((provider) => provider.provide === APP_GUARD)
      .map((provider) => provider.useExisting ?? provider.useClass);

    expect(guards).toEqual([
      ParamFormatGuard,
      AccessCheckGuard,
      CsrfGuard,
      RbacGuard,
    ]);
  });
});

/**
 * `sharp` is a native module: without a binary for this system, its
 * `require` throws. Only the transformation worker process and a photo
 * upload may load it, on use, so a broken `sharp` fails those requests
 * with 503 instead of stopping the whole app at startup (2.2 §1.4, 1.5
 * §1.4). An `import` of a `sharp` file anywhere in the app's module graph
 * would break that, and this test catches it.
 */
describe('AppModule without sharp', () => {
  it('loads its whole module graph when sharp can not be loaded', () => {
    jest.isolateModules(() => {
      jest.doMock('sharp', () => {
        throw new Error('Could not load the sharp module');
      });
      expect(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./app.module');
      }).not.toThrow();
    });
  });
});
