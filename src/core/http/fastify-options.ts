import type { FastifyServerOptions } from 'fastify';

import { generateRequestId } from '@/core/logging/request-context';

/**
 * The longest path parameter the router will match.
 *
 * Fastify's router stops at 100 characters by default: a longer value
 * matches no route and becomes a 404 before any guard runs. The 1.4 `userId`
 * may be up to 128 characters, and one character more must still reach
 * `ParamFormatGuard` to get its 400. The extra room covers that and future
 * formats; the guard of each route decides what is actually valid.
 */
export const MAX_PATH_PARAM_LENGTH = 256;

/**
 * The Fastify options of the app. Shared by `main.ts` and the e2e app, so
 * tests route requests exactly like production.
 */
export function createFastifyOptions(): FastifyServerOptions {
  return {
    genReqId: generateRequestId,
    routerOptions: { maxParamLength: MAX_PATH_PARAM_LENGTH },
  };
}
