# Compliance Audit

Audit of the codebase against the technical specification in [`docs/task.md`](docs/task.md).

**Updated on 2026-12-28**, after sessions 1–7 of [`audit-fixes-plan.md`](audit-fixes-plan.md). Every changed item was checked again in the code. "A1"–"A11" are the tasks of that plan.

## Summary

| Area | ✅ MET | 🔵 BY DECISION | 🟡 PARTIAL | ❌ DEVIATES | ⬜ MISSING | Total |
| --- | :-: | :-: | :-: | :-: | :-: | :-: |
| [Architecture](#architecture) | 2 | 1 | 0 | 0 | 0 | 3 |
| [Security](#security) | 1 | 5 | 0 | 0 | 0 | 6 |
| [Authentication](#authentication) | 3 | 3 | 0 | 0 | 0 | 6 |
| [RBAC](#rbac) | 4 | 1 | 0 | 0 | 0 | 5 |
| [Users](#users) | 3 | 4 | 0 | 0 | 0 | 7 |
| [Conversion](#conversion) | 5 | 4 | 0 | 0 | 0 | 9 |
| [Operations](#operations) | 2 | 0 | 0 | 0 | 0 | 2 |
| **Total** | **20** | **18** | **0** | **0** | **0** | **38** |
| Before the fixes | 13 | – | 8 | 17 | 0 | 38 |

- **MET:** no gap is left.
- **BY DECISION:** at least one gap is left on purpose, usually because `docs/theory/` requires it. Nothing here waits for code, but the mentor may decide otherwise: see [`mentor-decisions.md`](docs/plans/mentor-decisions.md).
- **PARTIAL, DEVIATES, MISSING:** an open gap. There are none now.

Many deviations from `docs/task.md` are required by `docs/theory/`. See the [Triage](#triage) and the [Decisions](#decisions) before changing code.

## Overview

| ID | Requirement | Audit | Now | What is left, or which task fixed it |
| --- | --- | --- | --- | --- |
| ARCH-01 | Stateless monolith, PostgreSQL, horizontal scaling | 🟡 PARTIAL | ✅ MET | Fixed: A4, A5, A6, A8 |
| ARCH-02 | Dual `StorageAdapter` | ✅ MET | ✅ MET | – |
| ARCH-03 | Secret keys and startup checks | 🟡 PARTIAL | 🔵 BY DECISION | Extra keys and settings that theory requires |
| SEC-01 | Unified Security Chain | 🟡 PARTIAL | 🔵 BY DECISION | Receipt routes; early `400` on `/users/*` |
| SEC-02 | Standard status and error codes | ❌ DEVIATES | 🔵 BY DECISION | Three extra error codes that theory names |
| SEC-03 | Default-Deny | ❌ DEVIATES | 🔵 BY DECISION | Receipt routes |
| SEC-04 | Error masking | ❌ DEVIATES | 🔵 BY DECISION | `409` for a taken email |
| SEC-05 | DTO whitelisting | ❌ DEVIATES | 🔵 BY DECISION | `400` for unknown fields on `PATCH` and email change |
| SEC-06 | Payload attack protection | ✅ MET | ✅ MET | – |
| AUTH-01 | Registration validation and hashing | ✅ MET | ✅ MET | – |
| AUTH-02 | Registration confirmation modes | ❌ DEVIATES | ✅ MET | Fixed: A9 |
| AUTH-03 | Registration email challenge protocols | ❌ DEVIATES | 🔵 BY DECISION | A separate HMAC key for registration |
| AUTH-04 | Login and two-step confirmation | 🟡 PARTIAL | 🔵 BY DECISION | Login resend without `replaced` |
| AUTH-05 | Challenge `consumed_reason` enum | ✅ MET | ✅ MET | – |
| AUTH-06 | Token lifecycle and cookies | 🟡 PARTIAL | 🔵 BY DECISION | `SameSite=None` can be turned on |
| RBAC-01 | Mandatory RBAC tables | ✅ MET | ✅ MET | – |
| RBAC-02 | In-memory policy snapshot | ✅ MET | ✅ MET | – |
| RBAC-03 | Permissions catalog and bootstrap | ❌ DEVIATES | 🔵 BY DECISION | The `user` role also gets `transformations` actions |
| RBAC-04 | Super-administrator invariant | ✅ MET | ✅ MET | – |
| RBAC-05 | Administrative API | ✅ MET | ✅ MET | – |
| USER-01 | Safe Profile contract | 🟡 PARTIAL | 🔵 BY DECISION | Absolute `photoUrl` |
| USER-02 | View a user | ✅ MET | ✅ MET | – |
| USER-03 | Update a user | ❌ DEVIATES | 🔵 BY DECISION | Email change through separate routes; direct change by an admin |
| USER-04 | Profile photo | ✅ MET | ✅ MET | – |
| USER-05 | Account deletion request and idempotency | ❌ DEVIATES | 🔵 BY DECISION | Self-deletion only by email; `202` body |
| USER-06 | Deletion worker and finalization | ✅ MET | ✅ MET | – |
| USER-07 | Admin user list | ❌ DEVIATES | 🔵 BY DECISION | A `snapshotAt` sent by the client is `400` |
| CONV-01 | Converter core constraints | ❌ DEVIATES | 🔵 BY DECISION | JSON, XML, YAML and images in memory |
| CONV-02 | Text conversion engine | ❌ DEVIATES | ✅ MET | Fixed: A1 |
| CONV-03 | Image conversion engine | ❌ DEVIATES | ✅ MET | Fixed: A1 |
| CONV-04 | Format registry | ❌ DEVIATES | ✅ MET | Fixed: A1 |
| CONV-05 | Operation history | ❌ DEVIATES | 🔵 BY DECISION | `snapshotAt` only inside the cursor; no global history |
| CONV-06 | Asynchronous result saving | 🟡 PARTIAL | ✅ MET | Fixed: A8 |
| CONV-07 | Saved-file download | ❌ DEVIATES | 🔵 BY DECISION | `download_any` only on the admin route; `409 file_not_ready` |
| CONV-08 | Saved-file retention | ❌ DEVIATES | 🔵 BY DECISION | History rows deleted after 90 days |
| CONV-09 | Storage cleanup and orphan reconciliation | ✅ MET | ✅ MET | – |
| OPS-01 | Readiness and health checks | 🟡 PARTIAL | ✅ MET | Fixed: A3 |
| OPS-02 | Correlation IDs and safe logging | ✅ MET | ✅ MET | – |

---

## Triage

Every `PARTIAL` and `DEVIATES` item, checked against `docs/task.md` and the Practical Assignment (PA) sections in `docs/theory/`. The disputed claims were also checked in the code. "Finding", "Verdict" and "Basis" describe the code before the fixes; "Result" is the code now: 25 findings fixed, 26 kept.

| Tag | Used when |
| --- | --- |
| `[FIX]` | A real bug, or fails both documents, or fails `task.md` and theory gives no support for it |
| `[INTENTIONAL_THEORY]` | Theory explicitly requires it, and `task.md` is silent or can be met at the same time |
| `[CONFLICT_ASK_MENTOR]` | The two documents require different things, so one implementation can't satisfy both. What we chose is in the [Decisions](#decisions) |

An item with several findings has one row per finding. "§" numbers are sections of the PA unless marked "Theory part".

| ID | Finding | Verdict | Basis | Result |
| --- | --- | --- | --- | --- |
| ARCH-01 | `trustProxy` is not set | `[FIX]` | Behind an L7 balancer all clients share one IP, which breaks the per-IP limits in `task.md` §2 and theory 1.2 §1.6. Trust only the known proxy: a blanket `true` lets clients fake their IP | ✅ Fixed: A4 |
| ARCH-01 | Limiters count in process memory | `[FIX]` | With N instances every limit becomes N times larger than `task.md` §2 and 1.2 §1.6 allow. Where to store counters is an open question in `docs/plans/1.2_authentication.md` | ✅ Fixed: A5, A6 |
| ARCH-01 | `save=true` copy is on the instance's own disk | `[FIX]` | Same defect as CONV-06 | ✅ Fixed: A8 |
| ARCH-03 | Extra HMAC keys, user-list key ring, `PUBLIC_API_BASE_URL` | `[INTENTIONAL_THEORY]` | 1.2 §1.5 (separate audit-log key), 1.4 §1.1 (base URL), 1.5 §1.1 (email-change key, registration key kept separate), 1.6 §1.1 (deletion key), 1.7 §1.1 (key ring). The second ring, for the history cursor, serves the HMAC-signed cursor in `task.md` §5 | 🔵 Kept |
| SEC-01 | `userId` / `Idempotency-Key` format is checked before the session, on `/users/*` | `[INTENTIONAL_THEORY]` | 1.4 §1.3.1 step 1, 1.5 §1.3.1 step 1, 1.6 §1.3.3 step 1 | 🔵 Kept |
| SEC-01 | The same early check on the history and download routes | `[FIX]` | Low priority. 2.x doesn't ask for it, and 1.3 §1.4 puts `400` after authorization | ✅ Fixed: A2 |
| SEC-01 | Receipt routes skip stages 1, 2 and 4 | `[CONFLICT_ASK_MENTOR]` | Same question as SEC-03 | 🔵 Kept |
| SEC-01 | `isSameOrigin` ignores the scheme | `[FIX]` | Low priority. An `http://` page on the same host counts as same-origin, but `task.md` §1 and 1.3 §1.3.5 require the check for every different origin | ✅ Fixed: A3 |
| SEC-02 | `invalid_cursor` on `GET /admin/users` | `[INTENTIONAL_THEORY]` | 1.7 §1.3.2 names the code | 🔵 Kept |
| SEC-02 | `invalid_cursor` on transformation history | `[FIX]` | Low priority. 2.3 §1.4 names no code, so the `task.md` §1 table applies: `bad_request` | ✅ Fixed: A2 |
| SEC-02 | `self_confirmation_required` | `[INTENTIONAL_THEORY]` | 1.6 §1.3.3 step 3. Goes away if the mentor picks `task.md` for USER-05 | 🔵 Kept |
| SEC-02 | `file_not_ready` | `[INTENTIONAL_THEORY]` | 2.4 §1.3.2 | 🔵 Kept |
| SEC-03 | `@ReceiptHeader` opens a route without `@Public()` | `[CONFLICT_ASK_MENTOR]` | `task.md` §1: access opens "exclusively" with `@Public()`. 1.3 §1.3.2 and 1.6 §1.3.4: receipt routes exist and are **not** public | 🔵 Kept |
| SEC-03 | `/docs` and `/docs-json` are open | `[FIX]` | Both documents deny by default, and the public list in 1.3 §1.3.2 has no docs route. Theory requires OpenAPI, but not that it is public | ✅ Fixed: A3. `404` in production; still open elsewhere, on purpose |
| SEC-04 | Register and resend reveal that an email exists | `[CONFLICT_ASK_MENTOR]` | `task.md` §1 forbids it but also lists duplicate email as `409`. 1.0 §1.4 makes an explicit `409` the default and allows a neutral answer | 🔵 Kept |
| SEC-05 | Unknown fields get `400` on `PATCH` and email-change routes | `[CONFLICT_ASK_MENTOR]` | `task.md` §1: strip them. 1.5 §1.3.1 and §1.4: `400` | 🔵 Kept |
| SEC-05 | Unknown fields get `400` on the deletion-challenge routes | `[FIX]` | Low priority. 1.6 doesn't ask for it, so `task.md` stripping applies. Decide together with the row above | ✅ Fixed: A9 |
| AUTH-02 | `201` and confirm `200` return 3 fields | `[CONFLICT_ASK_MENTOR]` | `task.md` §2 and §4: 7-field Safe Profile. 1.0 §1.3.1 and §1.3.2: `id`, `email`, `status` | ✅ Fixed: A9 |
| AUTH-03 | Registration magic link has no `attemptId.` | `[CONFLICT_ASK_MENTOR]` | `task.md` §2: `attemptId.secret`. 1.0 §1.3.2: the identifier "is not part of" the token | ✅ Fixed: A9 |
| AUTH-03 | Registration uses its own HMAC key | `[CONFLICT_ASK_MENTOR]` | `task.md` §2: `LOGIN_CHALLENGE_HMAC_KEY`. 1.5 §1.1: registration and login keys "are not combined" | 🔵 Kept |
| AUTH-04 | Global 10 req / 10 s cap on login | `[FIX]` | The 11th quick request gets `429`, though both documents set the limit at 30 per minute (`task.md` §2, 1.2 §1.6). Neither asks for the extra cap | ✅ Fixed: A4 |
| AUTH-04 | Login resend updates the row without `replaced` | `[CONFLICT_ASK_MENTOR]` | `task.md` §2 defines `replaced` as "invalidated by a resend" for both tables. 1.2 §1.3.2, resend step 3: replace `secret_hash` in the same attempt | 🔵 Kept |
| AUTH-06 | Global 10 req / 10 s cap on refresh | `[FIX]` | Same as AUTH-04. | ✅ Fixed: A4 |
| AUTH-06 | `AUTH_COOKIE_SAME_SITE=none` is possible | `[INTENTIONAL_THEORY]` | 1.2 §1.3.3 requires it for a frontend on another site. The default stays `Strict`, as `task.md` says | 🔵 Kept |
| RBAC-03 | `user` role also gets `transformations@convert`, `history`, `download` | `[INTENTIONAL_THEORY]` | 2.0 §1.1. The `task.md` §3 list names only the `users` actions, so confirm it in passing | 🔵 Kept |
| RBAC-03 | Bootstrap admin may be non-active | `[FIX]` | Real bug: RBAC can start with no working administrator. 1.5 §1.1 and 1.6 §1.1 count only `active` holders, and `task.md` §3 forbids zero | ✅ Fixed: A4 |
| USER-01 | `photoUrl` is absolute | `[INTENTIONAL_THEORY]` | 1.4 §1.3.3 and §1.3.4: an HTTPS URL built from `PUBLIC_API_BASE_URL` | 🔵 Kept |
| USER-01 | Registration returns 3 fields | `[CONFLICT_ASK_MENTOR]` | Same question as AUTH-02 | ✅ Fixed: A9 |
| USER-03 | Own `email` in `PATCH` gets `403`, with separate `email-change` routes | `[CONFLICT_ASK_MENTOR]` | `task.md` §4: `PATCH` starts the two-step confirmation. 1.5 §1.3.1 and §1.3.2: `403` and separate routes | 🔵 Kept |
| USER-03 | Admin changes an email without confirmation | `[CONFLICT_ASK_MENTOR]` | `task.md` §4: a changed email is confirmed. 1.5 §1.2 scenario 6 and §1.3.1: direct change | 🔵 Kept |
| USER-05 | Self-deletion through `DELETE` is blocked | `[CONFLICT_ASK_MENTOR]` | `task.md` §4: allowed with `users@delete`. 1.6 §1.3.3 step 3: `403`, email challenge only | 🔵 Kept |
| USER-05 | `Idempotency-Key` is mandatory | `[CONFLICT_ASK_MENTOR]` | `task.md` §4: optional, the server generates `jobId`. 1.6 §1.3.3: the client's header becomes the `jobId` | ✅ Fixed: A10 |
| USER-05 | `202` returns the job status and `statusUrl` | `[CONFLICT_ASK_MENTOR]` | `task.md` §4: `{ jobId, status: "deleting" }`. 1.6 §1.3.2 and §1.3.3: job status plus `statusUrl` | 🔵 Kept |
| USER-07 | Client `snapshotAt` is rejected | `[INTENTIONAL_THEORY]` | 1.7 §1.3.1: other parameters get `400`, the server sets it. `task.md` §4 says "accepts **or** generates", so both are met | 🔵 Kept |
| USER-07 | No `created_after`, `created_before` or substring `search` | `[CONFLICT_ASK_MENTOR]` | `task.md` §4 requires them. 1.7 §1.3.1 rejects them and allows only `searchBy` + `q` with a prefix match | ✅ Fixed: A11 |
| CONV-01 | JSON, XML, YAML and images are held whole in memory | `[CONFLICT_ASK_MENTOR]` | `task.md` §5: strictly streaming. Theory part of 2.0 "Streaming Processing" and 2.1 "Encoding and Constraints": some libraries build the full model, and the size limit protects them | 🔵 Kept |
| CONV-01 | CSV rows and output are collected in memory | `[FIX]` | Theory part of 2.1: CSV is a stream when the library supports it. `csv-parse` and `csv-stringify` do. Today only the reading is streamed | ✅ Fixed: A7. CSV → XML and YAML still collect the rows, see the row above |
| CONV-02 | `/api` is missing from `/convert` | `[FIX]` | `task.md` §5 and 2.1 §1.3.1 | ✅ Fixed: A1 |
| CONV-03 | `/api` is missing from `/images/convert` | `[FIX]` | `task.md` §5 and 2.2 §1.3.1 | ✅ Fixed: A1 |
| CONV-04 | `/api` is missing from both `formats` routes | `[FIX]` | `task.md` §5, 2.1 §1.3.3 and 2.2 §1.3.4 | ✅ Fixed: A1 |
| CONV-05 | `/api` is missing from own history | `[FIX]` | `task.md` §5 and 2.3 §1.3.2 | ✅ Fixed: A1 |
| CONV-05 | Client `snapshotAt` is rejected | `[CONFLICT_ASK_MENTOR]` | `task.md` §5 lists a `snapshotAt` parameter. 2.3 §1.3.1 and §1.3.5 have none. The code keeps one inside the signed cursor | 🔵 Kept |
| CONV-05 | No global history view | `[CONFLICT_ASK_MENTOR]` | `task.md` §5: `history_any` shows the global history. 2.0 §1.1 and 2.3 §1.3.3: the history of one specified user, on the admin route | 🔵 Kept |
| CONV-06 | A result is first copied to a temporary area | `[INTENTIONAL_THEORY]` | 2.4 §1.3.1, `save=true` step 2 | 🔵 Kept |
| CONV-06 | Another instance can't read that copy | `[FIX]` | Real bug: the row becomes `error` and the saved file is lost. `task.md` §1 requires identical instances behind a balancer. Theory doesn't cover this case | ✅ Fixed: A8 |
| CONV-06 | The save worker loads the whole file into memory | `[FIX]` | It only copies bytes, so no library forces this. `task.md` §5 requires strict RAM control | ✅ Fixed: A8 |
| CONV-07 | `/api` is missing from own download | `[FIX]` | `task.md` §5 and 2.4 §1.3.2 | ✅ Fixed: A1 |
| CONV-07 | `download_any` works only on the admin route | `[CONFLICT_ASK_MENTOR]` | `task.md` §5 puts it on the main route. 2.4 §1.3.2 and §1.3.3: `404` there, separate admin route | 🔵 Kept |
| CONV-07 | `409 file_not_ready` for a pending save | `[INTENTIONAL_THEORY]` | 2.4 §1.3.2 | 🔵 Kept |
| CONV-08 | History rows are deleted after 90 days | `[CONFLICT_ASK_MENTOR]` | `task.md` §5: delete the file and update the row's status. 2.3 §1.3.5 and §1.6: delete the row, its object first | 🔵 Kept |
| OPS-01 | `HEALTH_CHECK_ENABLED=false` always answers `200` | `[FIX]` | It hides an unready app. `task.md` §1, 1.1 §1.3.6 step 1 and 1.3 §1.3.6 require readiness to fail | ✅ Fixed: A3 |

### Audit claims that need no change

These parts of the audit are not violations of either document:

- **ARCH-03, `COOKIE_SECRET` length:** neither document mentions this key, and the app signs no cookies with it.
- **SEC-01, rate limit before `401`:** neither document forbids it.
- **AUTH-04, inactive user uses a failed-login slot:** correct. That login fails with `401`, and both documents limit failed logins.
- **RBAC-03, optional `RBAC_BOOTSTRAP_ADMIN_USER_ID`:** the skip is not silent, it logs a warning. Neither document says what to do on an empty database, so this is still worth confirming with the mentor (`docs/plans/1.1_rbac.md`). Since A4 the same happens for a user who is not `active`.
- **OPS-01, no S3 or SMTP probe:** both documents ask for `503` on the affected request, not for failed readiness.
- **`png → png` is `415` but `json → json` is `400`:** matches theory. 2.2 §1.4 calls it an unsupported direction, while in 2.1 §1.3.1 it is an invalid `targetFormat`.
- **`applyAddition` skips the `rbac@manage` check:** safe, because adding rights can't remove an administrator.
- **`@fastify/static` as a dead dependency:** wrong. Swagger UI loads it on Fastify, so don't remove it.

---

## Decisions

The decisions on the `[CONFLICT_ASK_MENTOR]` findings, copied from [`audit-fixes-plan.md`](audit-fixes-plan.md#decisions-on-the-mentor-questions). The reasons and the questions for the mentor are in [`mentor-decisions.md`](docs/plans/mentor-decisions.md).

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

The other kept findings are `[INTENTIONAL_THEORY]` rows of the [Triage](#triage): theory asks for them directly. One of them is the client's `snapshotAt` on `GET /admin/users` (USER-07), which this table does not cover.

---

## Architecture

### ARCH-01 – Stateless monolith and horizontal scaling

**Status:** ✅ MET

**Requirement:** Monolithic NestJS/TypeScript REST API, PostgreSQL as the sole transactional store, no unversioned in-memory caches, stateless horizontal scaling behind an L7 load balancer.

**Evidence:** NestJS, PostgreSQL and stateless JWTs are used. Several instances work together:

1. `TRUST_PROXY` (A4) sets Fastify's `trustProxy`: a hop count or a list of proxies, by default nobody. It must be set in a deployment behind a balancer.
2. All rate limits and the failed-login counter are in the `rate_limit_counters` table (A5, A6). Only while the database is down does each instance count its throttlers in memory; login answers `503` then.
3. Each instance saves the `save=true` copies in its own folder (A8). If that disk is lost before the save, the row becomes `error` after `TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS`.

**Files:**

- `src/main.ts` (`bootstrap`)
- `src/core/app/app.module.ts` (`AppModule`)
- `src/core/http/fastify-options.ts` (`createFastifyOptions`)
- `src/core/config/trust-proxy.ts` (`parseTrustProxy`)
- `src/core/throttler/postgres-throttler.storage.ts` (`PostgresThrottlerStorage`)
- `src/core/throttler/rate-limit-database.ts` (`RateLimitDatabase`)
- `src/modules/auth/login-attempt-limiter.ts` (`LoginAttemptLimiter`)
- `src/modules/transformations/transformation-pending-area.ts` (`TransformationPendingArea`)
- `src/modules/transformations/transformation-save.worker.ts` (`TransformationSaveWorker.runOnce`, `save`, `expire`)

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

**Status:** 🔵 BY DECISION

**Requirement:** Secret keys (`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `LOGIN_CHALLENGE_HMAC_KEY`) are at least 32 bytes; on failure, startup is blocked and `readiness=false`.

**What works:** Enforces at least 32 UTF-8 bytes on the 3 spec keys, exits via `process.exit(1)` on invalid config, and runs readiness checks on cursor key rings.

**Kept by decision:** Joi also requires settings that are not in the spec. Theory requires them (see the [Triage](#triage)):

- 4 more 32-byte keys: `REGISTRATION_CHALLENGE_HMAC_KEY`, `AUDIT_LOG_HMAC_KEY`, `EMAIL_CHANGE_HMAC_KEY`, `DELETION_CHALLENGE_HMAC_KEY`
- 2 JSON cursor key rings
- `PUBLIC_API_BASE_URL`

`COOKIE_SECRET` has no 32-byte check, and needs none: the app signs no cookies.

**Files:**

- `src/core/config/config.validation.ts` (`secretKey`, `MIN_SECRET_BYTES`, `SECRET_KEYS`, `findSharedSecretKeys`)
- `src/main.ts` (`bootstrap`)
- `src/core/cursor/cursor-key-ring.ts` (`CursorKeyRing.isReady`)

---

## Security

### SEC-01 – Unified Security Chain

**Status:** 🔵 BY DECISION

**Requirement:** 5-stage Unified Security Chain in strict order:

1. JWT `access_token` cookie
2. DB status = `active`
3. Cross-origin CSRF (`Origin` + `X-CSRF-Protection: 1`)
4. RBAC snapshot check
5. Ownership / `*_any`

**What works:** Stages 1–5 are implemented.

**Fixed:**

- The history and download routes check `itemId` and `userId` in `ParamFormatPipe`, so `400` comes after `401` and `403` (A2).
- `CsrfGuard` compares `Origin` with the origin of `PUBLIC_API_BASE_URL`, scheme included, and not with `Host` (A3).

**Kept by decision:**

- On `/users/*`, `ParamFormatGuard` checks the `userId` and `Idempotency-Key` format before stage 1. Theory 1.4–1.6 requires it.
- `@ReceiptHeader` routes bypass stages 1, 2 and 4 when the header is present. `deletion-confirm` then runs these stages itself, except for a repeated request.
- `ApiThrottlerGuard` runs before stage 1 (`429` before `401`). Neither document forbids it.

**Files:**

- `src/core/app/app.module.ts` (`APP_GUARD` bindings)
- `src/core/http/param-format.guard.ts` (`ParamFormatGuard.canActivate`)
- `src/modules/auth/access-check.guard.ts` (`AccessCheckGuard.canActivate`, `authenticate`)
- `src/core/http/param-format.pipe.ts` (`ParamFormatPipe`)
- `src/core/http/csrf.guard.ts` (`CsrfGuard.canActivate`)
- `src/modules/rbac/rbac.guard.ts` (`RbacGuard.canActivate`)
- `src/modules/rbac/rbac-ownership.service.ts` (`RbacOwnershipService.assertOwnerOrAny`)

### SEC-02 – Standard status and error codes

**Status:** 🔵 BY DECISION

**Requirement:** Standardized HTTP status and error codes table.

**Fixed:** a bad cursor on the transformation history is `bad_request` (A2). Only the audit log still says `invalid_cursor`.

**Kept by decision:** three codes that are not in the table. Theory names each of them:

| Code | Status | Context |
| --- | :-: | --- |
| `invalid_cursor` | `400` | Only on `GET /admin/users`, instead of `bad_request` |
| `self_confirmation_required` | `403` | On self `DELETE /users/:userId` |
| `file_not_ready` | `409` | Used instead of `conflict` |

**Files:**

- `src/core/http/api-error.ts` (`ErrorCode`, `DEFAULT_CODES`)
- `src/core/http/all-exceptions.filter.ts` (`AllExceptionsFilter.fromHttpException`)

### SEC-03 – Default-Deny

**Status:** 🔵 BY DECISION

**Requirement:** Access is opened exclusively via `@Public()`; undeclared routes are blocked at startup, with `readiness=false` or `503`.

**What works:** Undeclared or ambiguous controller routes abort `onModuleInit` and return `503 authorization_unavailable` in `RbacGuard`.

**Fixed:** `/docs` and `/docs-json` are not mounted when `NODE_ENV=production` (A3). In development and test they are still open to everyone, on purpose.

**Kept by decision:** `@ReceiptHeader` opens access without `@Public()` or a JWT session. After a deletion starts, the user has no session, and theory 1.3 defines this third kind of route.

**Files:**

- `src/modules/rbac/rbac-route-scanner.ts` (`RbacRouteScanner.onModuleInit`, `findBadRoutes`)
- `src/modules/rbac/rbac.decorators.ts` (`getRouteAccess`, `resolveRequestAccess`, `ReceiptHeader`)
- `src/modules/rbac/rbac.guard.ts` (`RbacGuard.canActivate`)
- `src/core/http/openapi.ts` (`setupOpenApi`)

### SEC-04 – Error masking

**Status:** 🔵 BY DECISION

**Requirement:** Neutral 5xx/auth responses; disclosing email existence during login and registration is forbidden.

**What works:** Login (`401 invalid_credentials` plus a dummy Argon2 verify) and 5xx responses are masked.

**Kept by decision:** account existence is disclosed in two places:

- `POST /auth/register` returns `409 Conflict` when an email exists (even pending).
- `POST /auth/register/resend` returns `400` for unknown/active emails vs `202`/`429` for pending emails.

> **Spec ambiguity:** `docs/task.md` itself lists duplicate email under `409` while forbidding registration enumeration. Theory 1.0 makes `409` the default.

**Files:**

- `src/core/http/all-exceptions.filter.ts` (`NEUTRAL_MESSAGES`)
- `src/modules/auth/auth.service.ts` (`AuthService.checkCredentials`, `register`, `replaceChallenge`)
- `src/modules/users/users.service.ts` (`UsersService.createUser`)

### SEC-05 – DTO whitelisting

**Status:** 🔵 BY DECISION

**Requirement:** Unknown fields are automatically discarded (stripped) before reaching the business layer.

**What works:** The global `ValidationPipe` strips unknown fields on Auth and RBAC routes.

**Fixed:** the deletion routes with a body (`deletion-challenge/resend`, `deletion-confirm`) strip unknown fields (A9).

**Kept by decision:** `PATCH /users/{userId}` and the three `email-change` routes answer `400` to an unknown field. Theory 1.5: a typo must not look like success.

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

**Status:** ✅ MET

**Requirement:** `POST /auth/register` confirmation modes:

- `false`: transactional `active` user + `user` role + `201` Safe Profile DTO
- `true`: `pending` user + `registration_challenges` + `202` metadata without the secret

**Evidence:** Transactional `user` role assignment and the `202` payload match. `201` of register and `200` of `POST /auth/register/confirm` return the 7-field Safe Profile (A9), the same as `GET /users/{userId}`.

**Files:**

- `src/modules/auth/auth.service.ts` (`AuthService.register`, `registerActive`, `registerPending`, `applyConfirmation`)
- `src/modules/rbac/rbac-default-role.service.ts` (`RbacDefaultRoleService.assignToActivatedUser`)
- `src/modules/users/dto/user-profile.dto.ts` (`toUserProfileResponse`)

### AUTH-03 – Registration email challenge protocols

**Status:** 🔵 BY DECISION

**Requirement:**

- **OTP:** 6 digits, 10m TTL, 5 attempts, HMAC-SHA256 with `LOGIN_CHALLENGE_HMAC_KEY`
- **Magic link:** 32-byte base64url delivered as `attemptId.secret`, `POST /auth/register/confirm` only
- **Resend:** 60s cooldown, `consumed_reason = replaced`

**Fixed:** the link token is `attemptId.secret`, the same as at login (A9). The attempt is found by its id, then the HMAC of the secret is compared.

**Kept by decision:** `RegistrationChallengeService.hmac` uses `REGISTRATION_CHALLENGE_HMAC_KEY` instead of `LOGIN_CHALLENGE_HMAC_KEY`. Theory forbids sharing a key.

**Files:**

- `src/modules/auth/registration-challenge.service.ts` (`RegistrationChallengeService.create`, `hmac`, `parseMagicLinkToken`, `findAttemptForUpdate`)
- `src/modules/auth/auth.service.ts` (`AuthService.buildMagicLink`, `applyConfirmation`, `replaceChallenge`)
- `src/modules/auth/dto/confirm-registration.dto.ts` (`ConfirmRegistrationDto`)

### AUTH-04 – Login and two-step confirmation

**Status:** 🔵 BY DECISION

**Requirement:** `POST /auth/login` and two-step login confirmation:

- 30 req/min/IP and 5 failed logins per (email + IP) in 15m
- Dummy hash timing protection and neutral `401 invalid_credentials`
- `LOGIN_EMAIL_CONFIRMATION_ENABLED` via `login_challenges`

**What works:** Dummy Argon2 check, neutral `401`, the 5-failure/15m limiter, and OTP/magic-link login confirmation.

**Fixed:** `@LoginThrottle()` routes skip the global 10 req / 10s throttler (A4), so 30 quick logins pass and the 31st gets `429`. The 5-failure limiter counts in PostgreSQL, for all instances together (A6).

**Kept by decision:** `POST /auth/login/resend` updates the row in place (`rotateSecret`) without setting `consumed_reason = replaced`, as theory 1.2 says. The old code or link stops working either way.

An inactive user with a correct password still uses a failed-login slot. This is correct: that login fails too.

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

**Status:** 🔵 BY DECISION

**Requirement:**

- Cookies: `HttpOnly; Secure; SameSite=Strict`, `Path=/` and `Path=/auth/refresh`
- Stateless `POST /auth/refresh` (30 req/min/IP, DB active check, `204`)
- Idempotent `POST /auth/logout` (`204`)

**What works:** Claims, TTLs (15m / 30d), distinct HS256 secrets, cookie paths, stateless refresh, and `204` logout match.

**Fixed:** `POST /auth/refresh` has only its own 30 req / 60s limit (A4).

**Kept by decision:** `AUTH_COOKIE_SAME_SITE=none` allows relaxing `SameSite=Strict` for a frontend on another site, as theory 1.2 requires. The default is `strict`.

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

**Status:** 🔵 BY DECISION

**Requirement:** System permissions catalog (`rbac`, `users`, `transformations`) and startup bootstrap:

- `user` is granted `users@read`, `update`, `delete`
- `admin` is granted `rbac@manage` + all `users`/`transformations`
- `RBAC_BOOTSTRAP_ADMIN_USER_ID` receives `admin`
- Active users without roles receive `user`

**Fixed:** `bootstrapIfEmpty` requires the user from `RBAC_BOOTSTRAP_ADMIN_USER_ID` to be `active` (A4). Otherwise nothing is created and a warning names the reason (`admin_not_active`).

**Kept by decision:** `BOOTSTRAP_ROLES.user` also grants `transformations@convert`, `history` and `download`, as theory 2.0 says.

`RBAC_BOOTSTRAP_ADMIN_USER_ID` is optional: a missing or unknown id skips the bootstrap with a warning. Neither document covers an empty database, so confirm it with the mentor.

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

**Status:** 🔵 BY DECISION

**Requirement:** Strict 7-field DTO (`id`, `email`, `displayName`, `photoUrl` as `/users/{userId}/photo` or `null`, `status`, `createdAt`, `updatedAt`) on all external user responses.

**What works:** User endpoints project strictly onto the 7 safe fields without secrets or `photo_key`.

**Fixed:** registration (`201`) and confirm (`200`) return all 7 fields (A9).

**Kept by decision:** `buildPhotoUrl()` prefixes `PUBLIC_API_BASE_URL` (absolute URI instead of `/users/{userId}/photo`), as theory 1.4 says.

**Files:**

- `src/modules/users/dto/user-profile.dto.ts` (`UserProfileResponse`, `toUserProfileResponse`, `buildPhotoUrl`)
- `src/modules/auth/auth.service.ts` (`AuthService.register`, `confirmRegistration`)

### USER-02 – View a user

**Status:** ✅ MET

**Requirement:** `GET /users/{userId}` (`users@read`, `users@read_any` for a foreign user, Safe Profile DTO, `404` after RBAC).

**Evidence:** Checks `users@read`, then `actorUserId === userId` or `users@read_any`, and only then queries PostgreSQL (`404` if missing).

**Files:**

- `src/modules/users/users.controller.ts` (`UsersController.findOne`)
- `src/modules/rbac/rbac-ownership.service.ts` (`assertOwnerOrAny`)
- `src/modules/users/users.service.ts` (`findProfileById`)

### USER-03 – Update a user

**Status:** 🔵 BY DECISION

**Requirement:** `PATCH /users/{userId}` (`users@update` / `users@update_any`) updates `displayName`; changing `email` starts a two-step confirmation that preserves the current session.

**Kept by decision** (theory 1.5 has the full contract):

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

**Status:** 🔵 BY DECISION

**Requirement:** `DELETE /users/{userId}` ingestion and idempotency:

- Optional `Idempotency-Key` (32-hex) or server-generated `jobId`
- `users@delete` / `users@delete_any`
- A single transaction sets `deleting` and creates the job
- `202 { jobId, status: "deleting" }`
- Idempotent repeats

**Fixed:** `Idempotency-Key` is optional here, and without it the server generates the `jobId` (A10). A malformed key is still `400`. A repeat with the same key, a new key or no key returns the existing job.

**Kept by decision** (theory 1.6):

1. `DELETE /users/:userId` blocks self-deletion (`403 self_confirmation_required`); it goes through the email challenge routes. There the key stays mandatory: the user loses the session and must know the `jobId`.
2. The `202` body returns `{ jobId, status: "queued"|"running"|..., statusUrl }` instead of `{ jobId, status: "deleting" }`.

**Files:**

- `src/modules/users/users.controller.ts` (`UsersController.deleteUser`, `startDeletionChallenge`, `confirmDeletion`)
- `src/modules/users/idempotency-key.ts` (`ValidateIdempotencyKeyIfSent`, `generateIdempotencyKey`)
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

**Status:** 🔵 BY DECISION

**Requirement:** `GET /admin/users`:

- Keyset pagination over `(created_at, id)` with an HMAC-signed cursor
- Accepts or generates `snapshotAt`
- Allowlist filters: `status`, `created_after`, `created_before`, substring `search` over `email` and `displayName`

**What works:** Keyset `(created_at, id)` pagination, the HMAC cursor, and a `snapshotAt` generated by the server.

**Fixed (A11):** `created_after`, `created_before` and `search` (a substring of `email` or `displayName`) are accepted. They are part of the cursor's `queryTag`. The theory's `searchBy` + `q` stay; `search` together with them is `400`.

**Kept by decision:** a `snapshotAt` sent by the client is `400`, as theory 1.7 says. `task.md` asks to accept **or** generate it, and the server generates it.

**Files:**

- `src/modules/users/admin-users.controller.ts` (`AdminUsersController.list`)
- `src/modules/users/user-list-params.ts` (`USER_LIST_PARAM_NAMES`, `parseUserListParams`)
- `src/modules/users/user-list-cursor.ts` (`UserListCursorCodec`)
- `src/modules/users/user-list-sql.ts` (`buildUserListSql`, `likePrefix`, `likeSubstring`)

---

## Conversion

### CONV-01 – Converter core constraints

**Status:** 🔵 BY DECISION

**Requirement:** Strictly streaming pipeline without loading the entire file into RAM; 30s hard timeout → `504`; input size limit → `413`.

**What works:** The 30s child-process `SIGKILL` timeout (`504`) and byte limits (`413`).

**Fixed (A7, A8):**

- CSV → JSON is streamed from end to end.
- JSON, XML and YAML → CSV write the output row by row.
- `TransformationSaveWorker.store()` streams the file to storage.

**Kept by decision:** the rest is held in memory, protected by the input and result limits.

- JSON, XML and YAML are read as one tree, and XML and YAML are written as one string. So CSV → XML and CSV → YAML collect all rows first.
- Images: `sharp` works on the whole image.

**Files:**

- `src/modules/transformations/transformation-upload.ts` (`readTransformationUpload`)
- `src/modules/transformations/transformation-runner.ts` (`TransformationRunner.run`)
- `src/modules/transformations/text/utf8-text.ts` (`readUtf8Text`)
- `src/modules/transformations/text/csv-format.ts` (`readCsvRecords`, `readCsv`, `writeCsv`)
- `src/modules/transformations/text/json-format.ts` (`writeJsonArray`)
- `src/modules/transformations/text/text-transformers.ts` (`textTransformer`, `encodeResult`)
- `src/modules/transformations/image/image-output.ts` (`convertImage`)

### CONV-02 – Text conversion engine

**Status:** ✅ MET

**Requirement:** `POST /api/convert` (`transformations@convert`, 12 paths across CSV/JSON/XML/YAML, safe YAML core schema, anti-XXE/no-DTD XML).

**Evidence:** All 12 directions, YAML tag/code blocking, and XML DTD/XXE blocking. The controller is mounted at `api/convert` (A1).

**Files:**

- `src/modules/transformations/text/text-transformations.controller.ts` (`@Controller('api/convert')`, `TextTransformationsController.convert`)
- `src/modules/transformations/text/text-transformers.ts` (`TEXT_TRANSFORMERS`)
- `src/modules/transformations/text/yaml-format.ts` (`readYaml`)
- `src/modules/transformations/text/xml-format.ts` (`readXml`)

### CONV-03 – Image conversion engine

**Status:** ✅ MET

**Requirement:** `POST /api/images/convert` (`transformations@convert`, PNG/JPEG/SVG-input-only, max 4096x4096px → `400`, bomb protection, EXIF stripped, JPEG `quality`, white alpha flatten).

**Evidence:** Formats, 4096x4096 input/output checks (`400`), `limitInputPixels`, EXIF removal, JPEG `quality`, and `#ffffff` flattening. The controller is mounted at `api/images/convert` (A1).

**Files:**

- `src/modules/transformations/image/image-transformations.controller.ts` (`@Controller('api/images/convert')`, `ImageTransformationsController.convert`)
- `src/modules/transformations/image/raster-transformers.ts`
- `src/modules/transformations/image/svg-transformers.ts`
- `src/modules/transformations/image/image-options.ts`
- `src/modules/transformations/image/image-output.ts` (`toJpeg`)

### CONV-04 – Format registry

**Status:** ✅ MET

**Requirement:** `GET /api/convert/formats` and `GET /api/images/convert/formats`.

**Evidence:** The dynamic format matrix, at both `/api/...` paths (A1).

**Files:**

- `src/modules/transformations/text/text-transformations.controller.ts` (`formats`)
- `src/modules/transformations/image/image-transformations.controller.ts` (`formats`)
- `src/modules/transformations/transformer.registry.ts` (`TransformerRegistry.formats`)

### CONV-05 – Operation history

**Status:** 🔵 BY DECISION

**Requirement:** `GET /api/transformations/history` (`transformations@history`, or `transformations@history_any` for global history; keyset `(created_at, id)`, HMAC cursor, `snapshotAt` parameter).

**What works:** Keyset `(created_at, id)` pagination and HMAC-SHA256 cursor signing (`TransformationHistoryCursorCodec`).

**Fixed:** the route is `GET /api/transformations/history` (A1).

**Kept by decision** (theory 2.3):

1. A `snapshotAt` sent by the client is `400`. The server takes it from the database clock and keeps it inside the signed cursor.
2. There is no global `transformations@history_any` view; an admin reads one user's history on `GET /admin/users/:userId/transformations/history`.

**Files:**

- `src/modules/transformations/history/transformation-history.controller.ts` (`TransformationHistoryController.ownHistory`)
- `src/modules/transformations/history/admin-transformation-history.controller.ts` (`AdminTransformationHistoryController.userHistory`)
- `src/modules/transformations/history/transformation-history-params.ts` (`HISTORY_PARAM_NAMES`, `parseTransformationHistoryParams`)
- `src/modules/transformations/history/transformation-history-sql.ts` (`buildTransformationHistorySql`)

### CONV-06 – Asynchronous result saving

**Status:** ✅ MET

**Requirement:** Asynchronous persistence of transformed files (`save=true`) via `StorageAdapter` under a unique random key.

**Evidence:** Generates unique `transformations/<32_hex>` keys and persists files asynchronously via `TransformationSaveWorker` into `STORAGE_ADAPTER`. Since A8:

- Each instance saves only the copies in its own `TRANSFORMATION_SAVE_PENDING_DIR` and doesn't touch other instances' rows. An advisory lock stops two processes with one folder from saving a file twice.
- `store` streams the file, and the row becomes `available` only if storage took exactly `output_size` bytes.
- A lost copy makes the row `error` after the maximum age, on any instance.

**Not checked:** the S3 upload was tested only with a mocked client and a small test server, never with a real S3 or MinIO.

**Files:**

- `src/modules/transformations/transformation.service.ts` (`TransformationService.putSaveCopy`)
- `src/modules/transformations/transformation-save.worker.ts` (`TransformationSaveWorker.runOnce`, `save`, `store`, `expire`)
- `src/modules/transformations/saved-result-key.ts` (`generateSavedResultKey`)

### CONV-07 – Saved-file download

**Status:** 🔵 BY DECISION

**Requirement:** Secure saved-file download via `GET /api/transformations/history/{itemId}/download` (`transformations@download` / `download_any`, binary stream, `Content-Type`, `Content-Disposition`).

**What works:** Streams stored files with `Content-Type` and `Content-Disposition: attachment; filename="converted.<ext>"`.

**Fixed:** self-download is `GET /api/transformations/history/:itemId/download` (A1).

**Kept by decision** (theory 2.4):

- `transformations@download_any` works only on `GET /admin/users/:userId/transformations/history/:itemId/download`. On the own route another user's file is `404`.
- Pending saves return the non-spec `409 file_not_ready`.

**Files:**

- `src/modules/transformations/history/transformation-download.controller.ts` (`TransformationDownloadController.downloadOwn`)
- `src/modules/transformations/history/admin-transformation-download.controller.ts` (`AdminTransformationDownloadController.downloadOfUser`)
- `src/modules/transformations/history/transformation-download.service.ts` (`TransformationDownloadService.open`)

### CONV-08 – Saved-file retention

**Status:** 🔵 BY DECISION

**Requirement:** 24-hour background retention worker deleting saved transformation artifacts older than 90 days from storage and updating history statuses.

**What works:** `TransformationSavedFileRetentionWorker` runs every 24h (`stored_file_until <= now()`, default 90d), deletes objects via `TransformationRemover`, and sets `storage_status = 'error'` (`storage_error_code = 'expired'`).

**Kept by decision:** `TransformationHistoryRetentionWorker` deletes whole `transformations` rows after 90 days, as theory 2.3 requires, and their saved object first. It counts from `created_at`, and a saved file from the end of its save, so with the default settings the row usually goes first and its status is not updated.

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

**Status:** ✅ MET

**Requirement:** System readiness and health checks (`GET /health`, `readiness = false` on RBAC/configuration failure).

**Evidence:** `GET /health` verifies RBAC snapshot readiness, data erasers, cursor key rings, and the default `user` role (returning `503` on failure). Invalid startup secrets or route declarations abort initialization. `HEALTH_CHECK_ENABLED`, which could switch the check off, is removed (A3).

`HealthService` does not probe S3 or SMTP, and neither document asks for it.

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

> This section and the three after it are the auditor's own findings, as they were **before** the fixes. The words in italics say what happened since. Where they disagree with the [Triage](#triage), follow the triage.

1. _Fixed (A1)._ **Missing `/api` route prefix across all Section 5 endpoints (`404 Not Found`).** `TextTransformationsController`, `ImageTransformationsController`, `TransformationHistoryController`, and `TransformationDownloadController` mount under `/convert`, `/images/convert`, and `/transformations/history*`, returning `404` for all `/api/...` specification paths.
2. _Fixed (A9)._ **Registration magic-link format rejects `attemptId.secret` (`400 Bad Request`).** `AuthService.buildMagicLink` omits `attemptId.` from the URL fragment, and `ConfirmRegistrationDto` validates `token` with `/^[A-Za-z0-9_-]+$/`, rejecting spec-compliant tokens containing a dot.
3. _Fixed (A9), except the absolute `photoUrl`: kept._ **Incomplete Safe Profile DTO on registration responses and non-relative `photoUrl`.** `AuthService.register` and `applyConfirmation` return a 3-field `RegisterResultDto` missing `displayName`, `photoUrl`, `createdAt`, and `updatedAt`, while `buildPhotoUrl` prepends `PUBLIC_API_BASE_URL` instead of returning `/users/{userId}/photo`.
4. _Key fixed (A10); the rest kept._ **Broken `DELETE /users/{userId}` ingestion contract (`403` / `400` / payload mismatch).** `UsersController.deleteUser` blocks self-deletion with `403 self_confirmation_required`, `RequireIdempotencyKey` rejects missing `Idempotency-Key` headers with `400` instead of generating a `jobId`, and `toDeletionAccepted` returns `{ jobId, status: "queued"|"running"|..., statusUrl }` instead of `{ jobId, status: "deleting" }`.
5. _Kept._ **`PATCH /users/{userId}` blocks self email changes (`403`) and skips admin email confirmation.** `UsersController.update` rejects `email` in self-updates with `403 permission_denied`, whereas `UsersService.updateProfileInTransaction` mutates `users.email` directly without two-step confirmation when the caller holds `users@update_any`.
6. _Fixed (A4, A8)._ **Multi-replica `save=true` data loss and L7 proxy IP collapse.** `TransformationService.putSaveCopy` stages pending files on local disk, so any other replica running `TransformationSaveWorker.store` encounters `copy_missing` and marks `storage_status = 'error'`. Meanwhile `createFastifyOptions` omits `trustProxy: true`, collapsing `@Ip()` rate limits onto the load balancer IP.
7. _Kept._ **History retention race hard-deletes rows before saved-file expiration updates status.** `TransformationSaveWorker.finish` sets `stored_file_until = now() + 90 days` after `completed_at`, so `TransformationHistoryRetentionWorker.selectExpiredBatch` (checking `created_at < now() - 90 days`) deletes the DB row before `TransformationSavedFileRetentionWorker` can mark `storage_status = 'error'`.
8. _Fixed (A2, A4), except on `/users/*`: the early `400` is kept there._ **Global 10 req/10s throttler caps 30 req/min auth endpoints and runs with `ParamFormatGuard` before `401`.** `ThrottlerModule` enforces the default 10 req/10s per-IP throttler on top of `@LoginThrottle()` (30 req/60s) on `POST /auth/login` and `POST /auth/refresh`. `ApiThrottlerGuard` and `ParamFormatGuard.canActivate` execute prior to `AccessCheckGuard`, leaking `429`/`400` before `401` on unauthenticated requests.
9. _Fixed (A4)._ **RBAC bootstrap permits zero active `rbac@manage` holders.** `RbacBootstrapService.bootstrapIfEmpty` checks `usersRepository.existsBy({ id: adminUserId })` without verifying `status = 'active'` (and silently skips initialization when `RBAC_BOOTSTRAP_ADMIN_USER_ID` is unset or unknown), allowing an initial policy with no active administrator.
10. _Kept._ **In-place login resend omits `consumed_reason = 'replaced'`, and image/text same-format errors diverge (`415` vs `400`).** `LoginChallengeService.rotateSecret` overwrites `secret_hash` in place without recording `consumed_reason = 'replaced'`. `targetFormatOf` returns `415` for `png -> png` in `image-transformation.operation.ts` versus `400` for `json -> json` in `text-transformation.operation.ts`.

---

## Stubs, Hardcoded Logic and Spec Drift

- **Dead dependencies (no TODO comments or `.skip` tests):** No `TODO`/`FIXME` comments or skipped test blocks exist, but `package.json` includes unused dependencies `@fastify/static`, `@nestjs/platform-express`, and `@types/express`.
- **Monitoring sink stubbed to console logger:** `TransformationHistoryAuditLogger.record`, `UsersReadAuditLogger.record`, and `UsersListAuditLogger.record` explicitly use `Logger.error` as a "stand-in for 'sent to monitoring'".
- _Fixed for CSV and the save worker (A7, A8), the rest kept._ **Fake streaming via full-buffer RAM loading:** `readUtf8Text`, `readCsv`/`writeCsv`, `convertImage`, and `TransformationSaveWorker.store` buffer entire input and output files in memory despite stream-typed signatures.
- **Hardcoded operational constants:**
  - `MAX_UPLOAD_FILE_BYTES` (5 MiB, `src/core/http/multipart.ts`)
  - Avatar pixel/byte bounds (64..4096 px, 1024 px, 2 MiB, `src/modules/users/photo-pipeline.types.ts`)
  - `QUERY_TIMEOUT = '2s'` (`src/modules/transformations/history/transformation-history.service.ts`)
  - `HISTORY_CURSOR_TTL_MS` = 15 min (`src/modules/transformations/history/transformation-history-cursor.ts`)
  - `converted.<ext>` filenames (`src/modules/transformations/transformed-file-response.ts`)
- **Skipped security and invariant checks:**
  - _Fixed (A3)._ `HealthController.check` bypasses readiness checks when `HEALTH_CHECK_ENABLED=false`.
  - _Kept._ `@ReceiptHeader` bypasses JWT and RBAC guards when `Deletion-Receipt` or `Idempotency-Key` is sent.
  - _Fixed (A3)._ `CsrfGuard.isSameOrigin` skips URL scheme comparison.
  - _No change needed._ `RbacPolicyChangeService.applyAddition` skips `rbac@manage` invariant validation.
- **Undocumented endpoints, env vars and contract drift ("theory 1.x/2.x" vs `docs/task.md`):**
  - _Kept, `/docs*` not in production (A3)._ Adds 9 undocumented routes: `POST /users/:userId/email-change*`, `POST /users/:userId/deletion-challenge*`, `POST /users/:userId/deletion-confirm`, `GET /users/:userId/deletion-status`, `GET /admin/users/:userId/transformations/history*`, and `/docs*`.
  - _Kept._ Requires 10+ undocumented startup env vars in `configValidationSchema`.
  - _Fixed on the deletion routes (A9), kept on `PATCH` and email change._ Rejects unknown JSON fields via `@StrictBody` instead of stripping them.
  - _Fixed on the history (A2), the rest kept._ Emits non-spec error codes (`invalid_cursor`, `self_confirmation_required`, `file_not_ready`).
  - _Kept._ Grants `transformations@*` to `user` during RBAC bootstrap.
  - _Kept._ Rejects `snapshotAt` (`400`) on both `GET /admin/users` and `GET /transformations/history`.

---

## Test Verification Coverage

| Area | E2E specs | Unit specs |
| --- | :-: | :-: |
| Auth | 12 | 18 |
| RBAC | 3 | 17 |
| Users | 10 | 32 |
| Text and image conversion | 2 | 28 |
| History and storage | 2 | 27 |

The table and the lists are from the audit. "Since then" says what the fixes added. Now there are 36 e2e files and 172 unit test files.

### Auth

- **Covered:** Strong PostgreSQL-backed e2e coverage across registration, OTP/magic-link confirmation, resend cooldowns, login throttling, token refresh, logout, `AccessCheckGuard`, `CsrfGuard`, and startup secret checks (`test/registration*.e2e-spec.ts`, `test/login*.e2e-spec.ts`, `test/refresh.e2e-spec.ts`, `test/csrf.e2e-spec.ts`), with `MAIL_TRANSPORTER` mocked via DI.
- **Gaps:** E2e assertions lock in the deviated 3-field `RegisterResultDto` and the secret-only registration magic-link format. There are no burst tests catching the 10 req/10s global throttler cap on the 30 req/min login/refresh routes.
- **Since then:** the tests expect the 7 fields and `attemptId.secret`; `login-throttle` covers the 30 quick requests. New: `login-attempt-limiter`, `rate-limits` and `trust-proxy` e2e files.

### RBAC

- **Covered:** Real e2e tests (`test/rbac.e2e-spec.ts`, `test/authorization.e2e-spec.ts`, `test/rbac-activation-confirmation.e2e-spec.ts`) verify `/admin/rbac/*` CRUD, live snapshot version reloads, default-deny route scanning, ownership/`*_any` checks, and the `rbac@manage` 0-admin `409` invariant.
- **Gaps:** Tests codify the non-spec `transformations@*` grants on the bootstrapped `user` role and lack coverage for bootstrapping when `RBAC_BOOTSTRAP_ADMIN_USER_ID` is non-active.
- **Since then:** a unit test covers a bootstrap user who is not active.

### Users

- **Covered:** Thorough e2e tests (`test/users-*.e2e-spec.ts`) exercise profile reads, `PATCH`, `sharp` WebP avatar normalization, email-change challenges, self/admin deletion flows, `DeletionWorker` execution, and `GET /admin/users` keyset pagination against real PostgreSQL and local disk.
- **Gaps:** `StorageCleanupWorker` and `PhotoOrphanSweepService` rely on unit mocks (`storage-cleanup.worker.spec.ts`, `photo-orphan-sweep.service.spec.ts`). E2e tests enforce the deviated `DELETE /users/:userId`, `PATCH`, and `GET /admin/users` contracts.
- **Since then:** e2e tests cover the optional `Idempotency-Key`, the stripped fields and the new list filters.

### Text and Image Conversion

- **Covered:** `test/text-transformations.e2e-spec.ts` and `test/image-transformations.e2e-spec.ts` run real child-process conversions across all 12 text directions and PNG/JPEG/SVG paths, covering XXE/DTD rejection, SVG sanitization, EXIF stripping, resolution/byte limits, and `504` process timeouts (using `test/fixtures/fake-transformers.ts` for crash/timeout cases).
- **Gaps:** Tests target non-`/api` paths (`/convert`, `/images/convert`) and omit memory-bound streaming verification under large payloads.
- **Since then:** the tests use the `/api` paths and check that the old ones are `404`. Unit tests check that CSV → JSON stops reading while the output is stuck. No automated test measures memory.

### History and Storage

- **Covered:** `test/transformation-history.e2e-spec.ts` and `test/transformation-save-errors.e2e-spec.ts` test history pagination, cursor tampering, and save-copy failure paths. `s3-storage.adapter.spec.ts` mocks `S3Client` via `aws-sdk-client-mock`, and `transformation-download.service.spec.ts` and the retention worker specs mock `Repository.query` and `StorageAdapter`.
- **Gaps:** No live S3/MinIO e2e test, no multi-instance e2e test exposing local `TRANSFORMATION_SAVE_PENDING_DIR` failures, and no combined e2e test for the 90-day `TransformationHistoryRetentionWorker` vs. `TransformationSavedFileRetentionWorker` race.
- **Since then:** `transformation-save-worker.e2e-spec.ts` runs two workers with different folders. The live S3/MinIO test and the combined retention test are still missing.

---

## Top Priority Compliance Fixes

> **Don't implement this list as written.** It follows `docs/task.md` only, so several steps would remove behavior that theory requires. All `[FIX]` rows of the [Triage](#triage) are done; the rest was settled in the [Decisions](#decisions). The words in italics say what was done.

1. _Prefixes done (A1); the rest kept._ **Restore `/api` route prefixes and global/foreign RBAC behavior on Section 5 endpoints** (CONV-02..05, CONV-07 – DEVIATES). Mount the four transformation controllers under `/api/...`, support `transformations@history_any` (global history) and `transformations@download_any` directly on `/api/transformations/history*`, and accept optional `snapshotAt` query input.
2. _Key done (A10); the rest kept._ **Fix `DELETE /users/{userId}` self-deletion, optional `Idempotency-Key`, and `202` response schema** (USER-05, SEC-01..03 – DEVIATES). Allow self-deletion directly with `users@delete` (removing `403 self_confirmation_required` and `@ReceiptHeader` guard bypasses), server-generate a 32-hex `jobId` when `Idempotency-Key` is absent, and return `{ jobId, status: "deleting" }`.
3. _Done in another way (A4, A5, A6, A8): a list of proxies instead of `true`, no shared folder._ **Remove local-disk save staging and process-local state for L7 horizontal scaling** (ARCH-01, CONV-06 – PARTIAL). Enable `trustProxy: true` in `createFastifyOptions`, back rate and attempt limiters with PostgreSQL, and replace instance-local `TRANSFORMATION_SAVE_PENDING_DIR` staging with shared `StorageAdapter` writes so multi-replica `save=true` jobs succeed.
4. _Done for CSV and the save worker (A7, A8); the rest kept._ **Replace full-file RAM buffering with end-to-end stream pipelines** (CONV-01 – DEVIATES, CONV-06 – PARTIAL). Refactor text parsers/serializers (`utf8-text.ts`, `csv-format.ts`, `json-format.ts`, `xml-format.ts`, `yaml-format.ts`), image transformers (`image-output.ts`), and `TransformationSaveWorker.store` / `StorageAdapter.write` to stream chunks without loading complete files into memory.
5. _7 fields done (A9); the rest kept._ **Align `PATCH /users/{userId}` email changes and Safe Profile DTO responses** (USER-01 – PARTIAL, USER-03, AUTH-02 – DEVIATES). Trigger two-step email confirmation directly from `PATCH` while preserving the active session, return all 7 Safe Profile DTO fields from `POST /auth/register` (`201`) and `POST /auth/register/confirm` (`200`), and emit relative `/users/{userId}/photo` in `buildPhotoUrl`.
6. _Link done (A9); the rest kept._ **Fix registration magic-link `attemptId.secret` token, HMAC key config, and login resend consumption** (AUTH-03 – DEVIATES, AUTH-04, ARCH-03 – PARTIAL). Emit `attemptId.secret` in `AuthService.buildMagicLink` and accept `.` in `ConfirmRegistrationDto.token`, use `LOGIN_CHALLENGE_HMAC_KEY` for challenge hashing (making undocumented HMAC env vars optional and enforcing at least 32 bytes on `COOKIE_SECRET` if kept), and mark replaced `login_challenges` rows with `consumed_reason = 'replaced'`.
7. _Filters done (A11); the client's `snapshotAt` kept._ **Restore spec query filters and `snapshotAt` on `GET /admin/users`** (USER-07 – DEVIATES). Update `parseUserListParams` and `buildUserListSql` to accept `snapshotAt`, `created_after`, `created_before`, and substring `search` across `email` and `displayName`.
8. _Kept._ **Stop history retention from hard-deleting records ahead of 90-day artifact expiration** (CONV-08 – DEVIATES). Disable or decouple 90-day row deletion in `TransformationHistoryRetentionWorker` so `TransformationSavedFileRetentionWorker` deletes expired objects after 90 days while retaining updated status records in `transformations`.
9. _Done on the history routes and for login (A2, A4, A9); the rest kept._ **Standardize error codes, DTO whitelisting, and guard/throttler ordering** (SEC-02, SEC-05 – DEVIATES, SEC-01, AUTH-04, AUTH-06 – PARTIAL). Map `invalid_cursor` to `bad_request` and `file_not_ready` to `conflict`, replace `@StrictBody`/`@UpdateUserBody` unknown-field `400` rejections with DTO stripping (`whitelist: true`), run `AccessCheckGuard` (`401`) before `ParamFormatGuard` (`400`) and throttlers, and skip the 10 req/10s default throttler on `@LoginThrottle()` routes.
10. _Active admin and health done (A3, A4); the grants kept._ **Harden RBAC bootstrap grants, active-admin verification, and readiness probes** (RBAC-03 – DEVIATES, OPS-01 – PARTIAL). Restrict `BOOTSTRAP_ROLES.user` to `users@read`, `users@update`, and `users@delete`, require `RBAC_BOOTSTRAP_ADMIN_USER_ID` to reference an active user, and prevent `HEALTH_CHECK_ENABLED=false` in `HealthController.check` from masking unready state.
