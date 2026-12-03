import fastifyMultipart from '@fastify/multipart';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

/** The largest uploaded file, bytes (1.5: a photo is at most 5 MiB). */
export const MAX_UPLOAD_FILE_BYTES = 5 * 1024 * 1024;

/**
 * Busboy limits for every multipart request. The photo upload is the only
 * multipart route so far, so the defaults are its rules: one file, no text
 * fields. A later route with other needs passes its own limits to
 * `request.parts()`.
 *
 * Reading stops as soon as a limit is hit: the rest of the body is never
 * buffered.
 */
export const MULTIPART_LIMITS = {
  fileSize: MAX_UPLOAD_FILE_BYTES,
  files: 1,
  fields: 0,
  parts: 1,
  /** Part headers per part (Content-Disposition, Content-Type, ...). */
  headerPairs: 20,
  fieldNameSize: 100,
} as const;

/**
 * Lets routes read `multipart/form-data` with `request.parts()`. The plugin
 * only registers the content-type parser: the body is read when a handler
 * asks for it, so the guards (auth, CSRF, RBAC) run before any upload bytes
 * are read.
 *
 * Shared by `main.ts` and the e2e app, so tests parse uploads like
 * production.
 */
export async function registerMultipart(
  app: NestFastifyApplication,
): Promise<void> {
  await app.register(fastifyMultipart, {
    limits: MULTIPART_LIMITS,
    // A file over `fileSize` is an error (413), not silently cut short.
    throwFileSizeLimit: true,
  });
}
