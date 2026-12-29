# Audit Fixes Plan

The work from [`audit-compliance.md`](audit-compliance.md), split into tasks that fit into separate conversations. Do this list before [`refactoring-fix-plan.md`](refactoring-fix-plan.md).

## Sessions

| Session | Tasks | Size | Done |
| :-: | --- | --- | :-: |
| 1 | A1, A2 | S + M | [x] |
| 2 | A3, A4 | M + M | [x] |
| 3 | A5, A6 | L + M | [x] |
| 4 | A7 | M | [x] |
| 5 | A8 | L | [x] |
| 6 | A9, A10 | M + M | [x] |
| 7 | A11 | L | [x] |
| 8 | A12 | M | [x] |

To start a session, write: **"Do session 1 from `audit-fixes-plan.md`"**. Sessions go in order. Only session 8 needs all the others first.

## Current state

All sessions are done.

## Rules for every session

1. Read this file and only the files the task names. Don't re-read the whole audit or theory.
2. Keep command output small: `sed -n`, `grep -n`, `tail`. Don't print whole spec files or `users-api-docs.ts`.
3. Every behavior change gets a test that fails without it.
4. While working, run only the related tests. At the end of the session run `npx eslint` (without `--fix`) on the changed files, `npx tsc --noEmit`, all unit tests, and the related e2e files.
5. E2e tests need the database: `docker compose up -d postgres`.
6. Tick the task and the session here, and add one line under "Log".
7. Don't commit unless Seva asks.

In zsh, quote globs: `grep -r x src '--include=*.ts'`.

---

## Tasks

### [x] A1. Add the `/api` prefix (S)

**Audit:** CONV-02, CONV-03, CONV-04, CONV-05, CONV-07

**Change:**

- Add `api/` to four `@Controller(...)` paths in `src/modules/transformations/`: `convert` (text), `images/convert` (image), `transformations` (history and download).
- Replace the old URLs in the unit and OpenAPI specs, the e2e tests, Swagger texts and comments (about 20 files). A search and replace of `/convert`, `/images/convert` and `/transformations/history` after a quote, backtick or space works and leaves the admin URLs alone.
- The controller specs also check `PATH_METADATA` without a leading slash (`convert`, `images/convert`, `transformations`).
- Remove the comments that say "mounted without `/api`".
- Run Prettier on the changed files: some lines become too long.

**Keep:** `/admin/users/{userId}/transformations/history*`, `/auth`, `/users` and `/admin/*` have no prefix. Don't use a global prefix.

**Check:** `POST /convert` gives `404`, `POST /api/convert` works. Text, image and history e2e pass.

### [x] A2. History and download errors (M)

**Audit:** SEC-01 (early format check), SEC-02 (`invalid_cursor` on history)

**Change:**

- Check `itemId` and `userId` in a pipe (new `ParamFormatPipe`) instead of `@ParamFormat`, on `transformation-download`, `admin-transformation-download` and `admin-transformation-history` controllers. Pipes run after guards, so `400` comes after `401` and `403`.
- A bad history cursor returns `bad_request`. `GET /admin/users` keeps `invalid_cursor` (theory 1.7).

**Watch out:**

- `TransformationHistoryAuditInterceptor.outcomeOf` finds a bad cursor by its error code. Give it an error class (like `TransformationHistoryCursorUnavailableError`) so the log still says `invalid_cursor`.
- `TransformationDownloadAuditInterceptor.outcomeOf` never saw a `400` before and would log `internal_error`. Add a reason for it in `transformation-storage-audit.logger.ts`.
- `/users/*` routes keep `@ParamFormat`: theory 1.4–1.6 requires the early check.
- Update "Checked before authentication" in the OpenAPI texts and in `transformation-id.ts`.

**Check:** a bad `itemId` gives `401` without a session, `403` without the right, then `400`.

### [x] A3. Health, docs and CSRF (M)

**Audit:** OPS-01, SEC-03 (`/docs`), SEC-01 (`isSameOrigin`)

**Change:**

- Remove `HEALTH_CHECK_ENABLED` and `getEmptyResponse()`: health controller, service, specs and README, config types and validation, `.env.example`, `test/authorization.e2e-spec.ts`, `test/rbac.e2e-spec.ts`.
- In `src/main.ts`, call `setupOpenApi(app)` only when `NODE_ENV` is not `production`.
- In `csrf.guard.ts`, compare `Origin` with the origin of `PUBLIC_API_BASE_URL`, not with `Host`.

**Watch out:** `test/csrf.e2e-spec.ts` ("accepts a same-origin request") sets `Host`, so it must set `PUBLIC_API_BASE_URL` instead. The unit spec mocks `get: () => [trusted]` for every key.

**Check:** `http://` on the API's own host is rejected when the API is `https://`. `/docs` gives `404` in production.

### [x] A4. Proxy, login limit and first admin (M)

**Audit:** ARCH-01 (`trustProxy`), AUTH-04 and AUTH-06 (global cap), RBAC-03

**Change:**

- New optional setting `TRUST_PROXY`: a hop count or a list of IPs/CIDRs. Default: trust nobody. Reject `true`. Pass it to Fastify in `createFastifyOptions()`.
- Skip the default throttler on `@LoginThrottle()` routes: `skipIf: isLoginThrottled` in `throttler.module.ts`.
- In `rbac-bootstrap.service.ts`, require an `active` admin. New skip reason: `admin_not_active`.

**Watch out:** `createFastifyOptions()` runs before Nest creates `ConfigService`, and the e2e app calls it too.

**Check:** a fake `X-Forwarded-For` doesn't change `req.ip` unless a trusted proxy sent it. The 11th quick login is not `429`, the 31st is. Bootstrap with a blocked user assigns nothing and logs why.

### [x] A5. Shared rate limits in PostgreSQL (L)

**Audit:** ARCH-01 (limiters in process memory)

**Change:** a `ThrottlerStorage` that counts in PostgreSQL. All throttle guards and send limiters already use this interface, so they don't change.

- New table for counters (key, hits, window end, blocked until), a migration, and a periodic cleanup of old rows.
- One atomic `INSERT … ON CONFLICT DO UPDATE … RETURNING` per hit, using the database clock.

**Watch out:**

- `self-deletion.service.ts` calls `sendLimiter.consume()` near its transactions. The counter must use its own connection, so a rollback doesn't give the attempt back and no lock is held.
- When the database is down, `/health` must still answer `503`, not `500`. Suggested: fall back to an in-memory counter and log it.
- Keep the same block behavior as the library (`blockDuration`).
- E2e files share one database, so counters must not leak between tests.

**Check:** two storage instances share one limit; parallel hits are all counted.

### [x] A6. Shared failed-login counter (M)

**Audit:** ARCH-01 (`LoginAttemptLimiter`). Do it right after A5.

**Change:** move `LoginAttemptLimiter` from its `Map` to PostgreSQL. `reserve`, `reset` and `release` become async; update `AuthService.login`.

**Watch out:**

- Keep the sliding 15-minute window and the "reserve before the hash check" order. Parallel requests must not pass the limit.
- Don't store the raw email: use a keyed hash, like `AuditIdService.forEmail`.
- A database error here is `503`, never "allowed".

**Check:** the existing `login-attempt-limiter.spec.ts` rules still hold; six parallel wrong logins give at most five password checks.

### [x] A7. Stream CSV (M)

**Audit:** CONV-01 (CSV rows and output)

**Read:** `csv-format.ts`, `text-transformers.ts`, `text-shapes.ts`, `text-size.ts`, `utf8-text.ts` in `src/modules/transformations/text/`.

**Change:**

- CSV output: write row by row with the streaming `csv-stringify`, not `csv-stringify/sync`.
- CSV input: don't collect all rows where the target can be written record by record. CSV → JSON is the clear case. XML and YAML may stay as they are if their writers need the full tree; say so in the code.

**Watch out:** today a failed conversion writes no partial file. With streaming, a bad row can appear after some output, so the partial output must be dropped and the client must still get `400`. Keep the lone-surrogate check and the `413` limit.

**Check:** the output is byte-for-byte the same as before. Compare peak memory for a 10 MiB CSV → JSON before and after (before: about 996 MB).

### [x] A8. Saved files: several instances and memory (L)

**Audit:** ARCH-01 and CONV-06 (local copy), CONV-06 (whole file in memory)

**Decision:** keep the waiting copy on the instance's disk, and let each instance save **its own** copies. No shared disk and no migration are needed, and the response still doesn't wait for object storage (theory 2.4 §1.3.1).

**Change:**

- `TransformationSaveWorker` lists the keys in its own waiting folder and selects only `pending` rows with these keys. Another instance's rows are not touched.
- A separate step moves rows older than `TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS` to `error`, on any instance.
- `StorageAdapter.write` also accepts a stream with a known size. The save worker streams the file; the photo upload keeps its `Buffer`.

**Watch out:**

- A lost copy now becomes `error` after the maximum age, not at once. `test/transformation-save-errors.e2e-spec.ts` has a test for the old behavior.
- If the row was deleted, its waiting copy must be deleted too, or it stays on disk forever.
- Local adapter: keep "temp file, then rename". S3: send `ContentLength`; a stream can't be sent twice, so check how SDK retries behave and rely on the worker's own retry.
- A cut-off stream must never become `available`: compare the written size with `output_size`.

**Check:** two workers with different folders: each saves its own file, exactly once.

### [x] A9. Registration contract and deletion bodies (M)

**Audit:** AUTH-02, USER-01, AUTH-03 (link format), SEC-05 (deletion routes)

**Change:**

- `201` of register and `200` of confirm return the 7-field Safe Profile. Reuse `toUserProfileResponse`.
- The registration magic link becomes `attemptId.secret`, like the login link. Find the attempt by id, then compare the HMAC.
- The deletion resend and confirm routes in `users.controller.ts` strip unknown fields instead of answering `400`.

**Watch out:** `RegisterResultDto`, its OpenAPI docs and the registration e2e tests expect 3 fields. `FakeMailService` in `test/create-test-app.ts` returns the whole URL fragment, so it needs no change.

### [x] A10. Optional `Idempotency-Key` for an admin's `DELETE` (M)

**Audit:** USER-05 (key)

**Change:** on `DELETE /users/{userId}` the header is optional; without it the server generates the 32-hex `jobId`. A present but malformed key is still `400`.

**Keep:** the key stays required on `POST /users/{userId}/deletion-confirm`. The user loses the session there and needs to know the `jobId` in advance.

**Watch out:** `RequireIdempotencyKey` uses `HeaderFormat`, which fails on a missing header.

**Check:** a repeat without a key, or with a new one, returns the existing `jobId` and creates no second job.

### [x] A11. User list filters (L)

**Audit:** USER-07

**Change:** add `created_after`, `created_before` and `search` (substring over `email` and `displayName`) to `GET /admin/users`. The theory's `searchBy` + `q` stay. `search` together with `searchBy` is `400`.

**Read:** `user-list-params.ts`, `user-list-query.ts`, `user-list-sql.ts`, `user-list-cursor.ts`, `users-list-audit.ts` in `src/modules/users/`.

**Watch out:**

- The new filters must be part of the cursor's `queryTag`, or a cursor could be used with other filters.
- Escape `%`, `_` and `\` in `search`. Log only the filter names, never the values.
- A substring search can't use the current prefix indexes. Decide between a `pg_trgm` index and relying on the existing query timeout, and write the reason down.

### [x] A12. Close the audit (M)

- Run everything: lint, `tsc`, unit tests, all e2e tests, build.
- Update the statuses and the triage in `audit-compliance.md`, and add the decisions below to it.
- Update `.env.example`, `README.md` and the "ask the mentor" notes in `docs/plans/` where they changed.
- Prepare a short list of the decisions for the mentor.

---

## Decisions on the mentor questions

Rule: where both documents can be met at once, do that. Where they exclude each other, keep the theory's version, because it has the full contract, unless `task.md` is clearly simple to follow.

| Item | Decision | Task |
| --- | --- | --- |
| AUTH-02, USER-01: 3 fields after registration | **Change** to 7 fields. The theory's 3 are included | A9 |
| AUTH-03: link without `attemptId` | **Change** to `attemptId.secret`, the same as login | A9 |
| USER-05: mandatory key | **Change**: optional for an admin's `DELETE` | A10 |
| USER-07: missing filters | **Change**: add them, keep the theory's | A11 |
| SEC-01, SEC-03: receipt routes | Keep. After deletion starts, the user has no session | – |
| SEC-04: `409` for a taken email | Keep. Both documents list this `409` | – |
| SEC-05: `400` for unknown fields on `PATCH` and email change | Keep. Theory 1.5 explains why: a typo must not look like success | – |
| AUTH-03: separate HMAC keys | Keep. One key per purpose is safer | – |
| AUTH-04: login resend without `replaced` | Keep. The old code stops working either way | – |
| USER-03: email change through separate routes, direct change by an admin | Keep. Theory gives the full contract | – |
| USER-05: self-deletion only by email, `202` body | Keep. Safer, and the job status says more than `deleting` | – |
| CONV-01: JSON, XML, YAML and images in memory | Keep. The libraries need the whole document; size limits protect the server | – |
| CONV-05: `snapshotAt` and global history | Keep. The snapshot is in the signed cursor; an admin reads one user's history | – |
| CONV-07: `download_any` only on the admin route | Keep. Another user's file is `404` on the own route | – |
| CONV-08: history rows deleted after 90 days | Keep. Theory 2.3 requires it, and the file is deleted first | – |

## Log

- 2026-12-28: plan written, nothing started.
- 2026-12-28: session 1 (A1, A2) done: `/api` prefix on the transformation routes; `ParamFormatPipe` puts `400` after `401`/`403`; a bad history cursor is `bad_request`. For A12: `docs/plans/` 2.3 and 2.4 still describe the old behavior.
- 2026-12-28: session 2 (A3, A4) done: `/health` can't be switched off; no `/docs` in production (checked inside `setupOpenApi()`, so a test covers it); CSRF compares with `PUBLIC_API_BASE_URL`; `TRUST_PROXY` (at most 10 hops, our choice); login and refresh have only their own limit; bootstrap needs an `active` admin. For A12: `docs/plans/1.1_rbac.md` still says the admin only has to exist.
- 2026-12-28: session 3 (A5, A6) done: all rate limits and the failed-login counter live in one table, `rate_limit_counters`, with a sliding window, their own small connection pool and keys hashed with `AUDIT_LOG_HMAC_KEY` (must be the same on all instances). Database down: throttlers count in memory, login is `503`. For A12: the open question about in-memory counters in `docs/plans/1.2_authentication.md`.
- 2026-12-28: session 4 (A7) done: CSV → JSON streams from end to end, and CSV output is written row by row. XML and YAML still need the full tree. Output is byte-for-byte the same. Peak memory for a 10 MiB CSV → JSON: 308 → 130 MB with 8 columns, 705 → 201 MB with 1.3M short rows (own measurement; the file behind the audit's 996 MB is not known).
- 2026-12-28: session 5 (A8) done: each instance saves only the copies in its own folder, as a stream; an advisory lock stops two processes with one folder from saving a file twice; a lost copy becomes `error` after the maximum age; copies without a row are deleted after 1 hour. S3 uploads send `ContentLength` without the SDK's extra checksum; not tested against a real S3 or MinIO. For A12: Notes 4–5 and tasks 5 and 15 in `docs/plans/` 2.4.
- 2026-12-28: session 6 (A9, A10) done: register and confirm return the 7-field Safe Profile; the registration link is `attemptId.secret` (links already sent get the usual `400`, they live 10 minutes); the two deletion routes strip unknown fields; `Idempotency-Key` is optional on an admin's `DELETE`. The index on the link's hash is unused now but stays. For A12: `docs/plans/` 1.2 (line 58) and 1.6 (task 11, line 60).
- 2026-12-28: session 7 (A11) done: `search`, `created_after` (inclusive) and `created_before` (exclusive) on `GET /admin/users`, all part of the cursor's tag. `search` has a `pg_trgm` index: without it a search with no match takes 3–5 s at 1M users, over the 2 s timeout. For A12: `docs/plans/` 1.7 (lines 26–34, 50); the database user must be allowed to create `pg_trgm`.
- 2026-12-28: session 8 (A12) done: `audit-compliance.md` has 20 items met and 18 kept by decision (before: 13 met), and the list for the mentor is `docs/plans/mentor-decisions.md`. Lint, `tsc`, build, 3567 unit and 623 e2e tests pass. Also fixed the random e2e failures: supertest could share a port with another local program, so the test app now listens on `127.0.0.1` once. Not tested: a real S3 or MinIO.
- 2026-12-29: packages updated because of known vulnerabilities. Two changes came with the new Fastify: `TRUST_PROXY` takes only addresses, because Fastify no longer trusts a number of proxies (A4 allowed one), and a path parameter over 256 characters needs our own `404`.
