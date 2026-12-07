import { randomUUID } from 'node:crypto';

import { ClsModule, ClsServiceManager } from 'nestjs-cls';

/**
 * The request id (1.2: "the request identifier" in every audit event).
 *
 * Fastify gives each request an id (`request.id`); by default it is a
 * counter (`req-1`, `req-2`, ...) that starts over on every restart and
 * repeats across instances. A UUID is unique everywhere, so a log search
 * finds exactly one request. Passed as `genReqId` to every `FastifyAdapter`.
 */
export const generateRequestId = (): string => randomUUID();

/**
 * Makes the request id readable anywhere during a request, without passing
 * it through every method (like React Context instead of prop drilling).
 *
 * `nestjs-cls` mounts a middleware that wraps each request in an
 * `AsyncLocalStorage` context. Middleware runs before guards, so the guards,
 * the services and the exception filter all see the id. The id is Fastify's
 * `request.id` (Nest copies it onto the raw request the middleware gets), so
 * code that reads `request.id` directly logs the same value.
 */
export const RequestContextModule = ClsModule.forRoot({
  global: true,
  middleware: {
    mount: true,
    generateId: true,
    idGenerator: (req: { id: string }) => req.id,
  },
});

/** The current request's id, or `undefined` outside a request (startup). */
export function currentRequestId(): string | undefined {
  const cls = ClsServiceManager.getClsService();
  return cls.isActive() ? cls.getId() : undefined;
}

const OMIT_USER_IDS_KEY = 'logs:omitUserIds';

/**
 * Marks the current request as one whose logs must not carry user ids (the
 * deletion routes, 1.6 §1.5). Set by the guards from the route's
 * `@AuditWithoutUserIds()` marker, read by the loggers that would write
 * an id. Kept in the request context because some of those loggers run
 * without the route at hand (`RbacOwnershipService`, the protected chain
 * a handler runs itself). Outside a request (startup) it does nothing.
 */
export function omitUserIdsFromLogs(): void {
  const cls = ClsServiceManager.getClsService();
  if (cls.isActive()) {
    cls.set(OMIT_USER_IDS_KEY, true);
  }
}

/** `true` when the current request's logs must not carry user ids. */
export function userIdsOmittedFromLogs(): boolean {
  const cls = ClsServiceManager.getClsService();
  return cls.isActive() && cls.get<boolean>(OMIT_USER_IDS_KEY) === true;
}
