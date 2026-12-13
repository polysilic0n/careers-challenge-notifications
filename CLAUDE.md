# Notification service — Teton challenge

Delivers care alerts (falls, bed exits) from `POST /notify` to every device of the recipient through the
mock push gateway: at least once, never twice per device, in order, surviving `kill -9`.
The design is in `docs/spec.md`. It is frozen: change it only when a test or a measurement proves it
wrong, and say which one in the commit.

## Stack
TypeScript on Node 22, Express, the plain `pg` driver, Postgres 17, Docker Compose.
One codebase, two entrypoints: `api` (port 8080) and `worker`.

## Commands
- Gateway: `make gateway` (port 9000). Adversarial: `FAIL_5XX_RATE=0.3 DROP_RATE=0.1 make gateway`
- Service: `docker compose up`
- Scenarios: `make smoke`, `make baseline`, `make burst`, `make adversarial` (default SERVICE_URL is localhost:8080)
- Unit tests: `npm test`
- Our verifier: `make verify` · crash run: `make chaos` · clean slate: `make reset` (gateway and database)
  (these three are built in WI-07 and WI-09; until then they don't exist)

## Facts that set config
- The gateway runs on the host, so it calls back on `CALLBACK_URL=http://localhost:8080/callbacks/gateway`.
- Containers reach the gateway at `host.docker.internal:9000`.
- The harness never calls `POST /devices`, so `AUTO_PROVISION_DEVICES` is on for local runs.

## Invariants
Full text, red flags and the review procedure: `.claude/agents/invariant-reviewer.md`.

- I1  No 2xx from `/notify` before the commit succeeds; 503 if the database is down.
- I2  Dedup by the `event_id` constraint (`ON CONFLICT`), never check-then-insert; 409 if the payload differs.
- I3  At most one delivery per (event_id, device_token).
- I4  `seq` comes from the user's locked `user_lanes` row, in the same transaction as the deliveries.
- I5  Auto-provisioned tokens only for users who never had a device row; never deliver to an invalidated token.
- I6  Only a lane's head (`ready`) can be claimed; a lane is one user plus one priority, ordered by `seq`.
- I7  Every path that finishes a delivery takes the user's `user_lanes` lock and promotes the next event in the lane.
- I8  A fall never waits behind normal events; high priority goes first at the claim and at the connection gate.
- I9  No transaction, row lock or pooled client held during a gateway call.
- I10 Failure writes match id, attempts and status = 'in_flight'; a 202 closes the row even after its lease expired.
- I11 Timings: 2 s connect timeout, 5 s timeout from when the request is written, 8 s lease, ≥1 s wait after a timeout.
- I12 Only 410 and other 4xx stop retries; 429 waits `Retry-After` for that delivery only.
- I13 A 410 invalidates that token only, unless it was re-registered after the attempt started.
- I14 Callbacks are idempotent and always return 200.
- I15 A finished delivery never reopens.
- I16 Every status change writes its `event_log` row in the same transaction.
- I17 Never edit existing files in `mock_gateway/`, `eval/` or `load_harness/` (except the documented
      JSONL patch to `load_harness/submit.py`). New files beside them are fine.
- I18 At most 4 gateway connections opening at once per worker: a cheap guard, since request_queue_size is 5
      on older Pythons and 128 on 3.15 and the README allows any 3.10+; the connect-time metric shows if it matters.

## How we work
- One work item at a time, from `docs/work/`. Plan first and wait for approval before writing code.
- Finish each item by running its "Done when" check and showing the output.
- Before committing anything that touches ingest, devices, claim, worker, callbacks, sweeper or schema,
  run the `invariant-reviewer` subagent on the diff. Do not commit on BLOCK.
- Commit messages start with the work item ID, e.g. `WI-04: claim and send`.
- Every measured run goes into `RESULTS.md`: date, commit, scenario, gateway settings, and the numbers.
- At the end of every work item, append an entry to `BUILD_LOG.md` using the template at its top: what
  you built, the decisions you made and why, the options you rejected, what the invariant-reviewer
  caught, what you measured, and what you're unsure of. It's a record, not a success summary:
  include mistakes and dead ends. Never edit earlier entries or lines marked **Me:**.
- Any claim about how the gateway or the eval behaves needs a file and line, or a test that shows it.
- Never hold a transaction open across `await fetch`. Never shorten a timeout to "speed things up".