# Refactoring Plan

Stage 3 plan for this codebase. It combines the `[FIX]` items of [`audit-compliance.md`](audit-compliance.md) with the Stage 2 findings (security, database, code quality), each checked against the code, [`docs/task.md`](docs/task.md) and [`docs/theory/`](docs/theory/).

**Status:** waiting for approval. No application code, tests, migrations or `package.json` were changed.

## Summary

| Slice | Goal | Risk | Waits for the mentor? |
| --- | --- | --- | --- |
| [1](#slice-1--startup-config-and-dependencies) | Startup, config and dependencies | Low | No |
| [2](#slice-2--csrf-proxy-and-rate-limits) | CSRF, proxy and rate limits | Low | No |
| [3](#slice-3--lock-order-and-account-states) | Lock order and account states | Medium | No |
| [4](#slice-4--api-prefix-and-error-contract) | `/api` prefix and error contract | Medium, breaks clients | No |
| [5](#slice-5--memory-and-shared-storage) | Memory and shared storage | Medium–High | Only 5B (shared waiting area) |
| [6](#slice-6--shared-limiters-and-cleanup) | Shared limiters and cleanup | Medium | Only 6A (limiter store) |

### What the check changed

- **Two findings are wrong.** Startup errors do not print env secrets, and migrations do work on an empty database. Both were tested.
- **The SVG bypasses could not be reproduced.** The proposed hardening is dropped.
- **SEC-01 in Slice 4 was reversed.** The history and download routes *already* have the early format check. The audit asks to move it *after* authorization, not to add it.
- **Deletion challenges must not be consumed in `consumeChallengesOfInactiveUser`.** Account deletion calls it too, so it would overwrite the `job_exists` reason that theory 1.6 needs.
- **The deadlock is real and wider than reported.** Registration resend and deletion finalization are part of it.

## Verification & Triage

| Tag | Meaning |
| --- | --- |
| `[FIX]` | Confirmed, and has a place in a slice |
| `[SKIP_BY_DESIGN]` | Not a defect: disproved, required by the course documents, or already handled |
| `[DEFER]` | Real, but optional, too large for its value now, or without a rule in the documents |

"Tested" in the basis means the claim was run, not only read. See [How it was checked](#how-it-was-checked).

### Security

| ID | Finding | Verdict | Slice | Basis |
| --- | --- | --- | :-: | --- |
| S1a | `isSameOrigin` ignores the scheme and trusts `Host` | `[FIX]` | 2 | Same as audit SEC-01. The scheme gap is real. The `Host` part is weak: a web page can't forge that header |
| S1b | Requests without `Origin` pass without a `Sec-Fetch-Site` check | `[DEFER]` | – | Extra protection only. Browsers send `Origin` on cross-origin unsafe requests, and no course document names `Sec-Fetch-Site` |
| S2a | `trustProxy` is not set | `[FIX]` | 2 | Same as audit ARCH-01. Trust only the known proxy, never a blanket `true` |
| S2b | `app.listen(port)` binds localhost | `[FIX]` | 1 | Fastify's default host is `localhost`, so a container or balancer can't reach the app |
| S3 | Startup failure prints raw env secrets | `[SKIP_BY_DESIGN]` | – | **Not true (tested).** `@nestjs/config` rethrows only the message, so Joi `_original` never reaches the log |
| S4a | Refresh tokens live 30 days and can't be revoked | `[SKIP_BY_DESIGN]` | – | `task.md` requires stateless refresh tokens |
| S4b | `jwt.decode` runs before verification | `[SKIP_BY_DESIGN]` | – | It only picks the log category (`malformed` or `signature`, theory 1.2 §1.5). `jwt.verify` still decides |
| S4c | Confirm and resend routes lack their own throttle | `[SKIP_BY_DESIGN]` | – | The global 10 per 10 s limit, 5 attempts per code and a 60 s resend pause apply. Theory names no other limit here |
| S5a | `TransformationRunner.waiting` has no limit | `[FIX]` | 5 | Each job ends after 30 s, but the number of waiting jobs is unlimited |
| S5b | A client disconnect doesn't cancel the job | `[DEFER]` | – | The documents don't say what the history row and `save=true` should do then. The 30 s limit bounds the cost |
| S5c | The child process has no heap limit | `[FIX]` | 5 | One 10 MiB YAML file used 3.2 GB (tested). The limit must be measured: a low one breaks valid files |
| S6a | SVG `<use>` amplification | `[SKIP_BY_DESIGN]` | – | librsvg stops at 500,000 references, and the runner kills the job at 30 s with `504` (librsvg part tested) |
| S6b | SMIL tags are allowed | `[SKIP_BY_DESIGN]` | – | librsvg doesn't run animations: `<set>` had no effect (tested) |
| S6c | `cleanCss` comment bypass, `u/**/rl(...)` | `[SKIP_BY_DESIGN]` | – | Not a `url()` in CSS either: librsvg loaded nothing (tested) |
| S7a | `/docs` is open in production | `[FIX]` | 1 | Same as audit SEC-03 |
| S7b | Global compression | `[SKIP_BY_DESIGN]` | – | Part of the boilerplate. Tokens travel in cookies, not in compressed bodies |
| S7c | `COOKIE_SECRET` is weak and unused | `[FIX]` | 1 | The app signs no cookies. Remove it |
| S7d | `roleIds` has no maximum length | `[SKIP_BY_DESIGN]` | – | `@ArrayMaxSize(64)` would invent a contract rule. The route is admin-only, ids are unique UUIDs, and the body size is limited |

### Database, transactions and concurrency

| ID | Finding | Verdict | Slice | Basis |
| --- | --- | --- | :-: | --- |
| D1 | Global policy lock and full `user_roles` reload per registration | `[SKIP_BY_DESIGN]` | – | `task.md` §3 requires assignments in the in-memory snapshot and a new version on each change |
| D2 | AB/BA deadlock in `applyConfirmation` / `registerActive` | `[FIX]` | 3 | Real for `applyConfirmation` (lock order tested in SQL). `registerActive` is mostly safe, because its new user row is not visible to others yet |
| D3a | Save worker has no `SKIP LOCKED` or lease | `[FIX]` | 5 | No data race today (updates are conditional), but instances would upload the same file. Matters once the waiting area is shared |
| D3b | The same for the two retention workers | `[DEFER]` | – | They run daily, and their deletes are safe to repeat. Only duplicate work |
| D4a | Migrations fail on a fresh database (`uuid-ossp`) | `[SKIP_BY_DESIGN]` | – | **Not true (tested).** TypeORM creates the extension, and all 16 migrations pass on an empty database |
| D4b | `POSTGRES_SYNCHRONIZE=true` is allowed in production | `[FIX]` | 1 | Theory 0.1 says `synchronize` is not enabled in production |
| D5a | Finished cleanup jobs and challenges are never deleted | `[DEFER]` | – | Real growth, but no document sets a retention period |
| D5b | `registration_challenges` lacks a partial unique index and a `(user_id, last_sent_at DESC)` index | `[DEFER]` | – | Locks already keep one open challenge. With a few rows per user, the extra index gains nothing |
| D6a | RBAC lists have no pagination | `[SKIP_BY_DESIGN]` | – | `task.md` §3 returns all roles, permissions and grants |
| D6b | Rare-filter scan on history | `[SKIP_BY_DESIGN]` | – | The index is the one theory 2.3 §1.6 asks for. The scan is limited to one user, and a 2 s timeout gives `503` |
| D7a | Blocking doesn't consume open `deletion_challenges` | `[FIX]` | 3 | Low priority. Matters only if the user is blocked and unblocked within the code's 10 minutes. Theory 1.5 names only the login and email-change challenges |
| D7b | Bootstrap admin may be non-active | `[FIX]` | 3 | Same as audit RBAC-03 |

### Code smells and maintainability

| ID | Finding | Verdict | Slice | Basis |
| --- | --- | --- | :-: | --- |
| M1 | Four duplicated challenge services and DTOs | `[DEFER]` | 6, optional | Overlap is partial, and their rules differ. A shared base is risky while mentor questions about them are open |
| M2 | Duplicated cursor codecs, query parsers, throttle guards; audit interceptors parse twice | `[DEFER]` | 6, optional | Real duplication, no wrong behavior. The second parse is needed because pipes run after interceptors |
| M3 | Oversized classes | `[DEFER]` | – | `AuthService` has about 915 code lines. Split it separately, after its behavior is final |
| M4a | `findPhoto` uses `STORAGE_ADAPTER` directly and skips `waitForStreamStart` | `[FIX]` | 6 | A late S3 error breaks the connection after `200` instead of returning `503` |
| M4b | `runProtectedChain` gets a guard through `moduleRef` | `[DEFER]` | – | It serves the receipt routes, which are a mentor question (SEC-01, SEC-03) |
| M4c | Users services inject Auth and RBAC repositories | `[DEFER]` | – | Avoids a module cycle. Changing it means redrawing module borders |
| M5a | Registration returns `500` when the database is down | `[FIX]` | 3 | `task.md` §1 requires `503`. Moved here from Slice 6: same methods as D2 |
| M5b | Raw string exceptions instead of `apiError()` | `[SKIP_BY_DESIGN]` | – | `AllExceptionsFilter` already gives them the standard body and code |
| M6a | Unused `@nestjs/platform-express`, `@types/express`; undeclared `dotenv` | `[FIX]` | 1 | No Express import in `src` or `test`. `dotenv` works only because another package installs it |
| M6b | `loadSharp` uses CommonJS `require` | `[SKIP_BY_DESIGN]` | – | Deliberate and typed: a missing binary breaks only photo upload, not startup |
| M6c | Relaxed `tsconfig` flags | `[FIX]` partly | 1 | `noImplicitAny`, `strictBindCallApply` and `noFallthroughCasesInSwitch` give 0 errors. Full `strict` gives 236: `[DEFER]` |

### Constraints this plan keeps

- `@fastify/static` stays: Swagger UI on Fastify needs it.
- Auth and RBAC routes do not get `@StrictBody()`: `task.md` requires stripping unknown fields.
- Refresh tokens stay stateless, and the RBAC policy snapshot stays in memory.
- No `[CONFLICT_ASK_MENTOR]` item is in a slice. See [Held for the mentor](#held-for-the-mentor).

---

## Refactoring Roadmap

Rules for every slice:

- One slice is one branch and one PR. The next slice starts after approval.
- `npm run lint`, `npm run test`, `npm run test:e2e` and `npm run build` must pass.
- A behavior change comes with a test that fails without it.

### Slice 1 – Startup, config and dependencies

**Risk:** Low

| Step | Change | Source |
| --- | --- | --- |
| 1.1 | Listen on `0.0.0.0` in `src/main.ts` | S2b |
| 1.2 | Reject `POSTGRES_SYNCHRONIZE=true` when `NODE_ENV=production`, with the same `.when('NODE_ENV', …)` pattern as `STORAGE_DRIVER` | D4b |
| 1.3 | Don't mount `/docs` and `/docs-json` in production | S7a, SEC-03 |
| 1.4 | Remove `HEALTH_CHECK_ENABLED`, so `/health` always checks readiness. Update Swagger text, `.env.example` and the health README | OPS-01 |
| 1.5 | Remove `COOKIE_SECRET` from `main.ts`, config types, validation, spec and `.env.example` | S7c |
| 1.6 | Remove `@nestjs/platform-express` and `@types/express`; add `dotenv` as a direct dependency | M6a |
| 1.7 | Turn on the three `tsconfig` flags that give no errors | M6c |

**Check:**

- The app is reachable through the machine's network address, not only `localhost`.
- `NODE_ENV=production` with `POSTGRES_SYNCHRONIZE=true` fails at startup.
- `/docs` gives `404` in production and `200` in development.
- `/health` gives `503` while the RBAC policy is unavailable.

**Changed from the proposal:** log sanitization is removed (S3 is not true); step 1.7 is added.

### Slice 2 – CSRF, proxy and rate limits

**Risk:** Low

| Step | Change | Source |
| --- | --- | --- |
| 2.1 | In `CsrfGuard.isSameOrigin`, compare `Origin` with the origin of `PUBLIC_API_BASE_URL` instead of `Host` | S1a, SEC-01 |
| 2.2 | Add a validated proxy setting (address, CIDR or hop count) and pass it to `trustProxy`. Default: trust nobody. Reject `true` | S2a, ARCH-01 |
| 2.3 | Skip the default throttler on `@LoginThrottle()` routes: `skipIf: isLoginThrottled` | AUTH-04, AUTH-06 |

**Check:**

- `http://` on the API's own host is rejected when the API is `https://`. The API's own origin and `TRUSTED_ORIGINS` still pass.
- `X-Forwarded-For` changes `req.ip` only when it comes from the trusted proxy.
- The 11th login within 10 s is not `429`; the 31st within a minute is.

**Watch out:**

- `createFastifyOptions()` runs before Nest creates `ConfigService`, so 2.2 needs its own way to read the validated value.
- After 2.1, `PUBLIC_API_BASE_URL` must match the address the browser really uses, in local `.env` files too.

**Changed from the proposal:** `Sec-Fetch-Site` (S1b), `jwt.decode` (S4b), `@ArrayMaxSize(64)` (S7d) and SVG hardening (S6) are removed.

### Slice 3 – Lock order and account states

**Risk:** Medium (raised from Low–Med: it changes locking in registration)

| Step | Change | Source |
| --- | --- | --- |
| 3.1 | Use one lock order everywhere: **policy → user → challenge**. In `applyConfirmation`, read the challenge without a lock, reject wrong or expired codes cheaply, then lock in order and check again | D2 |
| 3.2 | In registration `replaceChallenge`, lock user → challenge | D2 |
| 3.3 | Map database failures on `register`, `confirm` and `resend` to `503 service_unavailable` | M5a |
| 3.4 | Consume open `deletion_challenges` when an admin blocks a user, only in the `isBlocking` branch of `UsersService.updateProfileInTransaction` | D7a |
| 3.5 | Require `UserStatus.ACTIVE` for the bootstrap admin, with its own log reason | D7b, RBAC-03 |

**Check:**

- A test runs confirmation in parallel with a role change, a block and a deletion of the same user. None ends in `deadlock detected`.
- Two parallel confirmations with one code: exactly one succeeds.
- A wrong code still counts as an attempt and does not take the global policy lock.
- Deletion still records `job_exists` on its challenges.
- Bootstrap with a blocked user assigns no admin and logs why.

**Changed from the proposal:** the `uuid-ossp` migration (D4a) and the index (D5b) are removed, so **this slice has no migration**. Step 3.4 has a different place. Step 3.3 comes from Slice 6.

### Slice 4 – `/api` prefix and error contract

**Risk:** Medium. The URLs change, so every client must change too.

| Step | Change | Source |
| --- | --- | --- |
| 4.1 | `/convert` and `/convert/formats` → `/api/convert…` | CONV-02, CONV-04 |
| 4.2 | `/images/convert` and `/images/convert/formats` → `/api/images/convert…` | CONV-03, CONV-04 |
| 4.3 | `/transformations/history` → `/api/transformations/history` | CONV-05 |
| 4.4 | `/transformations/history/:itemId/download` → `/api/…` | CONV-07 |
| 4.5 | Return `bad_request` instead of `invalid_cursor` on transformation history. Keep the detailed reason in the audit log | SEC-02 |
| 4.6 | On history and download routes, move the path format check **after** authorization: a pipe instead of `@ParamFormat` | SEC-01, low priority |
| 4.7 | Update e2e tests, OpenAPI specs and Swagger text | – |

**Check:**

- Old paths give `404`, new paths work.
- A bad `itemId` gives `401` without a session, `403` without the right, and `400` only after both.
- `/users/*` routes keep the early check: theory 1.4–1.6 requires it.

**Watch out:**

- Change the controller paths. Don't use a global prefix: `/auth`, `/users` and `/admin/*` must stay as they are, including `/admin/users/{userId}/transformations/history*` (theory 2.3 §1.3.3, 2.4 §1.3.3).
- In 4.5 the audit interceptor detects a bad cursor by its error code, so it needs another signal. In 4.6 the audit interceptors start to see the format `400` and must log it correctly.

**Changed from the proposal:** 4.6 is reversed, and both `formats` routes are named.

### Slice 5 – Memory and shared storage

**Risk:** Medium–High. Do it as two PRs.

**5A – Memory (can start now)**

| Step | Change | Source |
| --- | --- | --- |
| 5.1 | Let `StorageAdapter.write` accept a stream with a known size; stream the file in `TransformationSaveWorker.store` | CONV-06 |
| 5.2 | Write CSV output row by row, and stop collecting CSV rows where the target format allows it | CONV-01 |
| 5.3 | Limit `TransformationRunner.waiting` with a config value; answer `503` when it is full | S5a |
| 5.4 | Set a configurable heap limit for the child process, chosen from measurements, with a clear error when it is reached | S5c |

**5B – Shared waiting area (ask the mentor first)**

| Step | Change | Source |
| --- | --- | --- |
| 5.5 | Replace the instance-local `TRANSFORMATION_SAVE_PENDING_DIR` with an area every instance can read | ARCH-01, CONV-06 |
| 5.6 | Claim rows in the save worker with `FOR UPDATE SKIP LOCKED` and a short lease, as `DeletionWorker` does | D3a |

**Check:**

- Saving a 50 MiB file doesn't grow the app's memory by 50 MiB.
- A cut-off stream never leaves a partial object marked as `available`.
- With a full queue, the next request gets `503` and leaves no temporary files.
- The largest valid file of each format still converts.
- Two app instances: a file accepted by one is saved by the other, exactly once.

**Watch out:**

- JSON, XML, YAML and image parsing in memory is a mentor question (CONV-01), so 5.2 covers only the CSV side.
- 5.5 is Note 4 in [`docs/plans/2.4_saving_transformation_results_to_storage.md`](docs/plans/2.4_saving_transformation_results_to_storage.md). One option is the same storage under a `pending/` prefix, but theory 2.4 also says the request must not wait for object storage.
- Commit the claim before the upload. Never hold a row lock during storage I/O.
- 5.6 needs a migration for the lease column.

**Changed from the proposal:** disconnect handling (S5b) and leases for the retention workers (D3b) are deferred.

### Slice 6 – Shared limiters and cleanup

**Risk:** Medium

| Step | Change | Source |
| --- | --- | --- |
| 6A | Keep limiter counters (throttlers and `LoginAttemptLimiter`) in a shared store. **Ask the mentor first:** this is an open question in [`docs/plans/1.2_authentication.md`](docs/plans/1.2_authentication.md) | ARCH-01 |
| 6B | Move the storage read of `findPhoto` into `UserPhotoService` and add `waitForStreamStart` | M4a |
| 6C | Optional: share the common parts of challenge services, cursor codecs and throttle guards | M1, M2 |

**Check:**

- Two instances share one limit.
- A photo whose storage fails before the first byte gives `503`, not a broken `200`.
- 6C changes no test expectation.

**Changed from the proposal:** the `503` mapping moved to Slice 3 and the easy `tsconfig` flags to Slice 1. 6B doesn't depend on the mentor and can be done at any time.

### Held for the mentor

These items are in no slice until the mentor answers. Details are in the [audit triage](audit-compliance.md#triage).

| Area | Items |
| --- | --- |
| Security | SEC-01 and SEC-03 (receipt routes), SEC-04, SEC-05 (`PATCH` and email change) |
| Authentication | AUTH-02, AUTH-03, AUTH-04 (`replaced` on resend) |
| Users | USER-01, USER-03, USER-05, USER-07 |
| Conversion | CONV-01 (JSON, XML, YAML, images in memory), CONV-05 (`snapshotAt`, global history), CONV-07 (`download_any`), CONV-08 |

One `[FIX]` item also waits: **SEC-05 on the deletion-challenge routes**. The audit says to decide it together with the other SEC-05 row, which is a mentor question.

---

## Detailed Stage 2 Findings

Findings with a clear one-line reason in the triage table are not repeated here.

### Security & Trust-Boundary Risks

#### S1 – CSRF origin check

**Verdict:** S1a `[FIX]`, S1b `[DEFER]`

- **Problem:** `isSameOrigin` compares only the host, so `http://api.example.com` counts as the same origin as `https://api.example.com`.
- **Why it is so:** a comment in the guard says TLS ends at the proxy, so the app doesn't see the real scheme.
- **Direction:** `PUBLIC_API_BASE_URL` already holds the public scheme and host. Comparing with it needs neither `Host` nor proxy headers.
- **Files:** `src/core/http/csrf.guard.ts`

#### S2 – Proxy and bind address

**Verdict:** `[FIX]`

- **Problem:** behind a balancer `req.ip` is the balancer's address, so all clients share one rate limit. The app also listens only on localhost.
- **Direction:** trust a named proxy only. With `trustProxy: true` any client could send a fake `X-Forwarded-For` and avoid the limits.
- **Files:** `src/main.ts`, `src/core/http/fastify-options.ts`, `src/core/config/config.validation.ts`

#### S3 – Secrets in the startup log

**Verdict:** `[SKIP_BY_DESIGN]`, not true

- **Test:** the app was started with fake secrets and four kinds of broken config. It exited with code 1 and printed only messages such as `"X" is required`. No fake secret appeared.

#### S5 – Transformation load

**Verdict:** S5a and S5c `[FIX]`, S5b `[DEFER]`

- **Problem:** two jobs run at once by default, and the rest wait in an unlimited array. Each waiting request also holds its uploaded file on disk.
- **Memory of one child process with a 10 MiB input:**

| Conversion | Peak memory | Time |
| --- | --: | --: |
| XML → JSON | 818 MB | 4.3 s |
| CSV → JSON | 996 MB | 11.6 s |
| JSON → YAML | 1,171 MB | 8.6 s |
| YAML → JSON | 3,232 MB | 26.0 s |

- **Trade-off:** a low heap limit protects the server but rejects valid YAML files that `task.md` allows. If about 3 GB per job is too much, a smaller YAML input limit is a mentor question.
- **Files:** `src/modules/transformations/transformation-runner.ts`

#### S6 – SVG safety

**Verdict:** `[SKIP_BY_DESIGN]`

- **Tests:** `u/**/rl(...)` and `@im/**/port` loaded nothing. `<set>` changed neither a color nor an image link. `<use>` trees above 500,000 references were rejected after 7–9 s with about 155 MB of memory.
- **Remaining cost:** a tree just below that limit with large shapes ran past 30 s. The runner stops such a job with `504`, as specified.
- **Files:** `src/modules/transformations/image/svg-safety.ts`

### Database, Transactions & Concurrency Risks

#### D2 – Deadlock on registration confirmation

**Verdict:** `[FIX]`

- **Problem:** two operations take the same locks in opposite order. Each waits for the other, and PostgreSQL cancels one of them.

| Operation | Lock order today |
| --- | --- |
| `applyConfirmation` | challenge → user → policy |
| Registration `replaceChallenge` | challenge → user |
| Role change by an admin | policy → user |
| Block or deletion by an admin | policy → user |
| `DeletionFinalizationService.anonymize` | policy → user → challenge |

- **Test:** the first order against the admin orders gave `ERROR: deadlock detected` in a throwaway database. It used simplified tables, not the running app, so Slice 3 needs a real test.
- **Direction:** policy → user → challenge everywhere. `applyLoginConfirmation` already shows the pattern: read without a lock, lock in order, check again.
- **Trade-off:** the policy lock is global. Take it only after the cheap checks pass, or wrong codes would slow down all role changes.
- **Files:** `src/modules/auth/auth.service.ts`, `src/modules/users/deletion-finalization.service.ts`

#### D3 – Workers on several instances

**Verdict:** D3a `[FIX]`, D3b `[DEFER]`

- **What works:** every update has a status condition, deletes can be repeated safely, and comments explain why no lock is held during storage I/O.
- **Problem:** with a shared waiting area, every instance would upload the same pending files on each run.
- **Files:** `src/modules/transformations/transformation-save.worker.ts`

#### D4 – Migrations and `synchronize`

**Verdict:** D4a `[SKIP_BY_DESIGN]`, D4b `[FIX]`

- **Test:** `npm run migration:run` on a new empty database applied all 16 migrations.
- **Why it looked broken:** `test/test-database.ts` creates `uuid-ossp` by hand, but only because that connection loads no entities.
- **Files:** `src/core/config/config.validation.ts`

#### D7 – Account state gaps

**Verdict:** `[FIX]`

- **Block:** the login and email-change challenges are consumed, the deletion challenge is not. Confirming it needs an active session, so the only risk is a block and unblock within 10 minutes.
- **Why not in `consumeChallengesOfInactiveUser`:** `DeletionAcceptanceService.accept` calls it and then marks deletion challenges as `job_exists` (theory 1.6 §1.3.2). An earlier `user_inactive` would hide that reason.
- **Bootstrap:** `existsBy({ id })` doesn't check the status, so RBAC can start without a working administrator.
- **Files:** `src/modules/users/users.service.ts`, `src/modules/rbac/rbac-bootstrap.service.ts`

### Code Smells & Maintainability Debt

#### M1, M2, M3 – Duplication and large classes

**Verdict:** `[DEFER]`

- **Facts:** code lines without comments and blanks are about 915 in `AuthService`, 558 in `UsersController`, 473 in `SelfDeletionService` and 390 in `UsersService`.
- **Why later:** Slices 3–5 and the mentor's answers will change the same files. Restructuring first would mean doing it twice.

#### M4 – Module borders

**Verdict:** M4a `[FIX]`, M4b and M4c `[DEFER]`

- **Problem in `findPhoto`:** the status `200` is sent before the first byte arrives from storage, so a storage error can no longer become `503`. `TransformationDownloadService` already handles this with `waitForStreamStart`.
- **Files:** `src/modules/users/users.controller.ts`, `src/modules/users/user-photo.service.ts`

#### M5 – Registration errors

**Verdict:** M5a `[FIX]`, M5b `[SKIP_BY_DESIGN]`

- **Problem:** a lost database connection during registration reaches `AllExceptionsFilter` as an unknown error and becomes `500`.
- **Direction:** map only failures of the database itself. Unique-email conflicts and real bugs must keep their current results.
- **Files:** `src/modules/auth/auth.service.ts`

---

## How it was checked

| Check | How | Result |
| --- | --- | --- |
| Startup log | Real `src/main.ts`, fake secrets, 4 broken configs | No secret printed |
| Fresh migrations | `npm run migration:run` on a new empty database | 16 of 16 applied |
| Deadlock | Two parallel SQL sessions on simplified tables | Deadlock reproduced |
| SVG | Test files rendered with the installed `sharp` | No bypass |
| Child memory | 10 MiB inputs, V8 heap limit of about 4 GB | See the S5 table |
| `tsconfig` flags | `tsc` with each flag turned on | 0 errors for three flags, 236 for `strict` |

Everything else was checked by reading the code and the course documents. Lint, tests and build were not run, because no code changed. The throwaway databases were deleted.

## Next step

Approve this plan, or change it, before Slice 1 starts.
