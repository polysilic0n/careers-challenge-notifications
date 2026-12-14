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
