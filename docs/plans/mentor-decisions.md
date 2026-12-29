# Decisions to Confirm with the Mentor

`docs/task.md` and `docs/theory/` sometimes ask for different things. This list says what we chose and why. It comes from the [compliance audit](../../audit-compliance.md); the item ids (like AUTH-02) are explained there.

**Our rule:** if both documents can be met at once, we do that. If they exclude each other, we keep the theory's version, because it has the full contract, unless `task.md` is simple to follow.

Smaller open questions are in the "Notes" of each plan in this folder.

## 1. We changed the code to follow `task.md`

**Registration answer: 7 fields** (AUTH-02, USER-01)

- **Documents:** `task.md` wants the 7-field Safe Profile after registration. Theory 1.0 wants only `id`, `email` and `status`.
- **We did:** 7 fields, in the `201` of register and the `200` of confirm.
- **Why:** the theory's 3 fields are inside the 7, and a client gets the same user object everywhere.
- **Ask:** is it fine to return more than theory 1.0 lists?

**Registration link: `attemptId.secret`** (AUTH-03)

- **Documents:** `task.md` wants `attemptId.secret`. Theory 1.0 says the id is not part of the token and the attempt is found by the token's HMAC.
- **We did:** `attemptId.secret`. This goes against theory 1.0.
- **Why:** the login link already works this way in both documents, so there is one format and one way to check it. The id is not secret; the 32 random bytes are.
- **Ask:** can we leave theory 1.0 here?

**`Idempotency-Key` is optional when an admin deletes a user** (USER-05)

- **Documents:** in `task.md` the key is optional and the server can create the `jobId`. In theory 1.6 the client must send it.
- **We did:** optional on `DELETE /users/{userId}`, still required on `deletion-confirm`.
- **Why:** an admin keeps the session and can repeat the request; a user has only one deletion job, so a repeat finds it. A user who deletes themselves loses the session, so they must know the `jobId` before the request.
- **Ask:** is this split fine?

**Filters in the user list** (USER-07)

- **Documents:** `task.md` wants `created_after`, `created_before` and a substring `search` over email and name. Theory 1.7 has only `searchBy` + `q` (the start of one field), with no date filters and no substring search. Any other parameter is `400` there.
- **We did:** both. `search` together with `searchBy` or `q` is `400`.
- **Why:** the theory's contract still works, and a `pg_trgm` index makes the substring search fast.
- **Ask:** is it fine to accept parameters that theory 1.7 rejects?

## 2. We kept the theory's version

**Receipt routes** (SEC-01, SEC-03)

- **Documents:** in `task.md` only `@Public()` opens a route without a session. Theory 1.3 and 1.6 add a third kind: a secret header (`Deletion-Receipt` or `Idempotency-Key`).
- **We did:** receipt routes for the deletion status and for repeating `deletion-confirm`.
- **Why:** after the deletion starts, the user is `deleting` and has no session. Without the receipt they could not see the result.
- **Ask:** is the receipt an allowed exception to "exclusively `@Public()`"?

**`409` for a taken email** (SEC-04)

- **Documents:** `task.md` forbids showing that an email exists, but also lists "duplicate email" as `409`. Theory 1.0 uses `409` by default and allows a neutral answer.
- **We did:** `409`. The resend route also answers differently for a pending email.
- **Why:** both documents list this `409`. Login stays neutral.
- **Ask:** is `409` right, or do you want the neutral answer?

**`400` for unknown fields on `PATCH` and email change** (SEC-05)

- **Documents:** `task.md` says to remove unknown fields. Theory 1.5 says to answer `400`.
- **We did:** `400` on these routes. All other routes remove unknown fields.
- **Why:** with `PATCH`, a typo like `displayNmae` would answer `200` and change nothing.
- **Ask:** is the difference between routes fine?

**A separate HMAC key for registration** (AUTH-03)

- **Documents:** `task.md` names one key, `LOGIN_CHALLENGE_HMAC_KEY`, for all codes. Theory 1.5 says registration and login keys are not combined.
- **We did:** one key per purpose.
- **Why:** if one key leaks, the other codes stay safe.
- **Ask:** are separate keys fine, though `task.md` names only one?

**Login resend without `replaced`** (AUTH-04)

- **Documents:** `task.md` has the reason `replaced` for a secret replaced by a resend. Theory 1.2 says to put a new secret into the same attempt.
- **We did:** the same row gets a new `secret_hash`, and `attemptId` stays the same. `replaced` is used when a new login replaces the attempt.
- **Why:** the old code stops working either way.
- **Ask:** must every resend leave a `replaced` row?

**Changing an email** (USER-03)

- **Documents:** in `task.md`, `PATCH /users/{userId}` with an email starts a confirmation. In theory 1.5 a user calls separate `email-change` routes, and an admin changes the email directly.
- **We did:** the theory's version. An `email` in `PATCH` is `403` for anyone without `users@update_any`.
- **Why:** theory describes every step and error; `task.md` has one sentence.
- **Ask:** may an admin change an email without a confirmation?

**Deleting your own account** (USER-05)

- **Documents:** in `task.md` a user calls `DELETE /users/{userId}` and gets `status: "deleting"`. In theory 1.6 a user must confirm by email, and the `202` has the job's status and `statusUrl`.
- **We did:** the theory's version. `DELETE` on your own id is `403 self_confirmation_required`.
- **Why:** a stolen session alone can't delete the account. The job's status also says when the deletion failed.
- **Ask:** are the email step and the other `202` body fine?

**Files in memory** (CONV-01)

- **Documents:** `task.md` wants strict streaming. Theory 2.0 and 2.1 say that some libraries need the whole document and the size limit protects the server.
- **We did:** CSV → JSON is streamed, and CSV output is written row by row. JSON, XML, YAML and images are held in memory, up to 10 MiB of input by default, in a separate process.
- **Why:** their libraries work on the whole document.
- **Ask:** is this enough, or do you expect streaming parsers for JSON and XML too?

**`snapshotAt` and the global history** (CONV-05)

- **Documents:** `task.md` lists a `snapshotAt` parameter and lets `history_any` show everyone's history. Theory 2.3 has neither: an admin reads the history of one user.
- **We did:** the server sets `snapshotAt` and keeps it in the signed cursor. The admin route is `/admin/users/{userId}/transformations/history`.
- **Why:** the pages stay stable, and a client can't send a wrong time.
- **Ask:** do you expect one history of all users?

**Downloading another user's file** (CONV-07)

- **Documents:** in `task.md`, `download_any` works on the normal download route. Theory 2.4 has a separate admin route.
- **We did:** the admin route. On the normal route another user's file is `404`.
- **Why:** `404` does not tell that the file exists.
- **Ask:** is the separate route enough?

**History rows are deleted after 90 days** (CONV-08)

- **Documents:** `task.md` deletes the file and updates the row's status. Theory 2.3 deletes the row too.
- **We did:** the row is deleted 90 days after the transformation, its file first.
- **Why:** theory 2.3 requires it. Both periods are settings, so the rows can be kept longer than the files.
- **Ask:** must the rows stay after 90 days?

## 3. Small things only theory asks for

`task.md` says nothing about them or can be read both ways. We follow theory; one "yes" is enough for all.

- **Extra error codes** (SEC-02): `invalid_cursor` on the user list, `self_confirmation_required`, `file_not_ready`. A bad cursor on the transformation history is the usual `bad_request`, because theory 2.3 names no code.
- **Early `400`** (SEC-01): on `/users/*` the id format is checked before the session. On the history routes the order is `401`, `403`, `400`.
- **Extra keys and settings** (ARCH-03): theory asks for its own key for each purpose.
- **`SameSite=None`** (AUTH-06): possible by a setting, for a frontend on another site. The default is `Strict`.
- **`user` role** (RBAC-03): it also gets `convert`, `history` and `download` for its own transformations.
- **`photoUrl`** (USER-01): a full URL built from `PUBLIC_API_BASE_URL`, not only the path.
- **`snapshotAt` in the user list** (USER-07): a client that sends it gets `400`. `task.md` says "accepts or generates", and the server generates it.

## 4. Our own choices

Neither document gives these details.

| Choice | Why | Ask |
| --- | --- | --- |
| `created_after` is inclusive, `created_before` is exclusive | Two neighbouring periods share a border with no gap and no overlap | Is this what the names should mean? |
| `search` needs at least 3 characters | The index works on groups of 3 characters. The theory's prefix search has the same minimum | Is `400` for a shorter text fine? |
| The first admin must be `active`, or the setup of roles is skipped with a warning | A blocked or pending admin can't log in, and the setup runs only once | Is skipping right, or should the app stop? |
| `TRUST_PROXY`: nobody by default, otherwise a list of proxy addresses. `true` and a number of proxies are refused | With `true` or a number, a client that reaches the app directly could fake its IP and avoid the limits. Fastify ignores a number for the same reason | – |
| All rate limits are in PostgreSQL. If it is down, requests are counted in memory, but login answers `503` | `/health` must still answer `503`. Guessing passwords without a common limit must not be possible | Is the memory fallback fine? |
| Login and refresh have only their own limit, 30 per minute | The global limit of 10 per 10 seconds would refuse the 11th quick login | – |
| `/docs` does not exist in production | A map of all routes helps an attacker | Should it be there for logged-in admins? |
| The CSRF check compares `Origin` with `PUBLIC_API_BASE_URL`, not with the `Host` header | Behind a proxy the app sees `http`. With `Host`, an `http://` page on the same host would pass | – |
| A file waiting to be saved stays on the disk of the instance that made it | The answer doesn't wait for storage, and no shared disk is needed. If the disk is lost, the row becomes `error` after 24 hours | Is losing such a file acceptable? |
| One conversion may use 4 GiB of JavaScript memory (heap). A file that needs more gets `413` | The heaviest valid 10 MiB YAML files needed about 3.8 GiB. A lower limit would refuse them, and no limit would put the whole server at risk. We did not invent a smaller size limit for YAML | Should YAML have a smaller size limit than 10 MiB? Is `413` the right answer here? |
| At most 10 conversions wait for a free process. The next one gets `503` at once | The 30 seconds include the waiting, so a long line would only end in `504`. Each waiting file also takes disk space | Is `503` fine, or should it be `429`? |
| Blocking a user also closes an open account-deletion code | Without it, a code sent before the block works again after an unblock. Theory 1.5 names only the login and email-change codes | Is this fine? |
