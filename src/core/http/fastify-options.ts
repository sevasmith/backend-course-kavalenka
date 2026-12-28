// Loads `.env` into `process.env` (a variable that is already set wins).
// The options below are built before Nest creates `ConfigService`, so a
// value set only in `.env` must be readable without it.
import 'dotenv/config';

import type { FastifyServerOptions } from 'fastify';

import { parseTrustProxy } from '@/core/config/trust-proxy';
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
 *
 * `trustProxy` decides what `request.ip` is, and the per-IP limits count by
 * it. A bad `TRUST_PROXY` throws here, so the app doesn't start with it.
 */
export function createFastifyOptions(): FastifyServerOptions {
  return {
    genReqId: generateRequestId,
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    routerOptions: { maxParamLength: MAX_PATH_PARAM_LENGTH },
  };
}
