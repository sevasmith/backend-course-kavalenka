# Compliance Audit

Audit of the codebase against the technical specification in [`docs/task.md`](docs/task.md).

## Summary

| Area | ✅ MET | 🟡 PARTIAL | ❌ DEVIATES | ⬜ MISSING | Total |
| --- | :-: | :-: | :-: | :-: | :-: |
| [Architecture](#architecture) | 1 | 2 | 0 | 0 | 3 |
| [Security](#security) | 1 | 1 | 4 | 0 | 6 |
| [Authentication](#authentication) | 2 | 2 | 2 | 0 | 6 |
| [RBAC](#rbac) | 4 | 0 | 1 | 0 | 5 |
| [Users](#users) | 3 | 1 | 3 | 0 | 7 |
| [Conversion](#conversion) | 1 | 1 | 7 | 0 | 9 |
| [Operations](#operations) | 1 | 1 | 0 | 0 | 2 |
| **Total** | **13** | **8** | **17** | **0** | **38** |

Many deviations from `docs/task.md` are required by `docs/theory/`. See the [Triage](#triage) before changing code.

## Overview

| ID | Requirement | Status |
| --- | --- | --- |
| ARCH-01 | Stateless monolith, PostgreSQL, horizontal scaling | 🟡 PARTIAL |
| ARCH-02 | Dual `StorageAdapter` | ✅ MET |
| ARCH-03 | Secret keys and startup checks | 🟡 PARTIAL |
| SEC-01 | Unified Security Chain | 🟡 PARTIAL |
| SEC-02 | Standard status and error codes | ❌ DEVIATES |
| SEC-03 | Default-Deny | ❌ DEVIATES |
| SEC-04 | Error masking | ❌ DEVIATES |
| SEC-05 | DTO whitelisting | ❌ DEVIATES |
| SEC-06 | Payload attack protection | ✅ MET |
| AUTH-01 | Registration validation and hashing | ✅ MET |
| AUTH-02 | Registration confirmation modes | ❌ DEVIATES |
| AUTH-03 | Registration email challenge protocols | ❌ DEVIATES |
| AUTH-04 | Login and two-step confirmation | 🟡 PARTIAL |
| AUTH-05 | Challenge `consumed_reason` enum | ✅ MET |
| AUTH-06 | Token lifecycle and cookies | 🟡 PARTIAL |
| RBAC-01 | Mandatory RBAC tables | ✅ MET |
| RBAC-02 | In-memory policy snapshot | ✅ MET |
| RBAC-03 | Permissions catalog and bootstrap | ❌ DEVIATES |
| RBAC-04 | Super-administrator invariant | ✅ MET |
| RBAC-05 | Administrative API | ✅ MET |
| USER-01 | Safe Profile contract | 🟡 PARTIAL |
| USER-02 | View a user | ✅ MET |
| USER-03 | Update a user | ❌ DEVIATES |
| USER-04 | Profile photo | ✅ MET |
| USER-05 | Account deletion request and idempotency | ❌ DEVIATES |
| USER-06 | Deletion worker and finalization | ✅ MET |
| USER-07 | Admin user list | ❌ DEVIATES |
| CONV-01 | Converter core constraints | ❌ DEVIATES |
| CONV-02 | Text conversion engine | ❌ DEVIATES |
| CONV-03 | Image conversion engine | ❌ DEVIATES |
| CONV-04 | Format registry | ❌ DEVIATES |
| CONV-05 | Operation history | ❌ DEVIATES |
| CONV-06 | Asynchronous result saving | 🟡 PARTIAL |
| CONV-07 | Saved-file download | ❌ DEVIATES |
| CONV-08 | Saved-file retention | ❌ DEVIATES |
| CONV-09 | Storage cleanup and orphan reconciliation | ✅ MET |
| OPS-01 | Readiness and health checks | 🟡 PARTIAL |
| OPS-02 | Correlation IDs and safe logging | ✅ MET |

---

## Triage

Every `PARTIAL` and `DEVIATES` item, checked against `docs/task.md` and the Practical Assignment (PA) sections in `docs/theory/`. The disputed claims were also checked in the code. No source code was changed.

| Tag | Used when |
| --- | --- |
| `[FIX]` | A real bug, or fails both documents, or fails `task.md` and theory gives no support for it |
| `[INTENTIONAL_THEORY]` | Theory explicitly requires it, and `task.md` is silent or can be met at the same time |
| `[CONFLICT_ASK_MENTOR]` | The two documents require different things, so one implementation can't satisfy both. The code follows theory unless noted |

An item with several findings has one row per finding. "§" numbers are sections of the PA unless marked "Theory part".

| ID | Finding | Verdict | Basis |
| --- | --- | --- | --- |
| ARCH-01 | `trustProxy` is not set | `[FIX]` | Behind an L7 balancer all clients share one IP, which breaks the per-IP limits in `task.md` §2 and theory 1.2 §1.6. Trust only the known proxy: a blanket `true` lets clients fake their IP |
| ARCH-01 | Limiters count in process memory | `[FIX]` | With N instances every limit becomes N times larger than `task.md` §2 and 1.2 §1.6 allow. Where to store counters is an open question in `docs/plans/1.2_authentication.md` |
| ARCH-01 | `save=true` copy is on the instance's own disk | `[FIX]` | Same defect as CONV-06 |
| ARCH-03 | Extra HMAC keys, user-list key ring, `PUBLIC_API_BASE_URL` | `[INTENTIONAL_THEORY]` | 1.2 §1.5 (separate audit-log key), 1.4 §1.1 (base URL), 1.5 §1.1 (email-change key, registration key kept separate), 1.6 §1.1 (deletion key), 1.7 §1.1 (key ring). The second ring, for the history cursor, serves the HMAC-signed cursor in `task.md` §5 |
| SEC-01 | `userId` / `Idempotency-Key` format is checked before the session, on `/users/*` | `[INTENTIONAL_THEORY]` | 1.4 §1.3.1 step 1, 1.5 §1.3.1 step 1, 1.6 §1.3.3 step 1 |
| SEC-01 | The same early check on the history and download routes | `[FIX]` | Low priority. 2.x doesn't ask for it, and 1.3 §1.4 puts `400` after authorization |
| SEC-01 | Receipt routes skip stages 1, 2 and 4 | `[CONFLICT_ASK_MENTOR]` | Same question as SEC-03 |
| SEC-01 | `isSameOrigin` ignores the scheme | `[FIX]` | Low priority. An `http://` page on the same host counts as same-origin, but `task.md` §1 and 1.3 §1.3.5 require the check for every different origin |
| SEC-02 | `invalid_cursor` on `GET /admin/users` | `[INTENTIONAL_THEORY]` | 1.7 §1.3.2 names the code |
| SEC-02 | `invalid_cursor` on transformation history | `[FIX]` | Low priority. 2.3 §1.4 names no code, so the `task.md` §1 table applies: `bad_request` |
| SEC-02 | `self_confirmation_required` | `[INTENTIONAL_THEORY]` | 1.6 §1.3.3 step 3. Goes away if the mentor picks `task.md` for USER-05 |
| SEC-02 | `file_not_ready` | `[INTENTIONAL_THEORY]` | 2.4 §1.3.2 |
| SEC-03 | `@ReceiptHeader` opens a route without `@Public()` | `[CONFLICT_ASK_MENTOR]` | `task.md` §1: access opens "exclusively" with `@Public()`. 1.3 §1.3.2 and 1.6 §1.3.4: receipt routes exist and are **not** public |
| SEC-03 | `/docs` and `/docs-json` are open | `[FIX]` | Both documents deny by default, and the public list in 1.3 §1.3.2 has no docs route. Theory requires OpenAPI, but not that it is public |
| SEC-04 | Register and resend reveal that an email exists | `[CONFLICT_ASK_MENTOR]` | `task.md` §1 forbids it but also lists duplicate email as `409`. 1.0 §1.4 makes an explicit `409` the default and allows a neutral answer |
| SEC-05 | Unknown fields get `400` on `PATCH` and email-change routes | `[CONFLICT_ASK_MENTOR]` | `task.md` §1: strip them. 1.5 §1.3.1 and §1.4: `400` |
| SEC-05 | Unknown fields get `400` on the deletion-challenge routes | `[FIX]` | Low priority. 1.6 doesn't ask for it, so `task.md` stripping applies. Decide together with the row above |
| AUTH-02 | `201` and confirm `200` return 3 fields | `[CONFLICT_ASK_MENTOR]` | `task.md` §2 and §4: 7-field Safe Profile. 1.0 §1.3.1 and §1.3.2: `id`, `email`, `status` |
| AUTH-03 | Registration magic link has no `attemptId.` | `[CONFLICT_ASK_MENTOR]` | `task.md` §2: `attemptId.secret`. 1.0 §1.3.2: the identifier "is not part of" the token |
| AUTH-03 | Registration uses its own HMAC key | `[CONFLICT_ASK_MENTOR]` | `task.md` §2: `LOGIN_CHALLENGE_HMAC_KEY`. 1.5 §1.1: registration and login keys "are not combined" |
| AUTH-04 | Global 10 req / 10 s cap on login | `[FIX]` | The 11th quick request gets `429`, though both documents set the limit at 30 per minute (`task.md` §2, 1.2 §1.6). Neither asks for the extra cap |
| AUTH-04 | Login resend updates the row without `replaced` | `[CONFLICT_ASK_MENTOR]` | `task.md` §2 defines `replaced` as "invalidated by a resend" for both tables. 1.2 §1.3.2, resend step 3: replace `secret_hash` in the same attempt |
| AUTH-06 | Global 10 req / 10 s cap on refresh | `[FIX]` | Same as AUTH-04. It also makes the 120 per minute in 1.4 §1.6 unreachable |
| AUTH-06 | `AUTH_COOKIE_SAME_SITE=none` is possible | `[INTENTIONAL_THEORY]` | 1.2 §1.3.3 requires it for a frontend on another site. The default stays `Strict`, as `task.md` says |
| RBAC-03 | `user` role also gets `transformations@convert`, `history`, `download` | `[INTENTIONAL_THEORY]` | 2.0 §1.1. The `task.md` §3 list names only the `users` actions, so confirm it in passing |
| RBAC-03 | Bootstrap admin may be non-active | `[FIX]` | Real bug: RBAC can start with no working administrator. 1.5 §1.1 and 1.6 §1.1 count only `active` holders, and `task.md` §3 forbids zero |
| USER-01 | `photoUrl` is absolute | `[INTENTIONAL_THEORY]` | 1.4 §1.3.3 and §1.3.4: an HTTPS URL built from `PUBLIC_API_BASE_URL` |
| USER-01 | Registration returns 3 fields | `[CONFLICT_ASK_MENTOR]` | Same question as AUTH-02 |
| USER-03 | Own `email` in `PATCH` gets `403`, with separate `email-change` routes | `[CONFLICT_ASK_MENTOR]` | `task.md` §4: `PATCH` starts the two-step confirmation. 1.5 §1.3.1 and §1.3.2: `403` and separate routes |
| USER-03 | Admin changes an email without confirmation | `[CONFLICT_ASK_MENTOR]` | `task.md` §4: a changed email is confirmed. 1.5 §1.2 scenario 6 and §1.3.1: direct change |
| USER-05 | Self-deletion through `DELETE` is blocked | `[CONFLICT_ASK_MENTOR]` | `task.md` §4: allowed with `users@delete`. 1.6 §1.3.3 step 3: `403`, email challenge only |
| USER-05 | `Idempotency-Key` is mandatory | `[CONFLICT_ASK_MENTOR]` | `task.md` §4: optional, the server generates `jobId`. 1.6 §1.3.3: the client's header becomes the `jobId` |
| USER-05 | `202` returns the job status and `statusUrl` | `[CONFLICT_ASK_MENTOR]` | `task.md` §4: `{ jobId, status: "deleting" }`. 1.6 §1.3.2 and §1.3.3: job status plus `statusUrl` |
| USER-07 | Client `snapshotAt` is rejected | `[INTENTIONAL_THEORY]` | 1.7 §1.3.1: other parameters get `400`, the server sets it. `task.md` §4 says "accepts **or** generates", so both are met |
| USER-07 | No `created_after`, `created_before` or substring `search` | `[CONFLICT_ASK_MENTOR]` | `task.md` §4 requires them. 1.7 §1.3.1 rejects them and allows only `searchBy` + `q` with a prefix match |
| CONV-01 | JSON, XML, YAML and images are held whole in memory | `[CONFLICT_ASK_MENTOR]` | `task.md` §5: strictly streaming. Theory part of 2.0 "Streaming Processing" and 2.1 "Encoding and Constraints": some libraries build the full model, and the size limit protects them |
| CONV-01 | CSV rows and output are collected in memory | `[FIX]` | Theory part of 2.1: CSV is a stream when the library supports it. `csv-parse` and `csv-stringify` do. Today only the reading is streamed |
| CONV-02 | `/api` is missing from `/convert` | `[FIX]` | `task.md` §5 and 2.1 §1.3.1 |
| CONV-03 | `/api` is missing from `/images/convert` | `[FIX]` | `task.md` §5 and 2.2 §1.3.1 |
| CONV-04 | `/api` is missing from both `formats` routes | `[FIX]` | `task.md` §5, 2.1 §1.3.3 and 2.2 §1.3.4 |
| CONV-05 | `/api` is missing from own history | `[FIX]` | `task.md` §5 and 2.3 §1.3.2 |
| CONV-05 | Client `snapshotAt` is rejected | `[CONFLICT_ASK_MENTOR]` | `task.md` §5 lists a `snapshotAt` parameter. 2.3 §1.3.1 and §1.3.5 have none. The code keeps one inside the signed cursor |
| CONV-05 | No global history view | `[CONFLICT_ASK_MENTOR]` | `task.md` §5: `history_any` shows the global history. 2.0 §1.1 and 2.3 §1.3.3: the history of one specified user, on the admin route |
| CONV-06 | A result is first copied to a temporary area | `[INTENTIONAL_THEORY]` | 2.4 §1.3.1, `save=true` step 2 |
| CONV-06 | Another instance can't read that copy | `[FIX]` | Real bug: the row becomes `error` and the saved file is lost. `task.md` §1 requires identical instances behind a balancer. Theory doesn't cover this case |
| CONV-06 | The save worker loads the whole file into memory | `[FIX]` | It only copies bytes, so no library forces this. `task.md` §5 requires strict RAM control |
| CONV-07 | `/api` is missing from own download | `[FIX]` | `task.md` §5 and 2.4 §1.3.2 |
| CONV-07 | `download_any` works only on the admin route | `[CONFLICT_ASK_MENTOR]` | `task.md` §5 puts it on the main route. 2.4 §1.3.2 and §1.3.3: `404` there, separate admin route |
| CONV-07 | `409 file_not_ready` for a pending save | `[INTENTIONAL_THEORY]` | 2.4 §1.3.2 |
| CONV-08 | History rows are deleted after 90 days | `[CONFLICT_ASK_MENTOR]` | `task.md` §5: delete the file and update the row's status. 2.3 §1.3.5 and §1.6: delete the row, its object first |
| OPS-01 | `HEALTH_CHECK_ENABLED=false` always answers `200` | `[FIX]` | It hides an unready app. `task.md` §1, 1.1 §1.3.6 step 1 and 1.3 §1.3.6 require readiness to fail |

### Audit claims that need no change

These parts of the audit are not violations of either document:

- **ARCH-03, `COOKIE_SECRET` length:** neither document mentions this key, and the app signs no cookies with it.
- **SEC-01, rate limit before `401`:** neither document forbids it.
- **AUTH-04, inactive user uses a failed-login slot:** correct. That login fails with `401`, and both documents limit failed logins.
- **RBAC-03, optional `RBAC_BOOTSTRAP_ADMIN_USER_ID`:** the skip is not silent, it logs a warning. Neither document says what to do on an empty database, so this is still worth confirming with the mentor (`docs/plans/1.1_rbac.md`).
- **OPS-01, no S3 or SMTP probe:** both documents ask for `503` on the affected request, not for failed readiness.
- **`png → png` is `415` but `json → json` is `400`:** matches theory. 2.2 §1.4 calls it an unsupported direction, while in 2.1 §1.3.1 it is an invalid `targetFormat`.
- **`applyAddition` skips the `rbac@manage` check:** safe, because adding rights can't remove an administrator.
- **`@fastify/static` as a dead dependency:** wrong. Swagger UI loads it on Fastify, so don't remove it.

---

## Architecture

### ARCH-01 – Stateless monolith and horizontal scaling

**Status:** 🟡 PARTIAL

**Requirement:** Monolithic NestJS/TypeScript REST API, PostgreSQL as the sole transactional store, no unversioned in-memory caches, stateless horizontal scaling behind an L7 load balancer.

**What works:** NestJS, PostgreSQL and stateless JWTs are used.

**Gaps:** L7 multi-instance scaling breaks in three places:

1. `createFastifyOptions()` omits `trustProxy`.
2. All rate/attempt limiters store unshared counters in process RAM.
3. `save=true` stages files on local disk (`TRANSFORMATION_SAVE_PENDING_DIR`), where another instance's `TransformationSaveWorker` reads `ENOENT` (`copy_missing`) and marks the DB row `error`.

**Files:**

- `src/main.ts` (`bootstrap`)
- `src/core/app/app.module.ts` (`AppModule`)
- `src/core/http/fastify-options.ts` (`createFastifyOptions`)
- `src/modules/auth/login-attempt-limiter.ts` (`LoginAttemptLimiter`)
- `src/core/throttler/throttler.module.ts` (`ThrottlerModule`)
- `src/modules/transformations/transformation-pending-area.ts` (`TransformationPendingArea`)
- `src/modules/transformations/transformation-save.worker.ts` (`TransformationSaveWorker.process`)

### ARCH-02 – Dual StorageAdapter

**Status:** ✅ MET

**Requirement:** Dual `StorageAdapter` (`local-storage` for dev/test only; `s3-storage` required in production).

**Evidence:** Joi blocks `STORAGE_DRIVER=local` when `NODE_ENV=production`. Callers inject `STORAGE_ADAPTER` without leaking paths or bucket URLs.

**Files:**

- `src/core/storage/storage.types.ts` (`StorageAdapter`)
- `src/core/storage/local-storage.adapter.ts` (`LocalStorageAdapter`)
- `src/core/storage/s3-storage.adapter.ts` (`S3StorageAdapter`)
- `src/core/storage/storage.module.ts` (`createStorageAdapter`)
- `src/core/config/config.validation.ts` (`configValidationSchema`)

### ARCH-03 – Secret keys and startup checks

**Status:** 🟡 PARTIAL

**Requirement:** Secret keys (`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `LOGIN_CHALLENGE_HMAC_KEY`) are at least 32 bytes; on failure, startup is blocked and `readiness=false`.

**What works:** Enforces at least 32 UTF-8 bytes on the 3 spec keys, exits via `process.exit(1)` on invalid config, and runs readiness checks on cursor key rings.

**Gaps:**

- Joi also requires settings that are not in the spec:
  - 4 undocumented 32-byte keys: `REGISTRATION_CHALLENGE_HMAC_KEY`, `AUDIT_LOG_HMAC_KEY`, `EMAIL_CHANGE_HMAC_KEY`, `DELETION_CHALLENGE_HMAC_KEY`
  - 2 JSON cursor key rings
  - `PUBLIC_API_BASE_URL`
- `COOKIE_SECRET` lacks a 32-byte check.

**Files:**

- `src/core/config/config.validation.ts` (`secretKey`, `MIN_SECRET_BYTES`, `SECRET_KEYS`, `findSharedSecretKeys`)
- `src/main.ts` (`bootstrap`)
- `src/core/cursor/cursor-key-ring.ts` (`CursorKeyRing.isReady`)

---

## Security

### SEC-01 – Unified Security Chain

**Status:** 🟡 PARTIAL

**Requirement:** 5-stage Unified Security Chain in strict order:

1. JWT `access_token` cookie
2. DB status = `active`
3. Cross-origin CSRF (`Origin` + `X-CSRF-Protection: 1`)
4. RBAC snapshot check
5. Ownership / `*_any`

**What works:** Stages 1–5 are implemented.

**Gaps:**

- `ApiThrottlerGuard` and `ParamFormatGuard` run before Stage 1 (`AccessCheckGuard`), returning `400`/`429` before `401` on unauthenticated calls.
- `@ReceiptHeader` routes bypass Stages 1, 2 and 4 when the header is present.
- `CsrfGuard.isSameOrigin` compares the host without the scheme.

**Files:**

- `src/core/app/app.module.ts` (`APP_GUARD` bindings)
- `src/core/http/param-format.guard.ts` (`ParamFormatGuard.canActivate`)
- `src/modules/auth/access-check.guard.ts` (`AccessCheckGuard.canActivate`, `authenticate`)
- `src/core/http/csrf.guard.ts` (`CsrfGuard.canActivate`, `isSameOrigin`)
- `src/modules/rbac/rbac.guard.ts` (`RbacGuard.canActivate`)
- `src/modules/rbac/rbac-ownership.service.ts` (`RbacOwnershipService.assertOwnerOrAny`)

### SEC-02 – Standard status and error codes

**Status:** ❌ DEVIATES

**Requirement:** Standardized HTTP status and error codes table.

**Gaps:** Emits three non-spec error codes, explicitly noted in comments as outside `docs/task.md`:

| Code | Status | Context |
| --- | :-: | --- |
| `invalid_cursor` | `400` | Used instead of `bad_request` |
| `self_confirmation_required` | `403` | On self `DELETE /users/:userId` |
| `file_not_ready` | `409` | Used instead of `conflict` |

**Files:**

- `src/core/http/api-error.ts` (`ErrorCode`, `DEFAULT_CODES`)
- `src/core/http/all-exceptions.filter.ts` (`AllExceptionsFilter.fromHttpException`)

### SEC-03 – Default-Deny

**Status:** ❌ DEVIATES

**Requirement:** Access is opened exclusively via `@Public()`; undeclared routes are blocked at startup, with `readiness=false` or `503`.

**What works:** Undeclared or ambiguous controller routes abort `onModuleInit` and return `503 authorization_unavailable` in `RbacGuard`.

**Gaps:**

- `@ReceiptHeader` opens access without `@Public()` or a JWT session.
- Swagger `/docs` and `/docs-json` are mounted directly on Fastify, bypassing `@Public()` scanning.

**Files:**

- `src/modules/rbac/rbac-route-scanner.ts` (`RbacRouteScanner.onModuleInit`, `findBadRoutes`)
- `src/modules/rbac/rbac.decorators.ts` (`getRouteAccess`, `resolveRequestAccess`, `ReceiptHeader`)
- `src/modules/rbac/rbac.guard.ts` (`RbacGuard.canActivate`)
- `src/core/http/openapi.ts` (`setupOpenApi`)

### SEC-04 – Error masking

**Status:** ❌ DEVIATES

**Requirement:** Neutral 5xx/auth responses; disclosing email existence during login and registration is forbidden.

**What works:** Login (`401 invalid_credentials` plus a dummy Argon2 verify) and 5xx responses are masked.

**Gaps:** Account existence is disclosed in two places:

- `POST /auth/register` returns `409 Conflict` when an email exists (even pending).
- `POST /auth/register/resend` returns `400` for unknown/active emails vs `202`/`429` for pending emails.

> **Spec ambiguity:** `docs/task.md` itself lists duplicate email under `409` while forbidding registration enumeration.

**Files:**

- `src/core/http/all-exceptions.filter.ts` (`NEUTRAL_MESSAGES`)
- `src/modules/auth/auth.service.ts` (`AuthService.checkCredentials`, `register`, `replaceChallenge`)
- `src/modules/users/users.service.ts` (`UsersService.createUser`)

### SEC-05 – DTO whitelisting

**Status:** ❌ DEVIATES

**Requirement:** Unknown fields are automatically discarded (stripped) before reaching the business layer.

**What works:** The global `ValidationPipe` strips unknown fields on Auth and RBAC routes.

**Gaps:** All `UsersController` JSON routes use `@UpdateUserBody()` / `@StrictBody()` (`forbidNonWhitelisted: true`), rejecting unknown fields with `400 Bad Request` instead of stripping them.

**Files:**

- `src/main.ts` (`ValidationPipe({ whitelist: true, transform: true })`)
- `src/core/http/strict-json-body.ts` (`StrictValidationPipe`, `StrictBody`)
- `src/modules/users/update-user-body.ts` (`UpdateUserBodyPipe`)

### SEC-06 – Payload attack protection

**Status:** ✅ MET

**Requirement:** XML XXE/DTD disabled, decompression bomb limits, isolated SVG sanitization (`<script>`, `on*`, external URIs removed).

**Evidence:**

- Custom `entityDecoder` rejects any `<!DOCTYPE>`/DTD and non-predefined entities.
- `sharp` sets `limitInputPixels: 16_777_216`.
- The SVG sanitizer strips `script`, `foreignObject`, `on*`, external `href`/`src`, and CSS `@import`/external `url()`, and rasterizes inside an isolated child process (`env: {}`).

**Files:**

- `src/modules/transformations/text/xml-format.ts` (`createEntityDecoder`)
- `src/modules/transformations/image/svg-safety.ts` (`sanitizeSvg`, `cleanNodes`, `cleanAttributes`, `cleanCss`)
- `src/modules/transformations/image/image-decoder.ts` (`DECODER_OPTIONS`)
- `src/modules/transformations/transformation-runner.ts` (`TransformationRunner.run`)

---

## Authentication

### AUTH-01 – Registration validation and hashing

**Status:** ✅ MET

**Requirement:** `POST /auth/register` input validation (email trim + lowercase; password 8–128 characters, at least 1 letter of any alphabet, at least 1 digit) and Argon2id or bcrypt (cost ≥ 12) hashing.

**Evidence:** Trims/lowercases the email, validates 8–128 characters with `/\p{L}/u` and `/\d/`, and hashes with `argon2id` and a per-password embedded salt.

**Files:**

- `src/modules/auth/auth.controller.ts` (`AuthController.register`)
- `src/modules/auth/dto/register.dto.ts` (`RegisterDto`)
- `src/modules/users/dto/user-fields.ts` (`normalizeEmail`)
- `src/modules/auth/password.service.ts` (`PasswordService.hash`)

### AUTH-02 – Registration confirmation modes

**Status:** ❌ DEVIATES

**Requirement:** `POST /auth/register` confirmation modes:

- `false`: transactional `active` user + `user` role + `201` Safe Profile DTO
- `true`: `pending` user + `registration_challenges` + `202` metadata without the secret

**What works:** Transactional `user` role assignment and the `202` payload match.

**Gaps:** `201 Created` (and `200 OK` on `POST /auth/register/confirm`) returns a 3-field `{ id, email, status }` payload instead of the mandatory 7-field Safe Profile DTO.

**Files:**

- `src/modules/auth/auth.service.ts` (`AuthService.register`, `registerActive`, `registerPending`, `applyConfirmation`)
- `src/modules/rbac/rbac-default-role.service.ts` (`RbacDefaultRoleService.assignToActivatedUser`)
- `src/modules/auth/dto/registration-responses.dto.ts` (`RegisterResultDto`)

### AUTH-03 – Registration email challenge protocols

**Status:** ❌ DEVIATES

**Requirement:**

- **OTP:** 6 digits, 10m TTL, 5 attempts, HMAC-SHA256 with `LOGIN_CHALLENGE_HMAC_KEY`
- **Magic link:** 32-byte base64url delivered as `attemptId.secret`, `POST /auth/register/confirm` only
- **Resend:** 60s cooldown, `consumed_reason = replaced`

**Gaps:**

1. `buildMagicLink()` sends `#<secret>` without `attemptId.`, and `ConfirmRegistrationDto` (`/^[A-Za-z0-9_-]+$/`) rejects `attemptId.secret` tokens containing a dot with `400`.
2. `RegistrationChallengeService.hmac` uses `REGISTRATION_CHALLENGE_HMAC_KEY` instead of `LOGIN_CHALLENGE_HMAC_KEY`.

**Files:**

- `src/modules/auth/registration-challenge.service.ts` (`RegistrationChallengeService.create`, `hmac`, `registerWrongSecret`)
- `src/modules/auth/auth.service.ts` (`AuthService.buildMagicLink`, `applyConfirmation`, `replaceChallenge`)
- `src/modules/auth/dto/confirm-registration.dto.ts` (`ConfirmRegistrationDto`)

### AUTH-04 – Login and two-step confirmation

**Status:** 🟡 PARTIAL

**Requirement:** `POST /auth/login` and two-step login confirmation:

- 30 req/min/IP and 5 failed logins per (email + IP) in 15m
- Dummy hash timing protection and neutral `401 invalid_credentials`
- `LOGIN_EMAIL_CONFIRMATION_ENABLED` via `login_challenges`

**What works:** Dummy Argon2 check, neutral `401`, the 5-failure/15m limiter, and OTP/magic-link login confirmation.

**Gaps:**

1. The global 10 req / 10s throttler runs alongside `@LoginThrottle()` (30 req / 60s), blocking bursts of more than 10 in 10s.
2. `POST /auth/login/resend` updates the row in place (`rotateSecret`) without setting `consumed_reason = replaced`.
3. Inactive users with a correct password still consume a failed-login slot.

**Files:**

- `src/modules/auth/auth.controller.ts` (`AuthController.login`, `confirmLogin`, `resendLogin`)
- `src/core/throttler/throttler.module.ts` (`ThrottlerModule`)
- `src/modules/auth/login-attempt-limiter.ts` (`LoginAttemptLimiter`)
- `src/modules/auth/auth.service.ts` (`AuthService.login`, `checkCredentials`, `applyLoginConfirmation`, `applyLoginResend`)

### AUTH-05 – Challenge consumed_reason enum

**Status:** ✅ MET

**Requirement:** `registration_challenges` and `login_challenges` have the mandatory `consumed_reason` enum (`confirmed`, `replaced`, `attempts_exhausted`, `user_inactive`).

**Evidence:** Both tables and PostgreSQL enums enforce the exact 4 `consumed_reason` values.

**Files:**

- `src/modules/auth/registration-challenge.entity.ts` (`RegistrationChallenge`)
- `src/modules/auth/login-challenge.entity.ts` (`LoginChallenge`)
- `src/database/migrations/1793784396377-Migration.ts`
- `src/database/migrations/1795174203391-Migration.ts`

### AUTH-06 – Token lifecycle and cookies

**Status:** 🟡 PARTIAL

**Requirement:**

- Cookies: `HttpOnly; Secure; SameSite=Strict`, `Path=/` and `Path=/auth/refresh`
- Stateless `POST /auth/refresh` (30 req/min/IP, DB active check, `204`)
- Idempotent `POST /auth/logout` (`204`)

**What works:** Claims, TTLs (15m / 30d), distinct HS256 secrets, cookie paths, stateless refresh, and `204` logout match.

**Gaps:**

- `POST /auth/refresh` is also capped by the default global 10 req / 10s throttler before reaching 30 req / 60s.
- `AUTH_COOKIE_SAME_SITE=none` allows relaxing `SameSite=Strict`.

**Files:**

- `src/modules/auth/token.service.ts` (`TokenService`)
- `src/modules/auth/auth-cookies.ts` (`setAuthCookies`, `clearAuthCookies`)
- `src/modules/auth/auth.controller.ts` (`AuthController.refresh`, `logout`)
- `src/modules/auth/auth.service.ts` (`AuthService.refresh`, `logout`)

---

## RBAC

### RBAC-01 – Mandatory RBAC tables

**Status:** ✅ MET

**Requirement:** 7 mandatory tables (`roles`, `permissions`, `permission_actions`, `grants`, `grant_actions`, `user_roles`, `rbac_policy_state`) with PKs, UQs, CASCADE/RESTRICT FKs, `description` ≤ 500, and a single row `id=1`.

**Evidence:** All 7 tables, composite PKs, unique constraints, CHECK constraints (`char_length <= 500`, `id = 1`), `ON DELETE CASCADE/RESTRICT` FKs, and the initial `(1, 0)` seed row match the schema spec.

**Files:**

- `src/modules/rbac/role.entity.ts`
- `src/modules/rbac/permission.entity.ts`
- `src/modules/rbac/permission-action.entity.ts`
- `src/modules/rbac/grant.entity.ts`
- `src/modules/rbac/grant-action.entity.ts`
- `src/modules/rbac/user-role.entity.ts`
- `src/modules/rbac/rbac-policy-state.entity.ts`
- `src/database/migrations/1794227619720-Migration.ts`

### RBAC-02 – In-memory policy snapshot

**Status:** ✅ MET

**Requirement:** In-memory policy snapshot, per-request `rbac_policy_state.version` check, `REPEATABLE READ` graph validation and atomic swap, `503 authorization_unavailable` on failure.

**Evidence:** Compares the DB version per request, coalesces concurrent reloads in a `REPEATABLE READ` transaction, validates graph links, atomically swaps `this.snapshot`, and throws `503 authorization_unavailable` on version/load errors.

**Files:**

- `src/modules/rbac/rbac-policy-snapshot.ts` (`buildPolicySnapshot`)
- `src/modules/rbac/rbac-policy-snapshot.service.ts` (`RbacPolicySnapshotService.getCurrentSnapshot`, `loadAndSwap`, `readPolicyRows`)
- `src/modules/rbac/rbac-authorization.service.ts` (`RbacAuthorizationService.authorize`)

### RBAC-03 – Permissions catalog and bootstrap

**Status:** ❌ DEVIATES

**Requirement:** System permissions catalog (`rbac`, `users`, `transformations`) and startup bootstrap:

- `user` is granted `users@read`, `update`, `delete`
- `admin` is granted `rbac@manage` + all `users`/`transformations`
- `RBAC_BOOTSTRAP_ADMIN_USER_ID` receives `admin`
- Active users without roles receive `user`

**Gaps:**

1. `BOOTSTRAP_ROLES.user` also grants `transformations@convert`, `history`, and `download` beyond `users@read`, `update`, `delete`.
2. `RBAC_BOOTSTRAP_ADMIN_USER_ID` is optional, and missing/unknown IDs silently skip bootstrap.
3. `bootstrapIfEmpty` does not check `status = 'active'` on `RBAC_BOOTSTRAP_ADMIN_USER_ID`, allowing bootstrap with 0 active `rbac@manage` holders.

**Files:**

- `src/modules/rbac/rbac-bootstrap.service.ts` (`BOOTSTRAP_PERMISSIONS`, `BOOTSTRAP_ROLES`, `RbacBootstrapService.bootstrapIfEmpty`)

### RBAC-04 – Super-administrator invariant

**Status:** ✅ MET

**Requirement:** Any operation leaving 0 active `rbac@manage` users is rejected transactionally with `409 Conflict`.

**Evidence:** Serializes policy mutations and user blocking/deletion on `SELECT ... FOR UPDATE` of `rbac_policy_state (id=1)`, and rolls back with `409 Conflict` if no active user retains `rbac@manage`.

**Files:**

- `src/modules/rbac/rbac-policy-change.service.ts` (`RbacPolicyChangeService.apply`, `hasActiveRbacManager`, `assertOtherActiveRbacManager`)
- `src/modules/users/users.service.ts` (`updateProfileInTransaction`)
- `src/modules/users/deletion-acceptance.service.ts` (`accept`)

### RBAC-05 – Administrative API

**Status:** ✅ MET

**Requirement:** Administrative API `/admin/rbac/*` (roles, permissions, grants, user roles CRUD, validation, `all_actions`, `409` conflicts).

**Evidence:** All 14 endpoints, name regex/length, description normalization, 1–64 unique actions, `all_actions` handling, and `409` conflict checks on assigned roles/grants/explicit `grant_actions` and the `rbac@manage` invariant are implemented.

**Files:**

- `src/modules/rbac/rbac-roles.controller.ts`
- `src/modules/rbac/rbac-permissions.controller.ts`
- `src/modules/rbac/rbac-grants.controller.ts`
- `src/modules/rbac/rbac-user-roles.controller.ts`
- Corresponding `*.service.ts` and `dto/*.dto.ts`

---

## Users

### USER-01 – Safe Profile contract

**Status:** 🟡 PARTIAL

**Requirement:** Strict 7-field DTO (`id`, `email`, `displayName`, `photoUrl` as `/users/{userId}/photo` or `null`, `status`, `createdAt`, `updatedAt`) on all external user responses.

**What works:** User endpoints project strictly onto the 7 safe fields without secrets or `photo_key`.

**Gaps:**

- `buildPhotoUrl()` prefixes `PUBLIC_API_BASE_URL` (absolute URI instead of `/users/{userId}/photo`).
- Auth registration (`201`) and confirm (`200`) return only 3 fields (`id`, `email`, `status`).

**Files:**

- `src/modules/users/dto/user-profile.dto.ts` (`UserProfileResponse`, `toUserProfileResponse`, `buildPhotoUrl`)
- `src/modules/auth/dto/registration-responses.dto.ts` (`RegisterResultDto`)

### USER-02 – View a user

**Status:** ✅ MET

**Requirement:** `GET /users/{userId}` (`users@read`, `users@read_any` for a foreign user, Safe Profile DTO, `404` after RBAC).

**Evidence:** Checks `users@read`, then `actorUserId === userId` or `users@read_any`, and only then queries PostgreSQL (`404` if missing).

**Files:**

- `src/modules/users/users.controller.ts` (`UsersController.findOne`)
- `src/modules/rbac/rbac-ownership.service.ts` (`assertOwnerOrAny`)
- `src/modules/users/users.service.ts` (`findProfileById`)

### USER-03 – Update a user

**Status:** ❌ DEVIATES

**Requirement:** `PATCH /users/{userId}` (`users@update` / `users@update_any`) updates `displayName`; changing `email` starts a two-step confirmation that preserves the current session.

**Gaps:**

- `PATCH /users/:userId` rejects `email` for self-users without `users@update_any` (`403 permission_denied`).
- For `users@update_any` holders, it overwrites `users.email` directly in the DB with no two-step confirmation.
- The two-step email change is moved to non-spec `POST /users/:userId/email-change*` routes.

**Files:**

- `src/modules/users/users.controller.ts` (`UsersController.update`, `startEmailChange`, `resendEmailChange`, `confirmEmailChange`)
- `src/modules/users/users.service.ts` (`updateProfileInTransaction`)
- `src/modules/users/email-change.service.ts` (`EmailChangeService`)

### USER-04 – Profile photo

**Status:** ✅ MET

**Requirement:** `PUT`, `DELETE`, `GET /users/{userId}/photo` (MIME check, EXIF stripped, max 1024x1024 WebP, async `storage_cleanup_jobs` disposal, `GET` streams `image/webp`).

**Evidence:** Verifies MIME + magic bytes + decoder format, strips metadata via `sharp`, resizes within 1024x1024 WebP, queues obsolete keys in `storage_cleanup_jobs` transactionally, and streams `image/webp`.

**Files:**

- `src/modules/users/users.controller.ts` (`replacePhoto`, `clearPhoto`, `findPhoto`)
- `src/modules/users/photo-pipeline.service.ts` (`PhotoPipelineService.normalize`)
- `src/modules/users/user-photo.service.ts` (`UserPhotoService.replace`)
- `src/core/storage/storage-cleanup.worker.ts` (`StorageCleanupWorker`)

### USER-05 – Account deletion request and idempotency

**Status:** ❌ DEVIATES

**Requirement:** `DELETE /users/{userId}` ingestion and idempotency:

- Optional `Idempotency-Key` (32-hex) or server-generated `jobId`
- `users@delete` / `users@delete_any`
- A single transaction sets `deleting` and creates the job
- `202 { jobId, status: "deleting" }`
- Idempotent repeats

**Gaps:**

1. `DELETE /users/:userId` blocks self-deletion (`403 self_confirmation_required`), requiring non-spec email challenge routes.
2. `Idempotency-Key` is mandatory (`400` if omitted) instead of optional with a server-generated `jobId`.
3. The `202` body returns `{ jobId, status: "queued"|"running"|..., statusUrl }` instead of `{ jobId, status: "deleting" }`.

**Files:**

- `src/modules/users/users.controller.ts` (`UsersController.deleteUser`, `startDeletionChallenge`, `confirmDeletion`)
- `src/modules/users/idempotency-key.ts` (`RequireIdempotencyKey`)
- `src/modules/users/deletion-acceptance.service.ts` (`acceptByAdmin`, `accept`)
- `src/modules/users/dto/deletion-challenge.dto.ts` (`toDeletionAccepted`)

### USER-06 – Deletion worker and finalization

**Status:** ✅ MET

**Requirement:** Background deletion worker and finalization (Avatar Eraser; Personal Data Eraser: `deleted.<32_hex_random>@example.invalid` + `displayName = null`; Data Purge Eraser; transactional `status = deleted`).

**Evidence:** Sequentially runs registered erasers (`profile_photo`, `transformations`), verifies avatar removal, purges all challenges and roles, sets `deleted.<32_hex>@example.invalid`, nulls `displayName`/`photoKey`/`passwordHash`, and sets `status = deleted` transactionally.

**Files:**

- `src/modules/users/deletion.worker.ts` (`DeletionWorker.processJob`)
- `src/modules/users/profile-photo.eraser.ts` (`ProfilePhotoEraser`)
- `src/modules/transformations/transformations.eraser.ts` (`TransformationsEraser`)
- `src/modules/users/deletion-finalization.service.ts` (`DeletionFinalizationService.anonymize`)

### USER-07 – Admin user list

**Status:** ❌ DEVIATES

**Requirement:** `GET /admin/users`:

- Keyset pagination over `(created_at, id)` with an HMAC-signed cursor
- Accepts or generates `snapshotAt`
- Allowlist filters: `status`, `created_after`, `created_before`, substring `search` over `email` and `displayName`

**What works:** Keyset `(created_at, id)` pagination and the HMAC cursor.

**Gaps:**

- Client `snapshotAt` is rejected (`400`).
- `created_after` and `created_before` are missing (`400`).
- `search` is missing (`400`) and replaced by single-field `searchBy` + `q`.
- `likePrefix()` runs a prefix match (`q%`) rather than a substring search over `email` and `displayName`.

**Files:**

- `src/modules/users/admin-users.controller.ts` (`AdminUsersController.list`)
- `src/modules/users/user-list-params.ts` (`USER_LIST_PARAM_NAMES`, `parseUserListParams`)
- `src/modules/users/user-list-cursor.ts` (`UserListCursorCodec`)
- `src/modules/users/user-list-sql.ts` (`buildUserListSql`, `likePrefix`)

---

## Conversion

### CONV-01 – Converter core constraints

**Status:** ❌ DEVIATES

**Requirement:** Strictly streaming pipeline without loading the entire file into RAM; 30s hard timeout → `504`; input size limit → `413`.

**What works:** The 30s child-process `SIGKILL` timeout (`504`) and byte limits (`413`).

**Gaps:** Conversion is not streaming:

- Every text and image transformer loads the full input and full output into RAM (`readUtf8Text`, `rows.push` + `csv-stringify/sync`, `encodeUtf8`, `await buffer(input)`, `sharp.toBuffer()`).
- `TransformationSaveWorker.store()` does the same.

**Files:**

- `src/modules/transformations/transformation-upload.ts` (`readTransformationUpload`)
- `src/modules/transformations/transformation-runner.ts` (`TransformationRunner.run`)
- `src/modules/transformations/text/utf8-text.ts` (`readUtf8Text`)
- `src/modules/transformations/text/csv-format.ts` (`readCsv`, `writeCsv`)
- `src/modules/transformations/text/text-transformers.ts` (`textTransformer`)
- `src/modules/transformations/image/image-output.ts` (`convertImage`)

### CONV-02 – Text conversion engine

**Status:** ❌ DEVIATES

**Requirement:** `POST /api/convert` (`transformations@convert`, 12 paths across CSV/JSON/XML/YAML, safe YAML core schema, anti-XXE/no-DTD XML).

**What works:** All 12 directions, YAML tag/code blocking, and XML DTD/XXE blocking.

**Gaps:** The controller is mounted at `POST /convert` without `/api` (`POST /api/convert` returns `404`).

**Files:**

- `src/modules/transformations/text/text-transformations.controller.ts` (`@Controller('convert')`, `TextTransformationsController.convert`)
- `src/modules/transformations/text/text-transformers.ts` (`TEXT_TRANSFORMERS`)
- `src/modules/transformations/text/yaml-format.ts` (`readYaml`)
- `src/modules/transformations/text/xml-format.ts` (`readXml`)

### CONV-03 – Image conversion engine

**Status:** ❌ DEVIATES

**Requirement:** `POST /api/images/convert` (`transformations@convert`, PNG/JPEG/SVG-input-only, max 4096x4096px → `400`, bomb protection, EXIF stripped, JPEG `quality`, white alpha flatten).

**What works:** Formats, 4096x4096 input/output checks (`400`), `limitInputPixels`, EXIF removal, JPEG `quality`, and `#ffffff` flattening.

**Gaps:** The controller is mounted at `POST /images/convert` without `/api` (`POST /api/images/convert` returns `404`).

**Files:**

- `src/modules/transformations/image/image-transformations.controller.ts` (`@Controller('images/convert')`, `ImageTransformationsController.convert`)
- `src/modules/transformations/image/raster-transformers.ts`
- `src/modules/transformations/image/svg-transformers.ts`
- `src/modules/transformations/image/image-options.ts`
- `src/modules/transformations/image/image-output.ts` (`toJpeg`)

### CONV-04 – Format registry

**Status:** ❌ DEVIATES

**Requirement:** `GET /api/convert/formats` and `GET /api/images/convert/formats`.

**What works:** The dynamic format matrix.

**Gaps:** Routes are mounted at `GET /convert/formats` and `GET /images/convert/formats` without `/api` (`404` on `/api/...`).

**Files:**

- `src/modules/transformations/text/text-transformations.controller.ts` (`formats`)
- `src/modules/transformations/image/image-transformations.controller.ts` (`formats`)
- `src/modules/transformations/transformer.registry.ts` (`TransformerRegistry.formats`)

### CONV-05 – Operation history

**Status:** ❌ DEVIATES

**Requirement:** `GET /api/transformations/history` (`transformations@history`, or `transformations@history_any` for global history; keyset `(created_at, id)`, HMAC cursor, `snapshotAt` parameter).

**What works:** Keyset `(created_at, id)` pagination and HMAC-SHA256 cursor signing (`TransformationHistoryCursorCodec`).

**Gaps:**

1. The route is mounted at `GET /transformations/history` without `/api` (`404` on `/api/...`).
2. Client `snapshotAt` parameters are rejected with `400`.
3. There is no global `transformations@history_any` view; per-user history is exposed on `GET /admin/users/:userId/transformations/history` instead.

**Files:**

- `src/modules/transformations/history/transformation-history.controller.ts` (`TransformationHistoryController.ownHistory`)
- `src/modules/transformations/history/admin-transformation-history.controller.ts` (`AdminTransformationHistoryController.userHistory`)
- `src/modules/transformations/history/transformation-history-params.ts` (`HISTORY_PARAM_NAMES`, `parseTransformationHistoryParams`)
- `src/modules/transformations/history/transformation-history-sql.ts` (`buildTransformationHistorySql`)

### CONV-06 – Asynchronous result saving

**Status:** 🟡 PARTIAL

**Requirement:** Asynchronous persistence of transformed files (`save=true`) via `StorageAdapter` under a unique random key.

**What works:** Generates unique `transformations/<32_hex>` keys and persists files asynchronously via `TransformationSaveWorker` into `STORAGE_ADAPTER`.

**Gaps:**

- `putSaveCopy` stages files on instance-local disk (`TRANSFORMATION_SAVE_PENDING_DIR`), breaking multi-instance L7 deployments (`copy_missing`).
- `store` buffers the full artifact in RAM (`await buffer(copy.stream)`).

**Files:**

- `src/modules/transformations/transformation.service.ts` (`TransformationService.putSaveCopy`)
- `src/modules/transformations/transformation-save.worker.ts` (`TransformationSaveWorker.process`, `store`)
- `src/modules/transformations/saved-result-key.ts` (`generateSavedResultKey`)

### CONV-07 – Saved-file download

**Status:** ❌ DEVIATES

**Requirement:** Secure saved-file download via `GET /api/transformations/history/{itemId}/download` (`transformations@download` / `download_any`, binary stream, `Content-Type`, `Content-Disposition`).

**What works:** Streams stored files with `Content-Type` and `Content-Disposition: attachment; filename="converted.<ext>"`.

**Gaps:**

- Self-download is mounted at `GET /transformations/history/:itemId/download` without `/api`.
- Foreign downloads via `transformations@download_any` fail with `404` on the primary route, requiring the non-spec `GET /admin/users/:userId/transformations/history/:itemId/download`.
- Pending saves return the non-spec `409 file_not_ready`.

**Files:**

- `src/modules/transformations/history/transformation-download.controller.ts` (`TransformationDownloadController.downloadOwn`)
- `src/modules/transformations/history/admin-transformation-download.controller.ts` (`AdminTransformationDownloadController.downloadOfUser`)
- `src/modules/transformations/history/transformation-download.service.ts` (`TransformationDownloadService.open`)

### CONV-08 – Saved-file retention

**Status:** ❌ DEVIATES

**Requirement:** 24-hour background retention worker deleting saved transformation artifacts older than 90 days from storage and updating history statuses.

**What works:** `TransformationSavedFileRetentionWorker` runs every 24h (`stored_file_until <= now()`, default 90d), deletes objects via `TransformationRemover`, and sets `storage_status = 'error'` (`storage_error_code = 'expired'`).

**Gaps:** `TransformationHistoryRetentionWorker` also defaults to 90d (`created_at < now() - 90 days`, running 30s earlier at startup). It hard-deletes entire `transformations` rows before `stored_file_until` (`completed_at` + 90d) expires, contradicting history status retention.

**Files:**

- `src/modules/transformations/transformation-saved-file-retention.worker.ts` (`TransformationSavedFileRetentionWorker.runOnce`, `clearStorageFields`)
- `src/modules/transformations/history/transformation-history-retention.worker.ts` (`TransformationHistoryRetentionWorker.runOnce`, `selectExpiredBatch`)

### CONV-09 – Storage cleanup and orphan reconciliation

**Status:** ✅ MET

**Requirement:** Background storage cleanup queue (`storage_cleanup_jobs`) and orphaned upload reconciliation workers.

**Evidence:**

- `StorageCleanupWorker` claims due `storage_cleanup_jobs` rows via `FOR UPDATE SKIP LOCKED`, with up to 5 attempts and 60s retry backoff.
- `PhotoOrphanSweepService` queues unreferenced `avatars/` objects older than 1h.
- `TransformationsEraser` removes user artifacts during account deletion.

**Files:**

- `src/core/storage/storage-cleanup.worker.ts` (`StorageCleanupWorker.runOnce`, `claimDueJobs`)
- `src/modules/users/photo-orphan-sweep.service.ts` (`PhotoOrphanSweepService.sweep`)
- `src/modules/transformations/transformations.eraser.ts` (`TransformationsEraser.eraseUserData`)

---

## Operations

### OPS-01 – Readiness and health checks

**Status:** 🟡 PARTIAL

**Requirement:** System readiness and health checks (`GET /health`, `readiness = false` on RBAC/configuration failure).

**What works:** `GET /health` verifies RBAC snapshot readiness, data erasers, cursor key rings, and the default `user` role (returning `503` on failure). Invalid startup secrets or route declarations abort initialization.

**Gaps:**

- `HEALTH_CHECK_ENABLED=false` forces `200 OK` regardless of RBAC/DB failures.
- `HealthService` does not probe S3 or SMTP availability.

**Files:**

- `src/core/health/health.controller.ts` (`HealthController.check`)
- `src/core/health/health.service.ts` (`HealthService.checkHealth`)
- `src/modules/rbac/rbac-policy.health.ts` (`RbacPolicyHealthIndicator.isHealthy`)

### OPS-02 – Correlation IDs and safe logging

**Status:** ✅ MET

**Requirement:** Per-request correlation IDs and PII/secret-safe audit and error logging.

**Evidence:** Fastify assigns UUID v4 request IDs, propagated via `nestjs-cls` and appended by `RequestIdLogger` across auth, RBAC, user, and transformation audit logs. Raw unknown emails, secrets, tokens, storage keys, and driver error messages are masked. `requestId` is not echoed in an HTTP response header.

**Files:**

- `src/core/logging/request-context.ts` (`generateRequestId`, `RequestContextModule`)
- `src/core/logging/request-id.logger.ts` (`RequestIdLogger.printMessages`)
- `src/modules/auth/audit-id.service.ts` (`AuditIdService.forEmail`)

---

## Behavioral and Edge-Case Gaps

> This section and the three after it are the auditor's own findings. Where they disagree with the [Triage](#triage), follow the triage.

1. **Missing `/api` route prefix across all Section 5 endpoints (`404 Not Found`).** `TextTransformationsController`, `ImageTransformationsController`, `TransformationHistoryController`, and `TransformationDownloadController` mount under `/convert`, `/images/convert`, and `/transformations/history*`, returning `404` for all `/api/...` specification paths.
2. **Registration magic-link format rejects `attemptId.secret` (`400 Bad Request`).** `AuthService.buildMagicLink` omits `attemptId.` from the URL fragment, and `ConfirmRegistrationDto` validates `token` with `/^[A-Za-z0-9_-]+$/`, rejecting spec-compliant tokens containing a dot.
3. **Incomplete Safe Profile DTO on registration responses and non-relative `photoUrl`.** `AuthService.register` and `applyConfirmation` return a 3-field `RegisterResultDto` missing `displayName`, `photoUrl`, `createdAt`, and `updatedAt`, while `buildPhotoUrl` prepends `PUBLIC_API_BASE_URL` instead of returning `/users/{userId}/photo`.
4. **Broken `DELETE /users/{userId}` ingestion contract (`403` / `400` / payload mismatch).** `UsersController.deleteUser` blocks self-deletion with `403 self_confirmation_required`, `RequireIdempotencyKey` rejects missing `Idempotency-Key` headers with `400` instead of generating a `jobId`, and `toDeletionAccepted` returns `{ jobId, status: "queued"|"running"|..., statusUrl }` instead of `{ jobId, status: "deleting" }`.
5. **`PATCH /users/{userId}` blocks self email changes (`403`) and skips admin email confirmation.** `UsersController.update` rejects `email` in self-updates with `403 permission_denied`, whereas `UsersService.updateProfileInTransaction` mutates `users.email` directly without two-step confirmation when the caller holds `users@update_any`.
6. **Multi-replica `save=true` data loss and L7 proxy IP collapse.** `TransformationService.putSaveCopy` stages pending files on local disk, so any other replica running `TransformationSaveWorker.store` encounters `copy_missing` and marks `storage_status = 'error'`. Meanwhile `createFastifyOptions` omits `trustProxy: true`, collapsing `@Ip()` rate limits onto the load balancer IP.
7. **History retention race hard-deletes rows before saved-file expiration updates status.** `TransformationSaveWorker.finish` sets `stored_file_until = now() + 90 days` after `completed_at`, so `TransformationHistoryRetentionWorker.selectExpiredBatch` (checking `created_at < now() - 90 days`) deletes the DB row before `TransformationSavedFileRetentionWorker` can mark `storage_status = 'error'`.
8. **Global 10 req/10s throttler caps 30 req/min auth endpoints and runs with `ParamFormatGuard` before `401`.** `ThrottlerModule` enforces the default 10 req/10s per-IP throttler on top of `@LoginThrottle()` (30 req/60s) on `POST /auth/login` and `POST /auth/refresh`. `ApiThrottlerGuard` and `ParamFormatGuard.canActivate` execute prior to `AccessCheckGuard`, leaking `429`/`400` before `401` on unauthenticated requests.
9. **RBAC bootstrap permits zero active `rbac@manage` holders.** `RbacBootstrapService.bootstrapIfEmpty` checks `usersRepository.existsBy({ id: adminUserId })` without verifying `status = 'active'` (and silently skips initialization when `RBAC_BOOTSTRAP_ADMIN_USER_ID` is unset or unknown), allowing an initial policy with no active administrator.
10. **In-place login resend omits `consumed_reason = 'replaced'`, and image/text same-format errors diverge (`415` vs `400`).** `LoginChallengeService.rotateSecret` overwrites `secret_hash` in place without recording `consumed_reason = 'replaced'`. `targetFormatOf` returns `415` for `png -> png` in `image-transformation.operation.ts` versus `400` for `json -> json` in `text-transformation.operation.ts`.

---

## Stubs, Hardcoded Logic and Spec Drift

- **Dead dependencies (no TODO comments or `.skip` tests):** No `TODO`/`FIXME` comments or skipped test blocks exist, but `package.json` includes unused dependencies `@fastify/static`, `@nestjs/platform-express`, and `@types/express`.
- **Monitoring sink stubbed to console logger:** `TransformationHistoryAuditLogger.record`, `UsersReadAuditLogger.record`, and `UsersListAuditLogger.record` explicitly use `Logger.error` as a "stand-in for 'sent to monitoring'".
- **Fake streaming via full-buffer RAM loading:** `readUtf8Text`, `readCsv`/`writeCsv`, `convertImage`, and `TransformationSaveWorker.store` buffer entire input and output files in memory despite stream-typed signatures.
- **Hardcoded operational constants:**
  - `MAX_UPLOAD_FILE_BYTES` (5 MiB, `src/core/http/multipart.ts`)
  - Avatar pixel/byte bounds (64..4096 px, 1024 px, 2 MiB, `src/modules/users/photo-pipeline.types.ts`)
  - `QUERY_TIMEOUT = '2s'` (`src/modules/transformations/history/transformation-history.service.ts`)
  - `HISTORY_CURSOR_TTL_MS` = 15 min (`src/modules/transformations/history/transformation-history-cursor.ts`)
  - `converted.<ext>` filenames (`src/modules/transformations/transformed-file-response.ts`)
- **Skipped security and invariant checks:**
  - `HealthController.check` bypasses readiness checks when `HEALTH_CHECK_ENABLED=false`.
  - `@ReceiptHeader` bypasses JWT and RBAC guards when `Deletion-Receipt` or `Idempotency-Key` is sent.
  - `CsrfGuard.isSameOrigin` skips URL scheme comparison.
  - `RbacPolicyChangeService.applyAddition` skips `rbac@manage` invariant validation.
- **Undocumented endpoints, env vars and contract drift ("theory 1.x/2.x" vs `docs/task.md`):**
  - Adds 9 undocumented routes: `POST /users/:userId/email-change*`, `POST /users/:userId/deletion-challenge*`, `POST /users/:userId/deletion-confirm`, `GET /users/:userId/deletion-status`, `GET /admin/users/:userId/transformations/history*`, and `/docs*`.
  - Requires 10+ undocumented startup env vars in `configValidationSchema`.
  - Rejects unknown JSON fields via `@StrictBody` instead of stripping them.
  - Emits non-spec error codes (`invalid_cursor`, `self_confirmation_required`, `file_not_ready`).
  - Grants `transformations@*` to `user` during RBAC bootstrap.
  - Rejects `snapshotAt` (`400`) on both `GET /admin/users` and `GET /transformations/history`.

---

## Test Verification Coverage

| Area | E2E specs | Unit specs |
| --- | :-: | :-: |
| Auth | 12 | 18 |
| RBAC | 3 | 17 |
| Users | 10 | 32 |
| Text and image conversion | 2 | 28 |
| History and storage | 2 | 27 |

### Auth

- **Covered:** Strong PostgreSQL-backed e2e coverage across registration, OTP/magic-link confirmation, resend cooldowns, login throttling, token refresh, logout, `AccessCheckGuard`, `CsrfGuard`, and startup secret checks (`test/registration*.e2e-spec.ts`, `test/login*.e2e-spec.ts`, `test/refresh.e2e-spec.ts`, `test/csrf.e2e-spec.ts`), with `MAIL_TRANSPORTER` mocked via DI.
- **Gaps:** E2e assertions lock in the deviated 3-field `RegisterResultDto` and the secret-only registration magic-link format. There are no burst tests catching the 10 req/10s global throttler cap on the 30 req/min login/refresh routes.

### RBAC

- **Covered:** Real e2e tests (`test/rbac.e2e-spec.ts`, `test/authorization.e2e-spec.ts`, `test/rbac-activation-confirmation.e2e-spec.ts`) verify `/admin/rbac/*` CRUD, live snapshot version reloads, default-deny route scanning, ownership/`*_any` checks, and the `rbac@manage` 0-admin `409` invariant.
- **Gaps:** Tests codify the non-spec `transformations@*` grants on the bootstrapped `user` role and lack coverage for bootstrapping when `RBAC_BOOTSTRAP_ADMIN_USER_ID` is non-active.

### Users

- **Covered:** Thorough e2e tests (`test/users-*.e2e-spec.ts`) exercise profile reads, `PATCH`, `sharp` WebP avatar normalization, email-change challenges, self/admin deletion flows, `DeletionWorker` execution, and `GET /admin/users` keyset pagination against real PostgreSQL and local disk.
- **Gaps:** `StorageCleanupWorker` and `PhotoOrphanSweepService` rely on unit mocks (`storage-cleanup.worker.spec.ts`, `photo-orphan-sweep.service.spec.ts`). E2e tests enforce the deviated `DELETE /users/:userId`, `PATCH`, and `GET /admin/users` contracts.

### Text and Image Conversion

- **Covered:** `test/text-transformations.e2e-spec.ts` and `test/image-transformations.e2e-spec.ts` run real child-process conversions across all 12 text directions and PNG/JPEG/SVG paths, covering XXE/DTD rejection, SVG sanitization, EXIF stripping, resolution/byte limits, and `504` process timeouts (using `test/fixtures/fake-transformers.ts` for crash/timeout cases).
- **Gaps:** Tests target non-`/api` paths (`/convert`, `/images/convert`) and omit memory-bound streaming verification under large payloads.

### History and Storage

- **Covered:** `test/transformation-history.e2e-spec.ts` and `test/transformation-save-errors.e2e-spec.ts` test history pagination, cursor tampering, and save-copy failure paths. `s3-storage.adapter.spec.ts` mocks `S3Client` via `aws-sdk-client-mock`, and `transformation-download.service.spec.ts` and the retention worker specs mock `Repository.query` and `StorageAdapter`.
- **Gaps:** No live S3/MinIO e2e test, no multi-instance e2e test exposing local `TRANSFORMATION_SAVE_PENDING_DIR` failures, and no combined e2e test for the 90-day `TransformationHistoryRetentionWorker` vs. `TransformationSavedFileRetentionWorker` race.

---

## Top Priority Compliance Fixes

> **Don't implement this list as written.** It follows `docs/task.md` only, so several steps would remove behavior that theory requires. Do the `[FIX]` rows of the [Triage](#triage) first, and wait for the mentor on the `[CONFLICT_ASK_MENTOR]` rows.

1. **Restore `/api` route prefixes and global/foreign RBAC behavior on Section 5 endpoints** (CONV-02..05, CONV-07 – DEVIATES). Mount the four transformation controllers under `/api/...`, support `transformations@history_any` (global history) and `transformations@download_any` directly on `/api/transformations/history*`, and accept optional `snapshotAt` query input.
2. **Fix `DELETE /users/{userId}` self-deletion, optional `Idempotency-Key`, and `202` response schema** (USER-05, SEC-01..03 – DEVIATES). Allow self-deletion directly with `users@delete` (removing `403 self_confirmation_required` and `@ReceiptHeader` guard bypasses), server-generate a 32-hex `jobId` when `Idempotency-Key` is absent, and return `{ jobId, status: "deleting" }`.
3. **Remove local-disk save staging and process-local state for L7 horizontal scaling** (ARCH-01, CONV-06 – PARTIAL). Enable `trustProxy: true` in `createFastifyOptions`, back rate and attempt limiters with PostgreSQL, and replace instance-local `TRANSFORMATION_SAVE_PENDING_DIR` staging with shared `StorageAdapter` writes so multi-replica `save=true` jobs succeed.
4. **Replace full-file RAM buffering with end-to-end stream pipelines** (CONV-01 – DEVIATES, CONV-06 – PARTIAL). Refactor text parsers/serializers (`utf8-text.ts`, `csv-format.ts`, `json-format.ts`, `xml-format.ts`, `yaml-format.ts`), image transformers (`image-output.ts`), and `TransformationSaveWorker.store` / `StorageAdapter.write` to stream chunks without loading complete files into memory.
5. **Align `PATCH /users/{userId}` email changes and Safe Profile DTO responses** (USER-01 – PARTIAL, USER-03, AUTH-02 – DEVIATES). Trigger two-step email confirmation directly from `PATCH` while preserving the active session, return all 7 Safe Profile DTO fields from `POST /auth/register` (`201`) and `POST /auth/register/confirm` (`200`), and emit relative `/users/{userId}/photo` in `buildPhotoUrl`.
6. **Fix registration magic-link `attemptId.secret` token, HMAC key config, and login resend consumption** (AUTH-03 – DEVIATES, AUTH-04, ARCH-03 – PARTIAL). Emit `attemptId.secret` in `AuthService.buildMagicLink` and accept `.` in `ConfirmRegistrationDto.token`, use `LOGIN_CHALLENGE_HMAC_KEY` for challenge hashing (making undocumented HMAC env vars optional and enforcing at least 32 bytes on `COOKIE_SECRET` if kept), and mark replaced `login_challenges` rows with `consumed_reason = 'replaced'`.
7. **Restore spec query filters and `snapshotAt` on `GET /admin/users`** (USER-07 – DEVIATES). Update `parseUserListParams` and `buildUserListSql` to accept `snapshotAt`, `created_after`, `created_before`, and substring `search` across `email` and `displayName`.
8. **Stop history retention from hard-deleting records ahead of 90-day artifact expiration** (CONV-08 – DEVIATES). Disable or decouple 90-day row deletion in `TransformationHistoryRetentionWorker` so `TransformationSavedFileRetentionWorker` deletes expired objects after 90 days while retaining updated status records in `transformations`.
9. **Standardize error codes, DTO whitelisting, and guard/throttler ordering** (SEC-02, SEC-05 – DEVIATES, SEC-01, AUTH-04, AUTH-06 – PARTIAL). Map `invalid_cursor` to `bad_request` and `file_not_ready` to `conflict`, replace `@StrictBody`/`@UpdateUserBody` unknown-field `400` rejections with DTO stripping (`whitelist: true`), run `AccessCheckGuard` (`401`) before `ParamFormatGuard` (`400`) and throttlers, and skip the 10 req/10s default throttler on `@LoginThrottle()` routes.
10. **Harden RBAC bootstrap grants, active-admin verification, and readiness probes** (RBAC-03 – DEVIATES, OPS-01 – PARTIAL). Restrict `BOOTSTRAP_ROLES.user` to `users@read`, `users@update`, and `users@delete`, require `RBAC_BOOTSTRAP_ADMIN_USER_ID` to reference an active user, and prevent `HEALTH_CHECK_ENABLED=false` in `HealthController.check` from masking unready state.
