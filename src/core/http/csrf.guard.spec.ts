import { ExecutionContext, ForbiddenException, Logger } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { CsrfGuard } from './csrf.guard';

interface TestRequest {
  method: string;
  headers: Record<string, string | undefined>;
  id?: string;
}

function contextFor(request: TestRequest): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('CsrfGuard', () => {
  const trusted = 'https://app.example.com';
  const apiHost = 'api.example.com';

  const guardWith = (publicApiBaseUrl: string) => {
    const config: Record<string, unknown> = {
      TRUSTED_ORIGINS: [trusted],
      PUBLIC_API_BASE_URL: publicApiBaseUrl,
    };
    return new CsrfGuard({
      get: (key: string) => config[key],
    } as unknown as ConfigService);
  };

  let guard: CsrfGuard;
  let warn: jest.SpyInstance;

  afterEach(() => jest.restoreAllMocks());

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    guard = guardWith(`https://${apiHost}`);
  });

  const check = (method: string, headers: TestRequest['headers']) =>
    guard.canActivate(
      contextFor({ method, headers: { host: apiHost, ...headers } }),
    );

  const expectRejected = (method: string, headers: TestRequest['headers']) => {
    let error: unknown;
    try {
      check(method, headers);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toMatchObject({
      code: 'csrf_rejected',
    });
  };

  it.each(['GET', 'HEAD', 'OPTIONS'])(
    'lets a safe %s through from any origin',
    (method) => {
      expect(check(method, { origin: 'https://evil.example' })).toBe(true);
    },
  );

  it('lets a request without Origin through (not from a browser)', () => {
    expect(check('POST', {})).toBe(true);
  });

  it('lets a same-origin request through without the header', () => {
    expect(check('POST', { origin: `https://${apiHost}` })).toBe(true);
  });

  it('takes only the origin from a base URL with a path', () => {
    guard = guardWith(`https://${apiHost}/v1`);

    expect(check('POST', { origin: `https://${apiHost}` })).toBe(true);
  });

  it('compares a non-default port', () => {
    guard = guardWith('http://localhost:3007');

    expect(check('POST', { origin: 'http://localhost:3007' })).toBe(true);
    expectRejected('POST', { origin: 'http://localhost:4200' });
  });

  it('does not need Host to match (a proxy may rewrite it)', () => {
    expect(
      check('POST', { origin: `https://${apiHost}`, host: 'app:3007' }),
    ).toBe(true);
  });

  it.each([
    ['the scheme', `http://${apiHost}`],
    ['the port', `https://${apiHost}:8443`],
  ])("rejects the API's own host when %s differs", (_name, origin) => {
    expectRejected('POST', {
      origin,
      host: new URL(origin).host,
      'x-csrf-protection': '1',
    });
  });

  it('rejects an origin that only matches the Host header', () => {
    expectRejected('POST', {
      origin: 'https://evil.example',
      host: 'evil.example',
      'x-csrf-protection': '1',
    });
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'lets a trusted origin with the header through: %s',
    (method) => {
      expect(check(method, { origin: trusted, 'x-csrf-protection': '1' })).toBe(
        true,
      );
    },
  );

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'rejects an untrusted origin even with the header: %s',
    (method) => {
      expectRejected(method, {
        origin: 'https://evil.example',
        'x-csrf-protection': '1',
      });
    },
  );

  it('rejects a trusted origin without the header', () => {
    expectRejected('POST', { origin: trusted });
    expect(warn).toHaveBeenCalledWith(
      'access.refused status=403 category=csrf_rejected detail=missing_csrf_header',
    );
  });

  it('logs an untrusted origin without the origin itself', () => {
    expectRejected('POST', { origin: 'https://evil.example' });
    expect(warn).toHaveBeenCalledWith(
      'access.refused status=403 category=csrf_rejected detail=untrusted_origin',
    );
  });

  it.each(['0', 'true', ' 1', ''])(
    'rejects a trusted origin with the header set to %p',
    (value) => {
      expectRejected('POST', { origin: trusted, 'x-csrf-protection': value });
    },
  );

  it('rejects a same-site neighbour that is not in the list', () => {
    expectRejected('POST', {
      origin: 'https://evil.example.com',
      'x-csrf-protection': '1',
    });
  });

  it('matches the origin exactly (scheme and port count)', () => {
    expectRejected('POST', {
      origin: 'http://app.example.com',
      'x-csrf-protection': '1',
    });
    expectRejected('POST', {
      origin: 'https://app.example.com:8443',
      'x-csrf-protection': '1',
    });
  });

  it('rejects Origin: null', () => {
    expectRejected('POST', { origin: 'null', 'x-csrf-protection': '1' });
  });
});
