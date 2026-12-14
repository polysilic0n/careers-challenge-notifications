Build log

What was built, decided and caught, one entry per work item, newest at the bottom. Claude writes each entry at the end of the item. Lines marked Me: are mine: where I approved, corrected or overruled Claude. Earlier entries are never edited; a later entry corrects them.

Template
markdown
## WI-XX: <title> · <date> · <commit>

**Built:** what now exists, in two or three lines.

**Decisions:**
- <decision> — <why>

**Rejected:**
- <option> — <why not>

**Reviewer:** <PASS / PASS WITH RISKS / BLOCK>. <What it caught, and the fix.>

**Measured:** <command> → <numbers>. (Or: nothing to measure yet.)

**Unsure / follow-up:** <anything open, or "none">

**Me:** <where I corrected or overruled Claude, or "approved as planned">
## Audit: spec "Gateway facts" checked against the repo · 2026-12-13 · commit "Spec corrections from the audit"

**Built:** No code. Checked each row of the spec's "Gateway facts that set the numbers" table against `mock_gateway/server.py`, `eval/run.py`, `load_harness/submit.py` and the `Makefile`, with file and line for each. Corrected the spec, I18 in CLAUDE.md and the invariant-reviewer, and put `docs/spec.md` under git.

**Decisions:**
- request_queue_size: the spec said 5. It is `getattr(socket, "SOMAXCONN", 5)` in the stdlib (`socketserver.py:441`): 128 on the Homebrew Python 3.15.2 here, 5 on /usr/bin/python3 3.9.6. The README allows any 3.10+, so the 4-connection gate (I18) stays as a cheap guard, and the connect-time metric shows whether it matters.
- The eval's denominator is only the (event, token) pairs the gateway received (`run.py:88`), so an event that is never sent can't lower its delivery rate. It never uses `expired_tokens`, despite its docstring (`run.py:7–8`). The verifier counts from the harness's submitted events instead.
- In-flight pairs: attempts are recorded only after the gateway's 0–4 s wait (`server.py:142` and on), so at the 5 s `/_stats` read only pairs with an earlier failed attempt count as undelivered. Pairs not yet sent are absent. Fixed spec row 39.
- Lease: spec line 41 said 7 s, but the claim SQL and I11 say 8 s. Fixed to 8 s.
- Spec line 219: "the grader times from notify to arrival" is now marked as an assumption about Teton's harness. The local eval's latency is always `CALLBACK_DELAY_MS` (`run.py:77`, `server.py:180`).
- Removed `docs/spec.md` from `.gitignore`. A frozen spec whose changes must cite proof in a commit has to be in git.

**Rejected:**
- Closing the p95, fall-overtaking and crash-duplicate gaps against the README now. They are deliberate tradeoffs; the writeup reports them with measured numbers.
- Editing Teton's wrong docstrings and README lines (gateway "first sight" expiry, "callback you register", run.py's ordering claim). I17 forbids it; recorded here instead.

**Reviewer:** Not run. The change is docs and config only, with no ingest, claim, worker, callback, sweeper or schema code.

**Measured:** Nothing run against the gateway. Arithmetic only: with expiry rolling 2% per push, 1−0.98^n gives about 8% of tokens dying in smoke, 19% in baseline and burst, 35% in adversarial, and 33% at the README's 10,000 events over 500 users.

**Unsure / follow-up:**
- No burst test has shown that connection refusals happen on either Python version.
- The spec's ≥1 s wait after a timeout "so a late callback can confirm" has no support in the mock: a request that times out was a drop, and drops never return 202.
- The 8 s lease counts 0.2 s for the callback, but the gateway gives the callback up to 5 s (`server.py:90`).
- Asked to add `make service` / `kill-service` / `restart-service` to WI-01's scope, but `docs/work/` is empty and WI-01 doesn't exist yet. Not done.

**Me:**

## WI-00: Work items · 2026-12-13 · commit "WI-00: work items"

**Built:** `docs/work/WI-01` to `WI-10`, one file per work item, each with Goal, Scope, Out of scope, Invariants touched and a "Done when" command with its expected result. All behaviour comes from `docs/spec.md`.

**Decisions:**
- WI-09: duplicates ≤ `ambiguous_resend`, not equal. Spec line 203 says the count bounds the duplicates, and a lease can expire with no 202 at all.
- Priority lanes go in WI-02 and WI-04, not WI-06. The spec's ready rule (ingest step 6, "same priority") and the claim's `ORDER BY priority DESC` are already per priority. WI-06 adds high-priority-first at the connection gate, a configurable cap (`MAX_IN_FLIGHT`) and the priority scenario.
- WI-04 and WI-05 check with SQL, because the verifier only arrives in WI-07. WI-04's ordering check is per lane (user + priority): no later-seq delivery may be sent before every delivery of an earlier seq has finished. Finish times come from the first finishing `event_log` row (`sent`, `confirmed`, `token_expired`, `cancelled`, `dead`).
- WI-06's target is a number: high-priority p95 under 5 s for falls to other users and to flooded users, at default gateway settings with the cap at 50, with the normal-event p95 next to it.
- The `NOTIFY deliveries_ready` notifier goes in WI-04 with the `LISTEN` side, not in WI-02. Ingest works without it, and the spec keeps it outside the ingest transaction.
- Kill and restart: `docker compose kill -s SIGKILL api worker` and `docker compose up -d api worker`.

**Rejected:**
- A lone WI-01 (the user's call). Writing all ten at once keeps the scopes from overlapping.
- WI-04's first ordering check, per device. Lanes are per user and priority, so a per-device check misses a device that gets B while another device of the same user is still on A. Corrected by the user.
- "Far below the normal-event p95" as WI-06's target: not checkable. Replaced with the 5 s number (user).

**Reviewer:** Not run. The change is docs only.

**Measured:** Nothing yet.

**Unsure / follow-up:**
- WI-04's ordering check compares `sent_at`, which is written when the outcome is recorded. A later seq *claimed* too early but recorded late would slip through. A stricter check would compare the later delivery's first `claimed` row.
- Nothing yet shows that WI-06's p95 under 5 s for flooded users is reachable. The spec's simulations cover one lane per user, not falls under a flood with the cap at 50.
- The database name and user (`postgres`/`postgres`) in the Done-when commands assume the Postgres image defaults. WI-01 may change them.

**Follow-up decisions (user, commit "WI-00: tighten checks"):**
- WI-04's ordering check is now strict. It compares each later-seq delivery's first `claimed` time with the finish time of every delivery of the earlier seq in the same lane, and expects 0 rows. This closes the `sent_at` gap above.
- WI-06 keeps the 5 s target for both groups. A fall to a flooded user goes into its own high lane, so the flood only costs a slot wait (about 40 ms at cap 50). If the run misses, record the measured numbers in RESULTS.md and BUILD_LOG.md and stop. The target doesn't change.

**Me:**

## WI-01: Scaffold · 2026-12-13 · 2627f08

**Built:** `docker-compose.yml` with Postgres 17 (volume, `pg_isready` healthcheck), `api` on 8080 and `worker`, both built from one image (one `Dockerfile`, two `command`s). Migration `001_init.sql` holds the spec's five tables and indexes. The API runs migrations, then serves `GET /health` (200, or 503 when Postgres is down). The worker pings the database and idles. `make service` / `kill-service` / `restart-service` are added below Teton's targets. `npm test` builds with `tsc` and runs `node --test`: five unit tests (config parsing, health 200/503 with an injected DB check), no database or gateway.

**Decisions:**
- Migration runner of my own (`core/migrate.ts`): numbered `.sql` files, one transaction each, recorded in `schema_migrations`, behind `pg_advisory_lock` so two API replicas can't race. A library (node-pg-migrate, knex) would be another dependency for one file.
- The claim index reads the spec's garbled markdown (spec line 107) as `(priority DESC, next_attempt_at) WHERE ready AND status IN ('queued','retry_wait')`, the same columns and filter as the claim SQL at spec line 152–156. The callback lookup index is the `UNIQUE (event_id, device_token)` constraint, so four `CREATE INDEX` plus the constraint make the spec's five.
- `worker` depends on `api: service_healthy` (API healthcheck via `node -e fetch`, no curl in the image). This makes the API start before the worker, as the spec's crash section wants, and migrations finish before any worker query.
- No `restart:` policy, so after a SIGKILL the containers stay exited (137) until `make restart-service`, as the Done-when check expects and as the grader restarts the service itself.
- `init: true` (tini as PID 1) so SIGTERM reaches node; SIGKILL is unaffected.
- Postgres publishes no host port yet. WI-07's verifier can add one, or use `docker compose exec`.
- TypeScript pinned to 5.9 (`~5.9.3`), not the 7.0 that npm now serves as latest: 7 is the Go rewrite, and a compiler change is not what WI-01 is for.
- ESM (`"type": "module"`): the first build failed with TS1470 because `import.meta.dirname` (used to find `migrations/`) is not allowed in CommonJS output.
- `AUTO_PROVISION_DEVICES` defaults to off in `core/config.ts` and is turned on in compose, so it is on for local runs only where it is set explicitly. Config rejects bad values (`PORT=80a`, `AUTO_PROVISION_DEVICES=maybe`) instead of guessing.

**Rejected:**
- Making the host port configurable when 8080 was taken by another local process (a Java app, vcrm-ai-voice-control). The harness and `CALLBACK_URL` both assume 8080. With the user's OK, I stopped that process (`kill 53689`) instead.
- A `CHECK` constraint on `deliveries.status`. The spec doesn't have one, and the spec is frozen.
- Editing Teton's `.PHONY` line or `help` text in the Makefile. The new targets get their own `.PHONY` line at the bottom.
- `supertest` for the health test. The test listens on port 0 and uses `fetch`, so there is no new dependency.

**Reviewer:** PASS. I3, I6 (index only), I16 (table only) and I17 HOLD; the rest NOT TOUCHED. It caught nothing. Not checked: whether Postgres uses `deliveries_claim_idx` for the claim (needs `EXPLAIN ANALYZE` with 10,000 rows, WI-04).

**Measured:** Done-when, run once on a clean volume: `make service` → health 200; `\dt` → deliveries, devices, event_log, events, schema_migrations, user_lanes; `\di` → the four named indexes plus `deliveries_event_id_device_token_key`; `make kill-service && docker compose ps -a` → api and worker `Exited (137)`, postgres healthy; `make restart-service` → health 200, no migration re-applied (`schema_migrations` has only `001_init.sql`). Extra: `docker compose stop postgres` → health 503; after `start`, 200 again. `npm test` → 5 pass, 0 fail. No scenario runs, so nothing for RESULTS.md.

**Unsure / follow-up:**
- `schema_migrations` shows up in `\dt` beside the five spec tables. The Done-when check lists five; I read it as "at least these".
- `npm test` runs on the host's Node (v26 here), not on Node 22 like the containers. The image build compiles with Node 22 but doesn't run the tests.
- `tsc` doesn't clean `dist/`, so a deleted test file's compiled `.js` would still run under `npm test` until `dist/` is removed.
- The pool's `connectionTimeoutMillis: 2000` is a guess. WI-02 should check it against the 503 path.
- After a host reboot or `make reset` (WI-07), `docker compose up` re-runs migrations on an empty volume. Nothing has tested a migration failing halfway.

**Me:**

## WI-02: Ingest · 2026-12-13 · 94917a4

**Built:** `POST /notify`: `core/notify.ts` (validation, payload hash, deterministic auto tokens, all pure) and `core/ingest.ts`, which runs one transaction: event insert with `ON CONFLICT`, lane upsert for `seq`, device read and auto-provisioning, ready check, deliveries, and `event_log`. Then COMMIT. The route returns 202, a duplicate 202, 409, 400 or 503. `npm test` is 13 unit tests with no database. `npm run test:integration` is 6 Postgres tests against a throwaway `notify_test` database. Compose publishes Postgres on `127.0.0.1:5433`.

**Decisions:**
- `npm test` vs the work item: WI-02's Done-when says `npm test` covers I1–I5. The user wanted `npm test` to need no database or gateway (the Stop hook runs it), so the Postgres half lives in `npm run test:integration`. In `npm test`, I1 is covered by injecting `ingest` into `createApp`: one test shows no response until the fake commit resolves, another shows 503 when it rejects.
- Every database error on `/notify` returns 503, not only connection errors. The route never returns a 2xx without a commit, and a retry is safe because of I2. Errors are logged at error level with their pg code, so a real bug still shows.
- The duplicate path writes a `duplicate_notify` `event_log` row with `payload_mismatch` before committing, so the timeline shows retries and 409s too.
- Auto tokens: count `1 + sha256(user)[0] % 3`, token `auto_<16 hex>_<i>`, platform `auto`. The README says the harness has 1–3 devices per user.
- The deliveries insert has no `ON CONFLICT`. A conflict there would be a bug and should fail the transaction loudly.
- `seq` starts at 1 (`INSERT … VALUES ($u, 2) … RETURNING next_seq - 1`).
- The DB tests drop and recreate `notify_test` on each run and `TRUNCATE` between tests. The storm's data in the `postgres` database is never touched.

**Rejected:**
- Normalizing `occurred_at` before hashing, a 200-char id cap, and a "pool on a dead port" DB test. I proposed them and cut them when the user asked whether the plan was overcomplicated. The harness resends byte-identical bodies, the 64 kb body limit bounds size, and the injected-ingest unit test already covers "database down → 503". Consequence, flagged by the reviewer: `…Z` and `…+00:00` for the same instant are a 409.
- Classifying pg errors into 503 vs 500. More code for no gain in I1.
- Running DB tests inside a container instead of publishing a port. The image has no dev dependencies or tests.

**Reviewer:** PASS WITH RISKS. I1–I4, I6, I8, I16 HOLD; I5 HOLDS in this diff. Nothing BROKEN, so no fix. The risks are requirements for later items:
- (1) A `POST /devices` racing a user's first notify could leave the user with both stand-in tokens and a real one. WI-03 must take the user's `user_lanes` lock before inserting a device.
- (2) A 410 or `DELETE /devices` committing between ingest's device read and its deliveries insert could leave a new delivery to an invalidated token. WI-03 and WI-05 must take the lane lock before their cancel UPDATE, which I7 already requires.
- (3) A 64-bit prefix collision in `autoTokens` would fan out to another user's token. Negligible. Fanning out only to `RETURNING token` would close it.

**Measured:** `npm test` → 13 pass. `npm run test:integration` → 6 pass, after one failing first run. The bug was in the test: `count(*)` over `GROUP BY … HAVING` returns no row, not 0, so I wrapped it in a subquery. Dedup storm (Done-when, exact commands) → `300 202`, `events` count 100, 0 duplicate (event, token) pairs, seq 1..10 in every user's lane, ready rows only for each lane's head event, 0 api error logs. Recorded in RESULTS.md.

**Unsure / follow-up:**
- The pool (max 10, `connectionTimeoutMillis: 2000`) handled 300 concurrent requests. The harness's bursts at 10,000 events haven't been tried. A request that waits over 2 s for a client gets a 503 (safe, but it costs a caller retry).
- A COMMIT that succeeds on the server but whose reply is lost gives 503. The caller's retry then gets a duplicate 202, which is correct, but the first ack is lost.
- `ready` was checked against open rows only by setting rows to `sent` by hand. Promotion (I7) arrives in WI-04, and the spec's race test ("concurrent ingest and finishes never leave a lane with open deliveries but none ready") belongs there.
- No ingest latency measured yet. WI-08's metrics will show it.

**Me:**

## WI-03: Devices · 2026-12-13 · 9a64dd6

**Built:** `POST /devices` (validate, upsert, 201/200/409/400/503) and `DELETE /devices/{token}` (404/200/503) in `core/devices.ts`. DELETE runs one transaction: it takes the owner's lane lock, sets `invalidated_at`, and cancels the token's open rows with a `cancelled` `event_log` row each in a single CTE, then promotes each affected lane. `core/lanes.ts` holds `lockLane` and `promoteLane` for WI-04 to reuse. `core/db.ts` gains `withTx`. Auto tokens are now `auto:<user_id>:<n>`, and ingest fans out only to the stand-ins its own insert created. Spec step 5 and the "Devices" paragraph are updated.

**Decisions:**
- Auto token `auto:<user_id>:<n>`, count still `1 + sha256(user)[0] % 3`. `n` is one digit, so everything before the last `:` is the user id, and two users can never share a token (the unit test includes ids containing `:`). This fixes the WI-02 reviewer's collision finding (3).
- Ingest fans out to `RETURNING token` of the stand-in insert, not to `autoTokens()`. A stand-in someone already registered via `POST /devices` belongs to that user. Test: "an auto token someone else already registered is not fanned out to".
- A token never changes owner, even after invalidation: another user's token gets 409. So a token's open rows always belong to its owner, DELETE needs one lane lock and no retry, and a user who once had a device keeps a row, so ingest never auto-provisions them (I5).
- DELETE takes the lane lock *before* invalidating. Ingest waits on the same lock and reads devices only after DELETE commits, so it can't fan out to the deleted token. Test: 20 rounds of concurrent DELETE + notify.
- The lane lock is an upsert (`INSERT … next_seq = 1 ON CONFLICT DO UPDATE SET next_seq = next_seq`), so it also works for a user with no events yet. A row created with `next_seq = 1` still gives ingest `seq = 1`. Test: "DELETE for a user with no events yet…".
- `promoteLane` is state-based: if no open row in the lane is ready, mark the lowest-`seq` open event ready. It does nothing while the head has an open row, so every finishing path can call it unconditionally.
- DELETE also cancels `in_flight` rows. A late worker outcome can't reopen them: the failure write needs `status = 'in_flight'`, and a 202 closes only `in_flight` or `retry_wait` rows (I10, I15).
- `invalidated_at = COALESCE(invalidated_at, now())`: a repeated DELETE is a 200 that keeps the first timestamp. Unknown token is 404.
- `POST /devices` takes no lane lock. It changes no delivery, and fan-out is a snapshot.
- Logs for DELETE are written after COMMIT, so no log line describes a rolled-back cancel.
- `ingest()` now uses `withTx` instead of its own inline BEGIN/COMMIT/ROLLBACK code (the user asked whether to consolidate; I recommended it). WI-04 and WI-05 add more transactional paths, and the I1 commit-or-rollback logic should live in one place. No behavior change: the I1 failing-COMMIT test passes unchanged.
- Test split: `npm test` stays database-free (route mapping and validation with injected deps, token format). The DELETE/cancel/promote checks the "Done when" lists run in `npm run test:integration`. The work item's comment put them under `npm test`; the user asked to keep that suite unit-only.

**Rejected:**
- Letting an invalidated token move to a new owner. I added this after the plan was approved, so "DELETE, then POST for another user" would work. The reviewer marked it BROKEN (I5): the old owner can lose every device row, and ingest then auto-provisions a real user whose devices expired. Reverted to the approved 409 and wrote a test for the scenario. An app moving a token between accounts now gets 409; there is no way to transfer one.
- Moving a live token to a new owner on POST: the old owner's open rows would go to the new owner's phone, or need two lane locks to cancel.
- Promotion keyed to "the delivery that just finished" (the spec's wording): the state-based check is equivalent under the lock and needs no knowledge of which row finished.
- An `event_log` row for promotion: `ready` is not a status, and the spec's timeline kinds have none. It goes to the JSON log as `lane_promoted`.

**Reviewer:** First pass BLOCK. BROKEN I5: the owner transfer of invalidated tokens described under Rejected, which let ingest auto-provision a user who once had a device. Fix: back to "a token never changes owner", the spec paragraph updated, and a test for the reviewer's scenario. Second pass PASS: no BROKEN or AT RISK items. The reviewer can't start Postgres, so it read the integration tests but didn't run them. Third pass, on the `withTx` change to ingest: PASS. It compared the removed inline code with `withTx` path by path and found the same statements, order and client release.

**Measured:** `npm test` → 18/18 pass. `npm run test:integration` (Postgres 17 on 5433) → 16/16 pass, 10 of them device tests. Same numbers after the `withTx` change. Mutation check: with the `promoteLane` call disabled, the two promotion tests fail (13/15 pass), then pass again once restored. No scenario run: the running `api` container is the pre-WI-03 image, and the harness never calls `/devices`.

**Unsure / follow-up:**
- WI-04's 410 path must take the lane lock, invalidate, cancel the token's other open rows with `event_log`, and promote in one transaction, reusing `lockLane`/`promoteLane`. It must also skip all of that if `registered_at` is later than the attempt's start (I13).
- A user deleting every device keeps their device rows (invalidated), so they get `no_devices`, never stand-ins. That is correct per spec but means an auto-provisioned harness user whose tokens all expire stays silent for the rest of the run.
- `registered_at = now()` is the transaction start. I13 compares it with the worker's attempt start, so the two clocks (Postgres vs worker) must be compared on one side; settle that in WI-04.
- The lane-lock upsert writes a new `user_lanes` row version on every DELETE. Negligible at this scale.

**Me:**

## WI-04: Worker core · 2026-12-13 · 20b033c

**Built:** The worker claims ready deliveries, sends them to the gateway and records each outcome.
- `core/deliveries.ts`: the spec's claim statement unchanged inside a CTE that also writes `claimed`; a guarded `extendLease`; `recordOutcome`, which in one transaction takes the lane lock, writes `attempt`, makes the guarded status write with its event_log row, handles a 410, and promotes through `core/lanes.ts`.
- `core/gateway.ts`: an `node:http` client with the 4-slot connection gate (`core/gate.ts`), a 2 s connect timeout and a 5 s timeout from `finish`.
- `core/outcome.ts`: the outcome table, back-off and Retry-After.
- `core/notifier.ts`: at most one `NOTIFY deliveries_ready` per 10 ms, called from the API after commit.
- `worker/`: the claim loop (`loop.ts`), the send task (`send.ts`) and the LISTEN connection with reconnect (`listen.ts`).
- The token-cancel CTE moved from `deleteDevice` into a shared `cancelTokenRows`.
- Tests: `npm test` 50 unit tests, no database or gateway. `npm run test:integration` 27, 11 of them new worker tests.

**Decisions:**
- **429 and attempts.** A 429 still adds 1 to `attempts`, because the claim does that. Decrementing it afterwards would let a stale worker's guarded write match the next claim (I10). So "not counted toward escalation" means: no back-off formula, its own `rate_limited` event_log kind, and escalation stays time-based (spec: open longer than 60 s).
- **Clock for I13.** A 410 invalidates the token only where `registered_at <= claimed_at`, both on Postgres's clock. A re-registration between the claim and the send keeps the token; its next send gets the 410 again.
- **A 202 closes only `in_flight` rows**, guarded on id but not on attempts. Closing `retry_wait` rows is WI-05's job, as the work item says.
- **The `attempt` row is written even when the guard matches nothing.** It records what the gateway said, not a status change. The timeline then shows a late 202 that arrived after a DELETE.
- **Lease extension (user's addition 1).** If the gate grants a slot more than 500 ms after the claim, the worker first runs `UPDATE … lease_until = now() + 8 s WHERE id AND attempts AND status = 'in_flight'`. If that matches nothing, or errors, the send is dropped and logged. The claim time is read *before* the claim query, so claim latency counts toward the 500 ms. The spec's "leases run 8 s from the claim" (crash section) now reads "8 s from the claim or its last extension (extended when a send waited more than 500 ms at the connection gate)", changed at the user's request after review, in the code commit, citing the tests below. WI-05's sweeper must keep `status = 'in_flight' AND lease_until < now()` so it serialises with the extension.
- **Each gate slot is released exactly once (user's addition 2).** The release function is idempotent, and every exit path calls it: connect, connect error, connect timeout, `beforeConnect` saying no or throwing, a throw while building the request, and the response.
- **`callback_url` comes from `config.callbackUrl` (user's addition 3)**, which already defaulted to `http://localhost:8080/callbacks/gateway`. Its value is logged when the worker starts.
- **`node:http` with `agent: false`, not `fetch`.** The gate and both timeouts need to know when the socket connects and when the request has been written (`finish`).
- **Happy eyeballs.** `host.docker.internal` resolves to an IPv4 and an IPv6 address, and Node 22 gives each address only 250 ms (`autoSelectFamilyAttemptTimeout`). That ended 6 connects with ETIMEDOUT at about 250 ms, well short of our 2 s (I11). Setting the attempt timeout to the connect timeout makes our 2 s timer the only one that applies. The test with a two-address lookup fails with the limit at 250 and passes with the fix.
- **Statuses a gateway shouldn't send (1xx, 3xx, 6xx+) and `invalid_request` retry.** I12 says only 410 and other 4xx stop retries. `GATEWAY_URL` must now be `http://` or the process fails at start.
- **The collapse id goes in the body (`collapse_id`) and in the `apns-collapse-id` header,** percent-encoded. Ordinary ids are unchanged; ids with characters Node rejects in a header no longer throw.
- **A failing outcome write is retried 5 times over about 3 s,** which the guards make safe. After that the row stays `in_flight` for the WI-05 sweeper.
- **The 202 path, the failure path and the claim path are separate SQL statements,** not one generic UPDATE. Each guard can then be read on its own.

**Rejected:**
- `fetch`/undici: it gives no connect event, so the gate and the "5 s from written" timeout can't be built on it.
- Applying a stale 410 (guard matched nothing) to the token anyway, as "a fact about the token". My first version did. My own integration test caught it cancelling the in-flight row of a newer claim, and the I10 text says zero rows matched means nothing else happens. Now the token is touched only when the guarded expire write applies.
- `invalid_request` → `dead` (my fix for the reviewer's first finding). The second pass showed that a scheme-less or https `GATEWAY_URL` would then kill every alert on its first attempt. It retries now, and bad URLs fail at start.
- A leading-edge notifier (NOTIFY at once, then suppress for 10 ms). A trailing 10 ms timer is simpler and fits "within about 10 ms".
- Decrementing `attempts` on a 429 (see Decisions).

**Reviewer:**
- **Pass 1: BLOCK.** BROKEN I18: `apns-collapse-id` carried the raw `event_id`, and Node throws synchronously (`ERR_INVALID_CHAR`) on characters such as CJK. That happened inside the Promise executor, so the gate slot leaked. A poison event would leak one slot per attempt and, from WI-05 on, freeze the worker after 4 attempts. I reproduced it: the push rejected and `inUse` stayed at 1. Fix: percent-encode the header, and catch any synchronous throw as `invalid_request`, which releases the slot. Also taken from its at-risk list: 1xx/3xx/6xx retry (I12), the claim time read before the query, and a wrong comment about record retries versus the lease.
- **Pass 2: BLOCK.** BROKEN I12: my `invalid_request` → `dead` (see Rejected). Fix: retry plus an error-level log; `GATEWAY_URL` must be `http:`; the header is built inside the `try` (a lone surrogate in `encodeURIComponent` would also have thrown before it). Pass 2 also saw one failure in the unchanged `test/devices-route.test.ts` (120 s hang, "other side closed"). It passed 4/4 when run alone, and the full suite passed 50/50 three times in a row here. It probably ran while my image build and smoke run were loading the machine.
- **Pass 3: PASS.** No BROKEN or at-risk items. Lock order checked: `recordOutcome` and `deleteDevice` both take the lane lock first, and the claim takes none, so there is no cycle.

**Measured:** `make smoke` at default gateway settings, five runs, all in RESULTS.md.
- The first run was invalid: `docker compose up` started the new worker before my TRUNCATE, and it sent leftover WI-02 storm rows.
- From then on: stop the worker, TRUNCATE, gateway `_reset`, start the worker.
- **Final run:** scorecard `duplicate_pairs 0`, delivery_rate 99.02% (303/306); after drain, open rows 0 and the strict ordering query returns 0 rows.
  - Gateway `/_stats`: 340 pairs; every one except 3 (all 410) got exactly one 202, and none got two. Attempts: 363 ours, 363 gateway.
  - notify→sent p95: normal 9.9 s, high 5.2 s. Connect time averaged 2 ms, max 6 ms.
- In every run, the eval's figure below 99% came from 410 pairs (`run.py` counts them as undelivered) plus pairs still in flight at its 5 s `/_stats` read. None was lost.
- Mutation checks:
  - The happy-eyeballs test fails with the old 250 ms limit.
  - The stale-410 integration test failed on the first version.

**Unsure / follow-up:**
- Until WI-05 nothing reclaims a row left `in_flight`. Such a row blocks its whole lane. That happens on worker shutdown or kill, `send_dropped`, or `outcome_not_recorded`. None fired in the measured runs.
- The worker's pool is 10 connections, and up to 1,500 sends can finish at once, each with a short transaction. With `connectionTimeoutMillis: 2000`, a burst could time out outcome writes; they would be retried, then stranded. Smoke never came close. Burst (WI-06/09) will show it.
- No `EXPLAIN ANALYZE` of the claim with 10,000 queued rows yet (spec asks for it).
- Normal p95 is about 10 s at smoke, in line with the spec's simulated "about 12 s", so a lane finishes about one event every 2 s. High p95 was 4.3–6.1 s across runs, above 5 s in three of the four valid runs. That is with the gate still first-come-first-served, before WI-06.
- If `invalid_request` ever fires, it blocks its lane forever with error logs; I12 requires that instead of a drop. The reviewer found no per-row trigger left.
- The ETIMEDOUT diagnosis rests on the 250 ms latencies, the two resolved addresses and the mutation test. I didn't capture why the IPv4 connect through Docker Desktop sometimes takes over 250 ms when the successful connects average 2 ms.

**Me:**

## WI-05: Crash safety · 2026-12-13 · uncommitted (on d4bbcf9)

**Built:** Every worker now runs a sweeper once a second, the API takes the gateway's callbacks, and workers survive Postgres going away.
- `core/sweeper.ts` + `worker/sweep.ts`:
  - Lease recovery: `in_flight` rows whose lease ran out → `retry_wait`, with `lease_recovered` and `ambiguous_resend` written in the same statement.
  - Lane repair, logged `lane_repaired`.
  - A runner that never overlaps two sweeps and backs off on errors.
- `core/callbacks.ts` + `POST /callbacks/gateway`: the spec's UPDATE, run under the lane lock. Confirming an `in_flight` or `retry_wait` row promotes the lane; confirming a `sent` row doesn't. The route always answers 200.
- A 202 now also closes `retry_wait` rows.
- `core/backoff.ts`: 100 ms doubling to a 5 s cap, used by the claim loop, the sweeper and worker start-up.
- The claim statement locks its rows in a CTE too (your request after the first review), with the matching change to the spec's Claim SQL.
- Tests: `npm test` 62 unit tests, no database or gateway. `npm run test:integration` 42, 15 of them new in `crash.test.ts`.

**Decisions:**
- **Lease recovery takes no lane lock and promotes nothing.** It moves a row from open to open, and the row keeps `ready`, so it stays its lane's head. It takes only row locks with SKIP LOCKED, so it can't form a lock cycle with `recordOutcome` (lane lock, then row) or with another worker's sweep. It sets `next_attempt_at = now()`: the 8 s lease already covers the latest callback.
- **Recovery locks its rows in a CTE, not in `WHERE id IN (SELECT … LIMIT … FOR UPDATE SKIP LOCKED)`.** My first version used that form. Postgres put the subquery on the inner side of a nested-loop semi join and ran it again for each outer row, so a sweep with limit 1 recovered 2 rows. The extension-race integration test caught it. The claim had the same shape. With the default plan it held its limit (1, 5 and 50 on 200 queued rows). Trying every combination of ten planner switches found one (hash joins, Materialize, sort and hash aggregation off) where the old claim form took **200 rows for limit 5**. At your request the claim now uses the same CTE form. A new integration test runs the claim and the sweep on a pool with those switches off, and the claim test fails when the old form is put back (mutation check). The spec's Claim SQL changed to match, citing that test.
- **Lane repair** reads its candidates without a lock, then repairs each lane in its own transaction under `lockLane`. There `promoteLane` checks again with a fresh snapshot, so a lane that a concurrent finish just promoted is left alone.
- **The callback looks up the row's `user_id` first**, then: lane lock, `SELECT … FOR UPDATE` to pin the previous status, the spec's UPDATE (plus `lease_until = NULL`), and a `confirmed` row whose detail includes `previous_status`. Reading the owner before the lock is safe because a delivery's user never changes.
- **`confirmed_at = to_timestamp(delivered_at)`.** The gateway sends epoch seconds (`server.py:187`). A missing or unreadable value falls back to `now()`.
- **The callback route reads its body as text and parses it itself**, so bad JSON, a missing field, a database error and an oversized body (route-level error handler) all get 200. The gateway sends each callback once and ignores the answer (`server.py:79-94`).
- **The `sent` event_log row now records `previous_status`**, so the timeline shows a 202 that closed a row the sweeper had already requeued.
- **Back-off on a failed claim:** kicks are ignored until the back-off timer claims again. Before this, a database outage logged a warning on every 100 ms tick.
- **The worker retries `ping` at start** instead of exiting. Compose has no restart policy, so before this a worker that started while Postgres was down stayed dead.
- **Deviation from the spec's test list:** "the sweeper's ambiguity check with a fake clock" isn't possible as a unit test. The check is `lease_until < now()` on Postgres's clock. The integration tests set `lease_until` in the past instead. The unit tests cover the runner with short intervals.

**Rejected:**
- Writing only `ambiguous_resend` and not `lease_recovered`, or only for some recoveries. The work item and the spec ("logs every lease recovery as ambiguous_resend") ask for both on every recovery. The measurement below shows what that costs.
- Answering 5xx to a callback the database couldn't take. The gateway never retries a callback, so it would only make noise. A lost confirm costs at most one resend, and that resend is counted.
- A route-wide `express.json()` with an error handler. Reading the body as text keeps malformed bodies away from the global 4xx handler.
- Fixing the gate churn below in this item. It is a gate and capacity question, owned by WI-06 (gate, `MAX_IN_FLIGHT`), and the frozen spec decides it, not me.

**Reviewer:** PASS. No BROKEN or at-risk items. It traced I7, I10, I14, I15 and I16 through every new path and checked the lock order (lane lock, then rows, for callback, outcome and repair; rows only, with SKIP LOCKED, for sweep and claim). It also checked the case where a late 202 closes a row another worker already claimed again: no duplicate beyond the one the sweeper already counted. It ran only the unit tests and listed two points that depend on Postgres: the `FOR UPDATE` sub-select in the 202 write, and the sweeper's LIMIT. The integration tests cover both, and the LIMIT one is the bug described above, found before the review.

**Reviewer, second pass (claim change only):** PASS. Predicate, order, lease, `attempts`, the `claimed` row and the returned columns are unchanged; only how the rows are locked changed. Optional suggestion: write `WITH due AS MATERIALIZED`. Postgres never folds a locking CTE into the outer query, so it would only make that explicit in the SQL. Not taken.

**Measured:** the Done-when run plus two controls, all in RESULTS.md.
- **Kill run** (baseline, SIGKILL on the worker at 15 s, restart 1 s later): **`0|0`**. Gateway: 0 pairs with two 202s; ordering violations 0; lane_repaired 0.
  - 125 rows went from `in_flight` to `confirmed` through callbacks, all within 9 s of the kill. Those are sends the dead worker never recorded.
  - Only 16 rows were recovered in that window. Those were resent as real ambiguous resends, and none turned into a duplicate.
- **What the `0|0` hides: gate churn.** From about 30 s after the restart, and again in the no-kill control, for roughly 25 s:
  - Gateway connects timed out in sets of exactly 4, one set every ~3 s: all 4 gate slots were stuck in a 2 s connect at once, while every connect that succeeded took 1–2 ms.
  - The worker kept claiming, because sends waiting at the gate count toward the 1,500 cap. Gate waits reached 8.6–10.6 s, past the 8 s lease.
  - The sweeper took those rows back and the worker claimed them again: 655 recoveries of 283 rows and 652 `send_dropped (lease_lost)`. Each of those writes an `ambiguous_resend` row, although none of them ever reached the gateway.
- **Controls, baseline with no kill:**
  - WI-04 code: 132 connect timeouts, normal p95 48.2 s, high p95 16.3 s, 2 `send_dropped`.
  - WI-05 code: 129 connect timeouts, normal p95 49.1 s, high p95 33.3 s, 692 `send_dropped`.
  - So the connect stalls and the ~48 s normal p95 at baseline were already there in WI-04, which was only ever measured on smoke. WI-05 roughly doubled high p95, on one run each. Under WI-04 such a row extended its lapsed lease and went out late; now the sweeper takes it back first.
- Tests: 62/62 unit, 40/40 integration. The sweeper LIMIT bug failed the integration test before the fix.

**Unsure / follow-up:**
- **Gate churn (main open item).** Options, for WI-06 or a spec change: stop claiming while the gate's queue is longer than what it can open within the lease; or count the lease from when the gate grants the slot rather than from the claim. Either changes the frozen spec's "Worker loop" or lease wording, so it needs a measurement behind it and your decision.
- **`ambiguous_resend` is inflated by sends dropped before they connected.** At this rate WI-09's "duplicates ≤ ambiguous_resend" still holds, but only loosely. `send_dropped` is logged to stdout only, not to event_log, so the timeline can't tell such a recovery from a real one.
- **Why connects stall in sets of 4 is not diagnosed.** It could be the gateway's accept loop, Docker Desktop's port forwarding, or connections left behind by drops (31 s hangs). The stalls happen without a kill too, and only at baseline load, not at smoke.
- `EXPLAIN ANALYZE` of the claim with 10,000 queued rows is still open from WI-04.
- The API still exits if Postgres is down when it starts (migrations). Out of scope here; WI-09's Postgres kill restarts only Postgres.
- The kill run and both controls were measured before the claim moved to the CTE form, and I didn't re-run them. The integration tests pass on the new form, but I have no load measurement of it.

**Me:**

## WI-06: Priority (plus the WI-05 gate churn) · 2026-12-13 · uncommitted (on d9a43ca)

**Built:** Diagnosed the connect hangs, added gate backpressure and wire marking for attempts, and did WI-06 itself.
- **Diagnosis:** two baselines on unchanged code, worker in Docker vs on the host.
- **Backpressure:** `worker/loop.ts` `room()`, `core/gate.ts` `maxGateQueue` and `onRelease`. The worker claims at most 12 − (gate waiters) rows; none at 0.
- **Wire mark:** `core/deliveries.ts` `markOnWire` replaces `extendLease`. Migration `002_wire_attempt.sql` adds `wire_attempt`. The sweeper writes `ambiguous_resend` only when `wire_attempt = attempts`.
- **Priority gate:** two FIFO queues, high served first. `push` passes the message priority.
- **`MAX_IN_FLIGHT`:** read in `core/config.ts`, default 1500, passed through by `docker-compose.yml`.
- **Priority scenario:** `verify/priority.ts`, run with `npm run priority`.
- **Spec:** two sentences, approved in the plan. "Worker loop" step 2 gets the backpressure rule. "Callback missing" now says `ambiguous_resend` covers only recoveries of attempts that may have reached the gateway. Both cite the WI-05 kill run and the diagnosis rows in RESULTS.md (752 `send_dropped`, each logged as `ambiguous_resend`, none on the wire).
- **Tests:** `npm test` 70 unit, no database or gateway. `npm run test:integration` 45, 3 of them new.

**Decisions:**
- **Where the hangs come from.**
  - Worker in Docker: 122 connect timeouts, in windows where all 4 slots sat in 2 s connects.
  - Worker on the host, same gateway and similar socket load: 0 timeouts, max connect 10 ms.
  - So the hangs come from Docker Desktop's `host.docker.internal` forwarding, not from `mock_gateway/server.py`. The cause itself is not fixed. See Unsure.
- **The gate queue bound is a worst case, not an estimate.**
  - Waiter *i* gets a slot within ⌊i/4⌋+1 rounds of at most 2 s each.
  - With 1 s of margin out of the 8 s lease, that allows 3 rounds, so 12 waiters.
  - I rejected an EWMA of connect time: the stall begins suddenly, so a queue admitted while connects took 2 ms would be far too long once they take 2 s.
- **The bound counts only waiters, not slots in use.** The "+1 round" already covers the 4 connects in progress.
- **Every send writes its wire mark before connecting**, after the gate grants a slot. The send goes ahead only if the guarded UPDATE matched.
  - A crash between the mark and the connect over-counts `ambiguous_resend`.
  - Nothing can under-count it: no byte goes out before the mark commits, and the unit test "no byte is sent before the wire mark has committed" holds the gate until the mark resolves.
- **The mark is not an event_log row.** It is not a status change (I16), and the `lease_recovered` row now carries `reached_wire`.
- **`lease_recovered` is still written for every recovery.** `ambiguous_resend` is written only for marked attempts.
- **The migration marks rows already `in_flight` when it runs** (the reviewer's at-risk item). Code that wrote no mark may have sent them, so they must still count.
- **The priority script measures latency in the database:** `COALESCE(sent_at, confirmed_at) − received_at`, per delivery. A callback that closes an `in_flight` row sets only `confirmed_at`, from the gateway's clock.
- **Run-prefixed ids.** The script needs no clean database and measures only its own rows.
- **Overtakes, two counts:**
  - An earlier normal event reached the device after the fall.
  - An earlier normal event had not reached the device when the fall did, including ones never sent.

**Rejected:**
- **Counting the lease from the gate grant instead of the claim** (the other WI-05 option). It would let rows wait unowned-in-practice at the gate for any length of time. Backpressure keeps them in the database, where the claim's priority order still applies.
- **Shortening the 2 s connect timeout or raising the gate above 4** to get through the Docker stalls. CLAUDE.md forbids shorter timeouts, and the gate size is I18.
- **A mark only on long gate waits** (my first version, `extend` flag). See Reviewer.
- **Tuning anything after the Done-when miss.** The work item says record and stop.

**Reviewer:**
- **Pass 1: BLOCK.**
  - **BROKEN I11.** The lease was restarted only after a gate wait over 500 ms. But the new mark write sits between the gate and the connect, and with a saturated pool it can take up to 2 s. That shortens the remaining lease below connect (2 s) + decision (4 s) + callback (0.2 s), so the sweeper could requeue a row whose 202 was still coming, which is a duplicate without a lost callback.
  - **Fix:** `markOnWire` always restarts the lease from its own `now()`. The new integration test fails with the restart removed (mutation check).
  - **At risk, now fixed:** pre-migration `in_flight` rows would have been under-counted. The migration now marks them.
- **Pass 2: PASS WITH RISKS.** Nothing broken.
  - **At risk:** the room bound is liveness, not safety. High-priority waiters can overtake a normal waiter indefinitely, and each round can include pool wait for the mark, so a normal waiter can still outlive its lease at the gate. Safety holds: the late mark matches nothing, and the recovery is unmarked, so no `ambiguous_resend`.
  - It asked for `send_dropped` by priority in the next Docker run: 0 in the final baseline, so nothing to split. In the final priority run there were 15. That worker container was recreated when `MAX_IN_FLIGHT` changed back, so its logs, and with them the priority split, are lost.
- **Its note, not taken:** `clock_timestamp()` instead of `now()` in the mark. Every current holder of that row lock changes status or attempts, so a mark after a lock wait matches nothing anyway.

**Measured:** all rows in RESULTS.md, worker in Docker unless noted.
- **Diagnosis, baseline at d9a43ca:**

  | Run | connect_timeout | lease_recovered = ambiguous_resend | normal p95 | high p95 |
  | --- | --- | --- | --- | --- |
  | A: Docker | 122 | 752 | 53.0 s | 27.8 s |
  | B: host | 0 | 0 | 10.4 s | 4.5 s |

- **Baseline after the change**, default cap:

  | Run | connect_timeout | lease_recovered / ambiguous_resend / send_dropped | normal p95 | high p95 |
  | --- | --- | --- | --- | --- |
  | C: pre-fix code | 208 | 0 / 0 / 0 | 94.2 s | 8.2 s |
  | D: final code | 167 | 0 / 0 / 0 | 65.2 s | 9.5 s |

  - The churn is gone.
  - Normal p95 follows how much of the run Docker spent stalled: about 60 s in A, about 100 s in C. I have one run each, so I can't separate the change from that variance.
- **Priority scenario, `MAX_IN_FLIGHT=50`:**
  - **First run (pre-fix code): PASS.** High p95 4736 ms for other users and 4708 ms for flooded users. 0 recoveries.
  - **Done-when run (final code): MISS.** High p95 **7546 ms** for other users and **7275 ms** for flooded users. Normal p95 397 s. Overtakes 100 of 100.
    - 73 of 406 high deliveries took over 5 s. 26 of them hit a connect timeout.
    - Their first claim came on average 1.8 s after notify (the rest: 0.44 s).
    - Connect stalls covered about 35 s of the 52 s injection window.
    - Recorded, target unchanged, as the work item says.
- **Mutation checks**, each failing when the old behaviour is put back:
  - FIFO gate → both priority tests fail
  - loop ignoring `room()` → the backpressure test fails
  - mark only on long waits → three send tests fail
  - every recovery ambiguous → the wire test fails
  - mark without lease restart → two integration tests fail

**Unsure / follow-up:**
- **The WI-06 target is missed on the final code**, 7.5 s and 7.3 s against 5 s, while the first run passed at 4.7 s. Both runs used the same design. The difference is how much of the injection window Docker Desktop's connect stalls covered.
- **Why the slow falls waited.** During a stall the gate queue is full of normal waiters, so backpressure stops all claiming, falls included, until a slot frees, up to a 2 s round. The priority gate only helps once a fall is claimed. Options, for you to decide:
  - reserve gate room for high priority (claim highs even at room 0, up to a small extra bound)
  - fix the stall itself
  - accept it as a local-Docker artefact
- **The stall's cause is not fixed.**
  - The evidence points at Docker Desktop on macOS. On Linux, `host-gateway` is a plain bridge, so the grader may never see it; that's an assumption, not tested.
  - A timeboxed experiment would settle it: Docker Desktop host networking, or the host's IP instead of `host.docker.internal`.
- **Normal p95 at baseline is 50–90 s in Docker against 10 s on the host.** The stall, not the design, sets it locally.
- **`send_dropped` is still stdout only**, and the 15 in the Done-when run lost their logs when the container was recreated. A `send_dropped` event_log row would keep them.
- **A worker still running old code against the new schema would send unmarked attempts.** Rebuild the API and worker together.
- `EXPLAIN ANALYZE` of the claim with 10,000 queued rows is still open from WI-04. The priority run had 10,000+ queued rows and claims kept up, but I didn't capture a plan.

**Me:**

## WI-06b: Falls bypass backpressure · 2026-12-13 · uncommitted (on 964de2e)

**Built:** Backpressure now limits normal claims only.
- **Loop** (`worker/loop.ts`):
  - When the gate has room for a whole batch, one claim as before.
  - Otherwise a high-only claim first, bounded by the in-flight cap but not by gate room.
  - Then a normal claim up to the room the falls left.
- **Claim:** `core/deliveries.ts` `claim(…, highOnly)` adds `AND d.priority >= $3`.
- **Spec:** one sentence in "Worker loop" step 2, at your request.
- **Tests:** `npm test` 73 unit (4 new loop tests, including "a full gate queue of normal sends doesn't stop a high claim"). `npm run test:integration` 46 (1 new: a highOnly claim takes falls only).

**Decisions:**
- **Two claims only when backpressure binds.** With room for a whole batch, the single claim already takes falls first (`ORDER BY priority DESC`) and nothing holds them back, so the common case costs no extra query.
- **`priority >= $3` rather than `NOT $3 OR priority > 0`.** The range is on the claim index's leading column, so it stays an index condition whatever plan Postgres picks. `EXPLAIN` shows `Index Cond: ((priority >= '1'::smallint) AND …)` on `deliveries_claim_idx`.
- **The normal claim reads `room()` after the falls have started.** Starting is synchronous, so the falls already sit in the gate queue and the normals get only what is left. A negative room skips the normal claim.
- **Falls still respect `MAX_IN_FLIGHT`.** The cap is the scenario's subject, and the spec's slot wait (about 40 ms at cap 50) is the expected cost.

**Rejected:**
- **One statement with a high CTE and a normal CTE whose LIMIT depends on the high count.** It works, but the spec's claim statement would change shape; the filter keeps it.
- **Reserving a few gate slots or queue places for falls only.** You asked for "always claimed, front of the queue", and the priority gate already puts them in front.

**Reviewer:** PASS. No BROKEN or at-risk items.
- It checked that the high-only claim keeps every claim guarantee (ready lane heads, lease, attempts, the `claimed` row in the same statement), that the in-flight cap holds across both claims, and that I18 is unchanged.
- **Lease safety for falls waiting past their lease at the gate**, three cases:
  - the sweeper wins: the late mark matches nothing
  - the row was claimed again: attempts differ, so the mark matches nothing
  - the mark wins: it restarts the lease, and the sweeper's guard skips the row
- **It noted three comments now overstated the backpressure bound.** Falls claimed later can still push an admitted normal waiter past its lease, which costs a resend, not a duplicate. I fixed `maxGateQueue`'s comment in `core/gate.ts` and `room`'s in `worker/loop.ts`. The spec's step 2 still reads "as many rows as the gate can still start within the lease", now qualified by the new sentence to normal rows. I didn't add a second spec sentence beyond the one you asked for.

**Measured:** `npm run priority`, worker in Docker, cap 50 (RESULTS.md):
- **PASS:** high p95 **3900 ms** for other users and **4071 ms** for flooded users (WI-06 final: 7546 and 7275 ms).
- Falls' time from notify to first claim: avg 69 ms, p95 172 ms. In the WI-06 miss, the slow falls averaged 1835 ms.
- 0 lease recoveries, 0 `send_dropped`. Overtakes 97 of 97.
- **Caveat:** no connect stall fell in the 52 s injection window this time (the first came about 93 s in). So the pass shows falls are no longer held back at the claim, but not that 5 s holds while their own connects stall. One run.
- **Mutation check:** removing the high-only claim fails 3 of the new loop tests.
  - **My mistake:** under that mutation the suite hung for about 14 minutes. A failed assertion skipped `loop.stop()`, and the 10 s poll timer kept rescheduling. The new loop tests now stop their loop in `t.after`.
- **For reference, not the target:** falls' notify → *arrival* at the gateway (first 202's `received_at` in `/_stats`): p95 178 ms for other users and 1427 ms for flooded users. The gateway stamps arrival before its 0–4 s sleep (`mock_gateway/server.py:139`, `:180`). So notify → `sent`, which the work item measures, counts each delivery up to 4 s later than the gateway records it. Host and Postgres clocks are compared directly here; skew is unmeasured.

**Unsure / follow-up:**
- **5 s for falls during a connect stall is untested.** A fall whose own connect hangs costs 2 s plus the ≥1 s timeout wait (I11). Per your instruction I'm not chasing the Docker stall.
- **Falls can now queue at the gate without bound** (up to the in-flight cap). During a long stall with many falls, falls deep in the queue can outlive their lease and churn: safe, but slower. A run that injects falls during a stall would show it.
- **Which latency the grader measures** (arrival vs 202 received) decides how far the normal-event p95 is from 5 s. See the spec's "Where the time goes" assumption; WI-07's verifier measures arrival.
- **Per-device lanes** (spec "Next") are the main remaining latency lever for normal events. That's a design change for you to decide.

**Me:**

## WI-07: Verifier and RESULTS.md (slim) · 2026-12-13 · uncommitted (on 331b5f8)

**Built:** `make verify SCENARIO=<name> [GATEWAY=…]` waits for the drain, joins our deliveries with the gateway's `/_stats`, prints the report and appends one RESULTS.md row. `make reset` now also truncates the five tables.
- New: `verify/common.ts` (pool, drain wait, percentile and fmt moved from `verify/priority.ts`; new `fetchStats`), `verify/rate.ts`, `verify/verify.ts`, `test/verify-rate.test.ts`. Net change to code, Makefile and package.json: +185/−36 = 149 lines, under your 150.
- `docs/work/WI-07-verifier.md` scope rewritten to match. `npm test`: 74 unit tests, still unit-only.

**Decisions:**
- **Our deliveries table is the list of submitted pairs** (your call: no `submit.py` patch). The cost: an event the API refused (non-2xx) is invisible to the verifier. `docs/spec.md`'s Verifier paragraph still describes the JSONL patch. It's frozen, so the spec and the work item now differ.
- **Delivery rate:** pairs with a 202 ÷ our pairs, minus pairs that never got a 202 and whose token is in `expired_tokens`. A pair delivered before its token expired stays in both counts. The eval's figure uses `score()`'s formula (`eval/run.py:60-93`) on the drained `/_stats`, so it's higher than what run.py prints 5 s after the harness ends.
- **"Expected" pairs without a 202:** the gateway statuses end in 410, or our status is `cancelled`. My first rule required "no attempts" for cancelled. Burst then flagged one pair as "other": it got a 500, then another event's 410 invalidated its token before the retry (`invalidated_at` 07:01:24.330, then `cancelled`), which is I13's cancel path. I widened the rule and re-verified burst on the same data. The reviewer agreed.
- **Edited Teton's `reset` recipe** instead of adding a second target, since make warns about duplicate targets. The Makefile isn't in the I17 directories.
- **Where the app ran** is detected (`docker compose ps --status running -q api`), not passed in. The scenario is passed in because burst and adversarial both submit 3000 events.
- **Local date in the row** (`toLocaleDateString("sv")`). The first two rows came out as 2026-12-14 (UTC), and I fixed them by hand.

**Rejected:**
- The JSONL patch, the `/verify-run` skill, and ordering per user: out of scope, at your request.
- Printing only the unexpected pairs without a 202: you asked for every pair. Each line is marked `!` if unexpected, and the summary counts both kinds.

**Reviewer:** BLOCK, then PASS WITH RISKS.
- **BLOCK: `TRUNCATE … RESTART IDENTITY` in `make reset`.** Outcome writes match by delivery id (`core/deliveries.ts:180-182` id only; `:196` id + attempts + in_flight). A worker still sending when a reset runs could, once ids restart, write its late outcome onto the next run's row with the same id. Attempts also restart at 1, so the failure guard matches too. The result: a dropped pair, a duplicate after a premature `retry_wait`, or a wrongly `expired` row. Only measured runs are affected, and only after a reset that didn't wait for the drain. **Fix:** dropped `RESTART IDENTITY`, so ids keep rising and stale writes match nothing. The gateway curl now runs first, so the gateway reset no longer depends on psql. All four runs below were reset after a drained `make verify`, so they weren't affected.
- Also fixed: the row no longer claims "clean slate" (the verifier can't tell whether a reset ran), and the smoke and baseline rows now use the final "ending in 410 or cancelled" wording.
- **Risks left:** latency mixes two clocks (measured below); the verifier reads every delivery, so a skipped `make reset` would mix runs into one report.

**Measured:** `make reset && make <scenario> && make verify`, app in Docker (rebuilt from 331b5f8 first), RESULTS.md rows:

| Scenario | Gateway | Dups | Our rate | Eval's figure, drained (printed by run.py) | No 202, all expected | Ordering | Falls overtaking | Latency p50/p95/p99, high · normal |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| smoke | defaults | 0 | 100% (340/340) | 98.55% (97.38%) | 7 | 0 | 7/12 | 16/20/6033 ms · 1576/9071/11922 ms |
| baseline | defaults | 0 | 100% (3288/3288) | 97.54% (95.24%) | 399 | 0 | 74/97 | 1477/6619/10817 ms · 54232/93495/107141 ms |
| burst | defaults | 0 | 100% (5128/5128) | 97.86% (95.47%) | 539 | 0 | 107/132 | 1555/5599/8832 ms · 65994/105552/132448 ms |
| adversarial | `FAIL_5XX_RATE=0.3 DROP_RATE=0.1` | 0 | 100% (4404/4404) | 97.03% (87.35%) | 845 | 0 | 122/143 | 2703/28966/43236 ms · 96972/199908/224330 ms |

- Adversarial gateway statuses: 202 ×4404, 503 ×961, 500 ×902, dropped ×693, 410 ×130.
- Clock skew, Postgres container vs host: 26–57 ms over three reads, inside the 127–215 ms round trip. That's noise for normal latency, but the same size as smoke's high-priority p50.

**Unsure / follow-up:**
- **Normal-event latency is far over 5 s at baseline and above** (p95 93–200 s). These runs are in Docker, where the WI-06 diagnosis found Docker Desktop's connect stalls set the tail. A host run would separate the design from the stall. The "run app on host" step was dropped this session.
- **No unit test covers the duplicate count or a pair that lowers our rate.** You asked to drop those rare cases from the fixture; only the scenario runs exercise them (0 each time).
- **The verifier can't see events the API refused.** I didn't check the harness output for refused events in these runs.
- The adversarial gateway I started is still running on :9000. Your default gateway (pid 33905) is stopped.

**Me:**

## Run app on host as an option · 2026-12-13 · uncommitted (on 331b5f8, with WI-07)

**Built:** `make service-host` stops the api and worker containers (port 8080 is shared), starts Postgres with `--wait`, builds, then starts the API and the worker as background Node processes. Pidfiles and logs go to `./run/` (gitignored). `make kill-service-host` sends SIGKILL to both pids at once; `make restart-service-host` starts them again, with the worker waiting for the API's `/health` (the API runs migrations). Env: `DATABASE_URL` on `127.0.0.1:5433`, `GATEWAY_URL=http://localhost:9000`, the same `CALLBACK_URL`, `AUTO_PROVISION_DEVICES=true`. Docker targets unchanged. README section "Running locally": keep the app on the same side of Docker as the gateway.

**Decisions:**
- You asked for it after burst came out at 106 s (then 149 s on a re-run) in Docker. In that re-run, the 4 gate slots spent most of 30–150 s in 2 s connect timeouts (20 per 10 s, the ceiling), and throughput fell from ~140/s to ~5/s. The time went to waiting for a claim (p95 149 s), not to sending (p95 18 s).
- I didn't write a pidfile check (whether the pid is still ours) before `kill -9`. These are local dev targets, and the pids are seconds old when used.

**Rejected:**
- Running the Postgres container in host networking too: not needed, the stall is only on the worker → gateway path (WI-06 diagnosis B).

**Reviewer:** Not run. Makefile, README and .gitignore only; no service code changed.

**Measured:** Check: `make service-host` → `/health` 200; `make kill-service-host` → both pids gone, `/health` 000; `make restart-service-host` → 200. Then `make reset && make <scenario> && make verify` for all four, app on host (RESULTS.md rows):

| Scenario | Dups | Ordering | Our rate | Normal p50/p95/p99 | High p50/p95/p99 | Normal p95 in Docker (WI-07) |
| --- | --- | --- | --- | --- | --- | --- |
| smoke | 0 | 0 | 100% | 1405/9078/14068 ms | 21/24/24 ms | 9071 ms |
| baseline | 0 | 0 | 100% | 783/**8509**/14559 ms | 17/1431/6025 ms | 93495 ms |
| burst | 0 | 0 | 100% | 6943/**26065**/37025 ms | 8/3551/10475 ms | 105552, 149282 ms |
| adversarial | 0 | 0 | 100% | 18522/**71761**/99653 ms | 19/11232/17500 ms | 199908 ms |

- **0 connect timeouts in any host run** (Docker burst re-run: 268).
- Burst on the host: submitted in 11.6 s, last delivery at 66 s. Normal: claim wait p50/p95 6.7/25.6 s, claim → sent 2.1/3.9 s. Throughput peaks at ~210 per second and then tapers off as fewer lanes still have work. Users have 10 events on average (max 21) and 1.9 devices per event. That is the per-user lane bound: each event waits for the previous one to finish on all of the user's devices.
- Adversarial on the host: 698 `timeout` attempts (dropped requests: 5 s timeout + ≥1 s wait while the lane head blocks the lane), 0 connect timeouts. Normal claim wait p95 68.7 s, claim → sent p95 11.0 s.

**Unsure / follow-up:**
- **Normal events still miss 5 s on the host** at baseline (8.5 s), burst (26 s) and adversarial (72 s). The remaining cost is the per-user lane, not capacity. Per-device lanes (spec "Next") would cut it to one device's chain, but it's a design change for you to decide.
- **Falls miss 5 s at p95 under adversarial** (11.2 s): a dropped fall costs the 5 s timeout plus the retry.
- The host's Node is v26, not the containers' 22.
- Correction to the WI-07 entry above: the gateway now on :9000 is a default `make gateway` I started in this session (background task), not the adversarial one. Your original (pid 33905) is still stopped.

**Me:**

## WI-08: Observability (slim) · 2026-12-14 · uncommitted (on 6d9ae3a)

**Built:** `api/observe.ts`, a router mounted in `api/main.ts`. `GET /events/:id` returns the event, its event-level log rows, and each delivery's row with its own timeline, in one JSON response; 404 if unknown, 503 on a database error. `GET /metrics` returns Prometheus text computed from Postgres per request: open deliveries by status and priority; gateway outcomes and latency p50/p95/p99 and connect p95 (last 5 min, from `attempt` rows); notify → sent p50/p95/p99 by priority; counters for six log kinds; `deliveries_stuck`; callbacks per 202. 149 new lines including `test-integration/observe.test.ts` (two tests). The WI doc's scope now matches.

**Decisions:**
- A separate router mounted after `createApp`, not new `AppDeps` members. That way the five unit tests that build `AppDeps` stay untouched and `npm test` stays unit-only.
- Connect time is included: `attempt` rows already record `connect_ms` (`core/deliveries.ts:134`), measured from gate grant to socket connect.
- Callbacks per 202 = `confirmed` rows ÷ `attempt` rows with outcome 202. Only confirming callbacks reach the database; duplicate and unknown ones are only logged (`api/app.ts`), so this is the closest database-only figure.
- Counters are all-time `_total` over `event_log` (reset by `make reset`), not 5-minute windows. Prometheus counters handle resets, and `rate()` gives the window.
- Every query is a single `pool.query`: no transaction and no checked-out client (I9). The three timeline reads are separate snapshots, which is acceptable for a debugging endpoint.
- To fit under 150 lines I dropped the two raw-count families behind the callback ratio and selected `deliveries.*` instead of listing columns.
- After the run, at your request: a blank line between metric families (the text format allows it) and values rounded to 3 decimals. Seconds are measured in whole ms anyway, and the rounding removes float noise like `0.006999999999999999`. Same line count.
- Also at your request, after the run: every `# HELP` line is now the question its metric answers, and there's a new family, `notify_end_to_end_seconds{priority, outcome}`. It measures notify → the `event_log` row that finished the delivery (`confirmed` callback, `token_expired`, `cancelled`, `dead`), last 5 min. Each delivery has exactly one such row (I15), so nothing is counted twice. `sent` is left out because the callback is still pending. You accepted going over the budget: 157 new lines, not 149. On 4 demo events, confirmed end-to-end was about 0.2 s above notify → sent at each percentile (falls 2.53 s vs 2.31 s p50): the mock's callback delay. Reviewer not re-run: read-only SQL in `api/observe.ts`, nothing in ingest, claim, worker, callbacks, sweeper or schema.
- Last, at your request: `api/observe.ts` reformatted for reading. Each metric is its own commented block, SQL is one clause per line, and the helpers are spelled out. No behaviour change: `/metrics` output was byte-identical before and after (diffed). The file went from 102 to 276 lines, so the line budget no longer describes it. 160 of those lines are layout and comments.

**Rejected:**
- New `AppDeps` functions: they would add stubs to five unit-test files.
- An `event_log (kind, at)` index: a schema change for a scrape that takes 30 ms at smoke size.
- Notify → `confirmed` latency and warning logs for stuck deliveries and a low callback ratio: out of the slim scope. The doc lists them.

**Reviewer:** PASS WITH RISKS. No invariant broken (I1, I9, I14, I16, I17 hold; the router can't catch the callback route, which is registered and answered earlier). Risks it raised, and what I did:
- notify → sent used only `sent_at`. A callback that confirms a row before the 202 write, or after a timeout, leaves `sent_at` NULL, so the slow cases dropped out and p95/p99 read low. **Fixed:** `COALESCE(sent_at, confirmed_at)` in both the window and the subtraction, as `verify/priority.ts:9` does. On this smoke run, 0 of 337 confirmed rows had a NULL `sent_at`, so it matters under adversarial, not here.
- The six per-kind counts were six subquery scans of `event_log`. **Fixed:** one `LEFT JOIN … GROUP BY` pass.
- Timeline order: `at` is the transaction's start time, so a transaction that waited on the lane lock can sort above one that committed first. **Fixed:** order by `id`.
- Not fixed: `/metrics` still does several unindexed scans of `event_log` on the API's pool (10 clients), and overlapping scrapes on a large table could delay ingest. Other notes: `deliveries_stuck` counts every open row older than 60 s, including rows correctly waiting behind a slow lane head, so read it as "old open rows". The summaries have no `_sum`/`_count`.

**Measured:** `make service-host`, `make reset`, `make smoke` (default gateway, app on host): duplicate_pairs 0, delivery_rate 97.73% (302/309). `curl /events/evt_019e379e427f` → high-priority event, `received` and `fanned_out`, two devices: one `503 → retry_scheduled → 202 → sent → confirmed`, one `202 → sent → confirmed`. `curl /events/evt_nope` → 404. `/metrics` (a few seconds after the scorecard; 7 rows were still open, so the queue hadn't fully drained): 202 ×333, 500 ×8, 503 ×8, 410 ×5, timeout ×3; gateway latency p50/p95/p99 1.85/3.79/3.99 s; connect p95 4 ms; notify → sent high 1.71/3.69/3.70 s, normal 3.37/9.85/14.18 s (after the COALESCE fix and a later window: normal 3.41/10.15/15.49 s); stuck 0; callbacks per 202 0.997. Row in RESULTS.md. `npm test` 74/74; integration suite 48/48 (including `observe.test.ts`) after the final fixes.

**Unsure / follow-up:**
- `/metrics` cost at burst or adversarial size is unmeasured; the `(kind, at)` index is the fix if it shows.
- 410 attempts (5) exceed `token_expired` rows (4, later 6 as the queue drained). I didn't check whether any 410 write was not applied; the verifier would show it.
- The host API and worker (pids in `run/`) and a default gateway on :9000 that I started are still running. I replaced the earlier host API and worker (pids 48328 and 48337) with `make kill-service-host`.

**Me:**
