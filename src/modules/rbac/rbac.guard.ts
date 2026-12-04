import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { apiError, ErrorCode } from '@/core/http/api-error';
import {
  ForbiddenCategory,
  formatRefusal,
  UnavailableCategory,
} from '@/core/logging/refusal-log';
import {
  applyAuditWithoutUserIds,
  getRouteAccess,
  RequiredPermission,
  resolveRequestAccess,
} from './rbac.decorators';
import {
  isCriticalOperation,
  RbacAccessCheckEvent,
  RbacAuditLogger,
} from './rbac-audit.logger';
import {
  RbacAuthorizationService,
  RbacDecision,
} from './rbac-authorization.service';
import { RbacPolicyUnavailableError } from './rbac-policy-snapshot.service';

/**
 * What the guard needs from the request. `user` is set only by
 * `AccessCheckGuard`, which runs before this guard: a valid `access_token`
 * cookie of an `active` user. Only the id, never roles from the token.
 */
export interface AuthenticatedRequest {
  user?: { id: string };
  /** Fastify's per-request id, used to find a request in the logs. */
  id?: string;
  /** Read only to see if a declared receipt header is present. */
  headers?: Record<string, string | string[] | undefined>;
}

/**
 * The single place where access is decided for every route (registered as
 * a global guard). Default deny: only `@Public()` routes and routes whose
 * `permission@action` the user holds get through.
 *
 * Errors: 401 `invalid_session`, 403 `permission_denied` (the defaults for
 * those statuses, see `AllExceptionsFilter`) and 503
 * `authorization_unavailable`. The 403 is the same for every denial: it
 * never names the missing permission or the user's roles.
 * `RbacPolicyUnavailableError` from `authorize` is only logged and rethrown
 * unchanged: it is already a 503, and must not become a 403.
 */
@Injectable()
export class RbacGuard implements CanActivate {
  private readonly logger = new Logger(RbacGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly authorizationService: RbacAuthorizationService,
    private readonly audit: RbacAuditLogger,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    // Before any audit line: on the deletion routes no line of this request
    // may carry a user id (1.6 §1.5), including the ones the handler's
    // ownership check writes later.
    applyAuditWithoutUserIds(this.reflector, context);
    const access = resolveRequestAccess(
      getRouteAccess(this.reflector, context.getHandler(), context.getClass()),
      request.headers,
    );

    switch (access.kind) {
      case 'public':
        return true;

      // The handler checks the receipt; RBAC has nothing to decide here.
      case 'receiptPresented':
        return true;

      // `AccessCheckGuard` already answered 401. This is a second line of
      // defence if the guard order ever changes.
      case 'receiptMissing':
        throw new UnauthorizedException();

      case 'undeclared':
      case 'ambiguous':
      case 'invalid': {
        // The startup scan should make this unreachable. If a route slips
        // through anyway, it is blocked, never opened (`task.md`: 503).
        // The details go only to the log; the client gets the same neutral
        // 503 as for any other unavailable authorization.
        this.logger.error(
          formatRefusal(
            {
              status: 503,
              category: UnavailableCategory.ROUTE_CONFIGURATION,
            },
            {
              operation: `${context.getClass().name}.${context.getHandler().name}`,
              detail: access.kind,
              // Set by our own decorators, never by the client. Quoted,
              // since it has spaces.
              problem:
                access.kind === 'invalid'
                  ? JSON.stringify(access.problem)
                  : undefined,
            },
          ),
        );
        throw new ServiceUnavailableException(
          apiError(
            ErrorCode.AUTHORIZATION_UNAVAILABLE,
            'Authorization is temporarily unavailable',
          ),
        );
      }

      case 'permission':
        await this.assertPermission(
          request,
          access,
          `${context.getClass().name}.${context.getHandler().name}`,
        );
        return true;
    }
  }

  /**
   * The `permission` decision for one request: 403 `permission_denied`
   * unless the authenticated user holds `permission@action`, 503 if the
   * policy can't be read. Public for a route that must look at its receipt
   * before the session (`POST /users/{userId}/deletion-confirm`, 1.6
   * §1.3.2): it runs `AccessCheckGuard.authenticate` and then this itself.
   */
  async assertPermission(
    request: AuthenticatedRequest,
    required: RequiredPermission,
    operation: string,
  ): Promise<void> {
    // `userId` comes only from the auth context, never from the request
    // body, params or headers the client controls.
    const userId = request.user?.id;
    // `AccessCheckGuard` already refused a request without a user. This
    // is a second line of defence if the guard order ever changes.
    if (!userId) {
      throw new UnauthorizedException();
    }

    const auditEvent: RbacAccessCheckEvent = {
      actorUserId: userId,
      permission: required.permission,
      action: required.action,
      operation,
      requestId: request.id,
    };

    let decision: RbacDecision;
    try {
      decision = await this.authorizationService.authorize(
        userId,
        required.permission,
        required.action,
      );
    } catch (error) {
      // Logged, then rethrown unchanged: it stays a 503, never a 403.
      if (error instanceof RbacPolicyUnavailableError) {
        this.audit.accessUnavailable(auditEvent, error.category);
      }
      throw error;
    }

    const decisionEvent = {
      ...auditEvent,
      policyVersion: decision.policyVersion,
    };
    if (!decision.allowed) {
      // Logged here, not in the response: the 403 itself stays neutral.
      this.audit.accessDenied(
        decisionEvent,
        ForbiddenCategory.PERMISSION_DENIED,
      );
      throw new ForbiddenException();
    }
    if (isCriticalOperation(required.permission, required.action)) {
      this.audit.accessGranted(decisionEvent);
    }
  }
}
