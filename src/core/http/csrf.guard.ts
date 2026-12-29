import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { ForbiddenCategory, formatRefusal } from '@/core/logging/refusal-log';
import { apiError, ErrorCode } from './api-error';

/** The custom header a trusted cross-origin frontend sends (`task.md`). */
export const CSRF_HEADER = 'X-CSRF-Protection';
const CSRF_HEADER_VALUE = '1';

/** Methods that never change state: no CSRF check (1.2: GET changes nothing). */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF protection for every state-changing request (POST, PUT, PATCH,
 * DELETE), including the `@Public()` auth routes (`task.md`, security chain
 * step 3; 1.2 "Cookies, CORS, and CSRF").
 *
 * - No `Origin` header: passes. Browsers always send `Origin` on a
 *   cross-origin POST/PUT/PATCH/DELETE, so a request without it isn't a
 *   cross-site forgery; it comes from a non-browser client (curl, tests).
 * - Same origin (`Origin` equals the origin of `PUBLIC_API_BASE_URL`): passes.
 * - Another origin: the exact `Origin` must be in `TRUSTED_ORIGINS` and the
 *   request must carry `X-CSRF-Protection: 1`. Otherwise 403 `csrf_rejected`.
 *   This holds even for a same-site origin (`app.example.com` calling
 *   `api.example.com`): `SameSite=Strict` doesn't stop a compromised
 *   neighbouring subdomain.
 *
 * Why the custom header helps: a page can't add it to a cross-origin request
 * without a CORS preflight, and the preflight succeeds only for an origin in
 * the CORS allowlist (see `cors.ts`).
 *
 * Registered in `AppModule` after `AccessCheckGuard` and before `RbacGuard`,
 * the chain order from 1.3: access, status, CSRF, RBAC.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly logger = new Logger(CsrfGuard.name);
  private readonly trustedOrigins: ReadonlySet<string>;
  /**
   * The API's own origin: scheme, host and port. It comes from the config,
   * not from the request: behind a proxy that ends TLS the app sees plain
   * HTTP, and `Host` is just a header. With `Host`, a page on `http://` of
   * the API's own host would pass as same-origin, and such a page can be
   * planted by anyone who controls the network.
   */
  private readonly apiOrigin: string;

  constructor(configService: ConfigService) {
    this.apiOrigin = new URL(configService.get('PUBLIC_API_BASE_URL')).origin;
    this.trustedOrigins = new Set(configService.get('TRUSTED_ORIGINS'));
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<FastifyRequest>();

    if (SAFE_METHODS.has(request.method)) {
      return true;
    }

    const origin = request.headers.origin;
    if (origin === undefined) {
      return true;
    }
    // An exact match, like `TRUSTED_ORIGINS`: a browser sends the same
    // serialized form as `URL.origin` (lower case, no default port).
    if (origin === this.apiOrigin) {
      return true;
    }

    if (!this.trustedOrigins.has(origin)) {
      this.reject('untrusted_origin');
    }
    if (request.headers[CSRF_HEADER.toLowerCase()] !== CSRF_HEADER_VALUE) {
      this.reject('missing_csrf_header');
    }
    return true;
  }

  /**
   * Logs the category, the exact reason as `detail` and the request id
   * (added by `formatRefusal`): no origin, URL or headers.
   */
  private reject(detail: 'untrusted_origin' | 'missing_csrf_header'): never {
    this.logger.warn(
      formatRefusal(
        { status: 403, category: ForbiddenCategory.CSRF_REJECTED },
        { detail },
      ),
    );
    throw new ForbiddenException(
      apiError(ErrorCode.CSRF_REJECTED, 'Cross-origin request rejected'),
    );
  }
}
