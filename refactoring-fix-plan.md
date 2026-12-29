# Refactoring Fix Plan

The work from [`refactor-plan.md`](refactor-plan.md) that [`audit-fixes-plan.md`](audit-fixes-plan.md) does **not** cover, split into tasks that fit into separate conversations. Start it after the audit list is finished.

## Sessions

| Session | Tasks | Size | Done |
| :-: | --- | --- | :-: |
| 1 | R1, R2, R3 | S + S + S | [x] |
| 2 | R4, R5 | L + S | [x] |
| 3 | R6, R7 | M + S | [x] |
| 4 | R8 | M | [x] |
| 5 (optional) | R9 | L | [ ] |

To start a session, write: **"Do session 1 from `refactoring-fix-plan.md`"**.

The [rules for every session](audit-fixes-plan.md#rules-for-every-session) are the same as in the audit list. Tick the task and the session in this file.

---

## Tasks

### [x] R1. Listen address (S)

**Source:** S2b, step 1.1

**Change:** a `HOST` setting for `app.listen` in `src/main.ts`. Default `localhost`; a container or server sets `0.0.0.0`.

**Why not a fixed `0.0.0.0`:** it would open the local app to everyone on the same network.

**Check:** with `HOST=0.0.0.0` the app answers on the machine's network address; without it, only on `localhost`.

### [x] R2. Safer config (S)

**Source:** D4b and S7c, steps 1.2 and 1.5

**Change:**

- Reject `POSTGRES_SYNCHRONIZE=true` when `NODE_ENV=production`. Use the same `.when('NODE_ENV', …)` pattern as `STORAGE_DRIVER` in `config.validation.ts`.
- Remove `COOKIE_SECRET`: `main.ts`, config types, validation, its spec, `.env.example`. The app signs no cookies.

**Check:** production with `POSTGRES_SYNCHRONIZE=true` fails at startup. Login and logout e2e pass.

### [x] R3. Dependencies and TypeScript flags (S)

**Source:** M6a and M6c, steps 1.6 and 1.7

**Change:**

- Remove `@nestjs/platform-express` and `@types/express`. Add `dotenv` as a direct dependency.
- Turn on `noImplicitAny`, `strictBindCallApply` and `noFallthroughCasesInSwitch`.

**Keep:** `@fastify/static`, because Swagger UI needs it. Full `strict` is not part of this task (236 errors).

**Watch out:** unit specs call `createNestApplication()` without an adapter, which loads the Express platform by default. Check this first: if they need it, move the package to `devDependencies` instead of removing it.

**Check:** `tsc`, unit tests and the build pass after a clean `npm ci`.

### [x] R4. One lock order in registration (L)

**Source:** D2, steps 3.1 and 3.2

**Problem:** `applyConfirmation` in `auth.service.ts` locks challenge → user → policy. Admin role changes, blocks and deletions lock policy → user. Two such requests for one user can deadlock. Checked in the code: the role change does lock the user row (`pessimistic_read` in `rbac-user-roles.service.ts`).

**Change:**

- Use **policy → user → challenge** everywhere. In `applyConfirmation`, read the challenge without a lock and reject wrong or expired codes cheaply. Then lock in order and check again. `applyLoginConfirmation` shows the pattern.
- In `replaceChallenge`, lock user → challenge.
- Correct the comment on `findByIdForUpdate` in `users.service.ts`: it says this deadlock can't happen.

**Watch out:**

- A wrong code must still count as an attempt, also for parallel requests, and must not take the global policy lock.
- Do it after A9 of the audit list, which changes how the registration attempt is found.

**Check:** an e2e test runs a confirmation in parallel with a role change, a block and a deletion of the same user, without `deadlock detected`. Two parallel confirmations: exactly one succeeds.

### [x] R5. Block consumes the deletion challenge (S)

**Source:** D7a, step 3.4

**Change:** when an admin blocks a user, mark open `deletion_challenges` as `user_inactive`. Do it only in the `isBlocking` branch of `UsersService.updateProfileInTransaction`.

**Watch out:** don't put it into `consumeChallengesOfInactiveUser`. Account deletion calls that method too and needs the reason `job_exists` (theory 1.6 §1.3.2).

**Check:** block, unblock, then the old deletion code no longer works. Deletion still records `job_exists`.

### [x] R6. `503` when the database is down during registration (M)

**Source:** M5a, step 3.3

**Change:** `register`, `confirm` and `resend` answer `503 service_unavailable` on a database failure. Today it is `500`. `AuthService.login` shows the pattern.

**Watch out:** map only failures of the database itself. A taken email stays `409`, and a bug stays `500`.

### [x] R7. Photo stream errors (S)

**Source:** M4a, step 6B

**Change:** move the storage read of `UsersController.findPhoto` into `UserPhotoService`, and wait for the first byte with `waitForStreamStart`, as `TransformationDownloadService` does.

**Check:** a photo whose storage fails before the first byte gives `503`, not a broken `200`.

### [x] R8. Limits of the transformation runner (M)

**Source:** S5a and S5c, steps 5.3 and 5.4

**Change:**

- Limit the number of waiting jobs in `TransformationRunner` with a config value. When it is full, answer `503`.
- Set a configurable heap limit for the child process, with a clear error when it is reached.

**Watch out:** measure first. A 10 MiB YAML file used about 3.2 GB, so a low limit rejects valid files. Don't invent a smaller YAML limit; that is a question for the mentor. Do it after A7 of the audit list, which lowers memory for CSV.

**Check:** a request over the queue limit gets `503` and leaves no temporary files. The largest valid file of each format still converts.

### [ ] R9. Shared code (L, optional)

**Source:** M1 and M2, step 6C

**Change:** share the common parts of the cursor codecs and throttle guards. Then look at the challenge services, whose rules differ.

**Advice:** skip it unless there is time left. It changes no behavior, and the risk is higher than the gain. No test expectation may change.

---

## Covered by the audit list

| Step in `refactor-plan.md` | Task |
| --- | --- |
| 1.3 `/docs`, 1.4 health, 2.1 CSRF | A3 |
| 2.2 proxy, 2.3 login limit, 3.5 bootstrap admin | A4 |
| 4.1–4.4 `/api` prefix, 4.7 its tests and docs | A1 |
| 4.5 cursor code, 4.6 order of checks | A2 |
| 5.1 streaming to storage, 5.5 waiting copies | A8 |
| 5.2 CSV | A7 |
| 6A shared limiters | A5, A6 |

Step 5.6 (`SKIP LOCKED` in the save worker) is dropped: after A8 every instance saves only its own files, so two instances never take the same one.

## Log

- 2026-12-28: plan written, nothing started.
- 2026-12-29: session 1 (R1, R2, R3) done: `HOST` (default `localhost`), checked with the running app on the network address; production refuses `POSTGRES_SYNCHRONIZE=true`; `COOKIE_SECRET` is gone (a leftover line in `.env` is harmless); three TypeScript flags on. `dotenv` was already a dependency. `platform-express` is now a dev dependency, because 11 specs need it; `npm ci --omit=dev` still installs it as an optional peer of `@nestjs/core`. Added `@types/pg`, which `noImplicitAny` needs.
- 2026-12-29: session 2 (R4, R5) done: registration locks policy → user → challenge; `test/registration-concurrency.e2e-spec.ts` was written first and gave `40P01 deadlock detected` on the old code. A wrong code locks only its attempt. Not in the plan: `registerActive` (registration without confirmation) had the same problem with a block that also sets the same email; it now takes the policy lock first. A block closes an open deletion challenge as `user_inactive`; an accepted deletion still writes `job_exists`. A pending user can't be blocked (`409`), but the request still takes the locks.
- 2026-12-29: session 3 (R6, R7) done: `isDatabaseUnavailable` in `src/core/database/pg-errors.ts` decides what is an outage (`503`); a taken email stays `409` and a bug, a deadlock or a cancelled query stays `500`. `AuthService.login` is broader (every non-HTTP error is `503`) and was left as it is. The photo is opened in `UserPhotoService.open`; a stream that failed before the first byte gave `500` in the test, not a broken `200`. Not tested: a connection lost exactly during `COMMIT`.
- 2026-12-29: session 4 (R8) done: at most `TRANSFORMATION_MAX_WAITING=10` jobs wait, the next one gets `503`; `TRANSFORMATION_WORKER_MAX_HEAP_MB=4096` limits one process, and a file that reaches it gets `413 payload_too_large`. Another crash stays `500`.
  - Measured on Node 26, 16 GB, one conversion at a time, 10 MiB input ("heap" is the smallest value tried that worked, "RSS" is the peak of the whole process without a limit):

    | Input | Target | Time | Heap | RSS |
    | --- | --- | --- | --- | --- |
    | YAML, nested lists (`- -`), the heaviest | JSON | 24–26 s | 3840 MiB (3584: too slow, `504`) | 3947 MiB |
    | YAML, `- a: 1` per line | XML | 26–29 s | 3072 MiB | 3598 MiB |
    | YAML, ordinary records | JSON | 7 s | – | 972 MiB |
    | CSV, 5 short columns | YAML | 28–29 s | 4096 MiB (1536: too slow, `504`; nothing between was tried) | 1734 MiB |
    | CSV, ordinary records | JSON | 1.6 s | – | 97 MiB |
    | JSON, a list of `{}` | YAML | 8–10 s | 1024 MiB | 1341 MiB |
    | XML, small nested elements | YAML | 10–11 s | 768 MiB | 1203 MiB |
    | SVG, about 350,000 shapes | PNG | 11 s | 1024 MiB | 1808 MiB |
    | PNG 9.9 MiB | JPEG | 0.4 s | 64 MiB | 120 MiB |
    | JPEG 7.1 MiB, 4096 × 4096 | PNG | 1.5 s | 64 MiB | 166 MiB |

  - All these files convert with the defaults. Some unusual 10 MiB files already ran into the 30 s limit (`504`) before this change: YAML with `[a,a,…]` lists or very many different keys, and CSV → YAML with 1 or 2 tiny columns. On a slower server more of the heavy files will. The large-file check was run by hand; it is too slow for the test suite.
  - The heap limit doesn't cover buffers or the memory of `sharp`: one invalid SVG used 2.7 GiB in total.
