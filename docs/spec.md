# Robust notification service: combined design spec

Dec 12, 2026 · @Alex

## Goals

The service commits every `POST /notify` to Postgres before acknowledging it, then delivers it once to each of the recipient's devices, in order, through the push gateway. Postgres is both the record and the queue, so one transaction decides what has been promised and what is left to do.

Stack: TypeScript on Node 22, Express, the plain `pg` driver, Postgres 17, Docker Compose. Two apps share one codebase: an API and a worker.

| Requirement | How the design meets it |
| --- | --- |
| Delivered at least once, 5 s p95 | Nothing is acknowledged before commit; workers lease work; `LISTEN/NOTIFY` wakes them within about 10 ms of commit; up to 1,500 sends in flight per worker, with at most 4 connections opening at once; first retry in tens of milliseconds |
| No duplicates per device | Unique `event_id` at ingest; one delivery row per event and device; a 5 s gateway timeout, longer than the gateway's slowest decision; callbacks confirm sends a crashed worker never recorded; a 202 closes its row even after its lease expired |
| Per-recipient ordering | Two lanes per user, one per priority, each ordered by per-user sequence numbers; within a lane, only the deliveries of the earliest unfinished event are ready, so every device gets A before any device gets B |
| Expired tokens removed | A 410 invalidates the token, closes that delivery, and cancels the token's queued rows; other devices carry on |
| Survives kill -9 | Leases expire and a sweeper requeues the work; the API acknowledges only committed work; callbacks reach the API even when a worker is dead |
| High priority bypasses backlog | Falls have their own lane per user, so a fall never waits behind normal events, its own user's included; high-priority claims go first, and so do high-priority connection openings |
| What happened to event X | An append-only `event_log`, served by `GET /events/{id}` and written in the same statement as each state change |

## Gateway facts that set the numbers

Each number in this spec comes from how `mock_gateway/server.py` and `eval/run.py` actually behave, not from the README.

| Fact | Source | Consequence |
| --- | --- | --- |
| Latency is a random 0–4 s *before* the outcome is decided | `_handle_push`, the latency sleep | Gateway timeout is 5 s. A shorter one retries requests that later return 202, which creates duplicates |
| A drop happens only after that sleep, then hangs 31 s; it is recorded as `dropped`, never 202 | the drop branch | A request still open after about 4.2 s is safe to retry |
| A 202 is recorded even if the client has gone | `_record` before the response | A send in flight when a worker dies may still succeed |
| Each 202 fires a callback about 200 ms later with `event_id`, `device_token`, `delivered_at`, `status`; it is never retried | `_fire_callback` | Callbacks resolve ambiguous sends, but the lane can't wait for them |
| 429 is **per token**: 5 requests in a sliding 1 s window | `_over_rate_limit` | A 429 delays that one delivery, never the whole platform |
| No idempotency key; the gateway reads only `device_token`, `event_id`, `callback_url` | `_handle_push` | Duplicates can only be prevented on our side |
| `callback_url` travels in each push body | `_handle_push` | No registration step |
| The eval counts a delivery at the gateway's 202 and has no ordering check. Its denominator is only the (event, token) pairs the gateway received, and it never excludes expired tokens, although its docstring says it does | `run.py`, `score()` | `sent` counts as done. An event that is never sent is invisible to the eval and can't lower its delivery rate. We need our own verifier, counting from the harness's submitted events |
| The harness never calls `POST /devices` | `load_harness/submit.py` | Auto-provision devices for unknown users (flag on for the harness) |
| The Makefile's default service URL is `localhost:8080` | `Makefile` | The API listens on 8080 |
| The gateway is a ThreadingHTTPServer speaking HTTP/1.0, so every push opens a new connection | mock\_gateway/server.py | request\_queue\_size is 5 on older Pythons and 128 on Python 3.15. Teton's README only requires 3.10+, so we can't assume which one the grader runs. The connection gate (at most 4 opening at once) stays as a cheap guard; the connect-time metric shows whether it ever matters. Start the 5 s timeout once the request is written |
| Token expiry rolls its 2% chance on every push, not once per token | \_is\_expired | About a third of tokens die mid-run. Auto-provision only users who never had a device, and reset the database between runs |
| run.py reads /\_stats 5 s after the harness finishes | run.py | Attempts are recorded only once the gateway decides, after its 0–4 s wait. So a pair still in flight counts as undelivered only if an earlier attempt already failed; a pair not yet sent, or still waiting on its first decision, doesn't appear at all. The verifier counts from the harness's submitted events, not from /\_stats, so it waits for every delivery to finish |

**Mock versus production.** Real APNs and FCM send no per-message delivery callback, and they answer in hundreds of milliseconds, not seconds. The callback-based crash recovery, the 5 s timeout and the 8 s lease are tuned to this mock; in production only the app's own dedup by `event_id` closes the crash window.

## Architecture

Two containers built from one TypeScript codebase share a Postgres database, and they never call each other directly.

&#91;embedded content: architecture · 2 app containers, Postgres, the mock gateway\]

The API only writes and signals; the workers are the only callers of the gateway. The gateway's delivery callback comes back to the API, which is why a 202 decided after a worker dies still gets recorded.

## Data model

The unit of work is a delivery: one event going to one device. Nothing that matters lives only in memory.

```sql
CREATE TABLE events (
  event_id          text PRIMARY KEY,          -- dedup point
  recipient_user_id text NOT NULL,
  title text, body text,
  priority          smallint NOT NULL,         -- 1 = high, 0 = normal
  occurred_at timestamptz, received_at timestamptz NOT NULL DEFAULT now(),
  payload_hash      text NOT NULL
);

CREATE TABLE devices (
  token          text PRIMARY KEY,
  user_id        text NOT NULL,
  platform       text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  registered_at  timestamptz NOT NULL DEFAULT now(), -- bumped by every POST /devices
  invalidated_at timestamptz                   -- soft delete: 410 or DELETE
);

CREATE TABLE user_lanes (
  user_id  text PRIMARY KEY,
  next_seq bigint NOT NULL                     -- arrival order per user
);

CREATE TABLE deliveries (
  id              bigserial PRIMARY KEY,
  event_id        text NOT NULL REFERENCES events,
  user_id         text NOT NULL,
  device_token    text NOT NULL,
  seq             bigint NOT NULL,
  priority        smallint NOT NULL,         -- the event's own priority
  ready           boolean NOT NULL DEFAULT false, -- true only for its lane's head
  status          text NOT NULL,
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until     timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz, confirmed_at timestamptz,
  UNIQUE (event_id, device_token)
);

CREATE TABLE event_log (                     -- append-only timeline
  id bigserial PRIMARY KEY, event_id text NOT NULL, delivery_id bigint,
  at timestamptz NOT NULL DEFAULT now(), kind text NOT NULL, detail jsonb
);
```

**Statuses.** `queued`, `in_flight`, `retry_wait` are open. `sent`, `confirmed`, `expired`, `cancelled`, `dead` are finished. A lane advances when every delivery of its head event is finished; `sent` (the gateway's 202) counts, so a lost callback never blocks a lane.

**Indexes.**

- Claim: ` (priority DESC, next_attempt_at) WHERE  `` ready AND  ``status IN ('queued','retry_wait')`.
- Next in lane, for promotion: `(user_id, priority, seq) WHERE status IN ('queued','retry_wait','in_flight')`.
- Sweeper: `(lease_until) WHERE status = 'in_flight'`.
- Callback lookup: the unique `(event_id, device_token)`.
- Timeline: `event_log (event_id, at)`.

The partial indexes stay small because finished rows drop out of them.

**Write load.** Each delivery takes three or four updates that move it between partial indexes, so Postgres can't apply them in place, plus four to six `event_log` rows; retries multiply both. At about 20,000 deliveries a run, default autovacuum copes; partitioning by day is a production step.

## Ingest flow

`POST /notify` is one short transaction, and the 202 goes out only after it commits.

1. Validate the body; return 400 if it is malformed.
2. `BEGIN`.
3. Insert into `events` with `ON CONFLICT (event_id) DO NOTHING`. If nothing was inserted, this is a retry. Compare `payload_hash`, commit, and return 202 `{status: "duplicate"}`, or 409 if the payload differs. The harness fires duplicates concurrently, so this must be the constraint, not a check-then-insert.
4. Upsert `user_lanes` and take `next_seq` with `RETURNING`. The row lock makes two simultaneous notifies for one user take sequence numbers in commit order.
5. Read the user's active devices. If the user has never had a device row and `AUTO_PROVISION_DEVICES` is on, create 1–3 deterministic tokens `auto:<user_id>:<n>`, the count taken from a hash of the user id; the token embeds the id, so two users never share one. Fan out only to the tokens this insert created: a stand-in someone already registered belongs to that caller's user. A user whose devices all expired gets no stand-ins: log `no_devices` and fan out to none.
6. Insert one `deliveries` row per token: that `seq`, `priority`, `status = queued`.

   Mark the new rows `ready = true` only when the user has no open delivery of the same priority. The `user_lanes` row lock from step 4 makes that check safe, because every path that finishes a delivery takes the same lock before it promotes.
7. Append `received` and `fanned_out` (with the device count, or `no_devices`) to `event_log`.
8. `COMMIT` and return 202. No `NOTIFY` here: in Postgres 17 a commit carrying `NOTIFY` takes a global lock, which would serialize every `/notify`. A notifier in each API process sends one `NOTIFY deliveries_ready` at most every 10 ms after commits.

If Postgres is unavailable, return 503 and never a 2xx; the caller retries and step 3 makes that safe. Fan-out is a snapshot: a device registered later gets only later events.

**Devices.** `POST /devices` upserts a token, bumps registered\_at and clears `invalidated_at` (an app can re-register a refreshed token). `DELETE /devices/{token}` sets `invalidated_at` and, in the same transaction, marks that token's open deliveries `cancelled`. A token never changes owner, even after it is invalidated: `POST /devices` with a token registered to another user returns 409. Moving it would leave the old owner with no device row, and step 5 would then auto-provision them.

## Delivery flow

Workers claim deliveries with `FOR UPDATE SKIP LOCKED`, and a delivery is claimable only when nothing earlier in its lane is still open.

**Lane.** Each user has two lanes, one per priority, and each lane holds that user's deliveries ordered by `seq`. Within a lane, every device gets A before any device gets B. A fall never waits behind normal events, the same user's included, so the brief's "a fall notification can't sit behind 10,000 marketing pings" holds even when the pings are for the fall's own user. The cost: a fall can reach a phone before an earlier normal event for the same user. A lane is not a table or a process: the deliveries of its head event carry `ready = true`, and the claim takes only ready rows.

**Lane repair.** Once a second, the sweeper also looks for lanes with open deliveries but none ready, marks their earliest open event ready, and logs `lane_repaired`. It should never fire; if it does, a race cost latency instead of an alert.

**Claim.** One statement per cycle, claiming up to 50 rows in priority order and starting a lease:

```sql
WITH due AS (
  SELECT d.id FROM deliveries d
  WHERE d.ready                             -- its event heads its lane
    AND d.status IN ('queued', 'retry_wait')
    AND d.next_attempt_at <= now()
  ORDER BY d.priority DESC, d.next_attempt_at
  LIMIT 50
  FOR UPDATE SKIP LOCKED)
UPDATE deliveries
SET status = 'in_flight',
    lease_until = now() + interval '8 seconds',
    attempts = deliveries.attempts + 1
FROM due
WHERE deliveries.id = due.id
RETURNING deliveries.*;
```

The rows are locked in their own CTE, which Postgres runs once. Written as `WHERE id IN (SELECT … LIMIT 50 FOR UPDATE SKIP LOCKED)`, a plan that puts the subquery on the inner side of a nested loop runs it again for each outer row and claims past the limit (200 rows for limit 5 in `test-integration/crash.test.ts`). The sweeper locks its rows the same way. The row lock lasts only for the statement, so two workers never claim the same row. The lease is the lasting ownership: it covers the gateway call and runs out if the worker dies. Run `EXPLAIN ANALYZE` with 10,000 queued rows before trusting the plan.

**Worker loop.** One Node process keeps up to 1,500 sends in flight; a send is an async task, not a thread.

1. Wait for `deliveries_ready` on a dedicated `LISTEN` connection (outside the pool, with reconnect), or a 100 ms tick for retries whose time has come. While the last claim came back full, workers poll every 50 ms instead of waiting, so a skipped notification costs at most 50 ms.
2. Claim into the free slots, high priority first. Capacity rarely binds at this scale, because each lane has at most one event in flight. Claim only as many rows as the connection gate can still start within the lease if every opening ahead of them takes the full 2 s connect timeout (12 waiting, at 4 slots); the rest stay `queued` and unowned until the gate's queue shrinks. This bound applies to normal rows only: high-priority rows are always claimed, up to the free slots, and go to the front of the gate's queue, so a fall never waits behind normal sends at the claim.
3. Start a send for each claimed row without awaiting it: one request per token, `callback_url` and `event_id` in the body, APNs collapse-id set to `event_id`, a gate that lets at most 4 connections open at once (high priority first), a 2 s connect timeout, and a 5 s timeout that starts once the request is written.
4. Record the outcome in one short transaction. Lock the user's `user_lanes` row, write the outcome with its `event_log` row, and, if the delivery finished and no other delivery of its event is still open, mark the next event in that lane ready. A failure is guarded by `WHERE id = $1 AND attempts = $2 AND status = 'in_flight'`. A 202 closes the row if it is still `in_flight` or `retry_wait`, because a 202 is a fact, not a claim. If no row matches, a callback or the sweeper got there first; log it and move on. Every path that finishes a delivery (outcome, callback, 410, cancel) takes the same lock and promotes the same way.
5. Claim again at once, so the next event in that lane leaves without waiting for a tick.

Never hold a transaction open during the gateway call. Scale with `docker compose up --scale worker=3`; `SKIP LOCKED` keeps the workers apart. The connection gate is per worker, so lower it when adding workers.

## Delivery lifecycle

Each delivery moves through eight statuses, and only five of them let the lane move on.

&#91;embedded content: delivery lifecycle · 8 statuses\]

A failed attempt loops through `retry_wait` until it succeeds, expires or dies; nothing behind it in the lane moves meanwhile. A callback can also confirm a row still in `retry_wait`, which is what stops a resend after an unrecorded 202.

## Failure handling

Every gateway outcome maps to one status change, and only a 410 or another 4xx stops retries for a delivery.

| Gateway outcome | Action | Delivery becomes |
| --- | --- | --- |
| 202 | Record `sent_at`; the lane advances | `sent` |
| 5xx, timeout (5 s), connection error | Back off with full jitter, `rand(0, min(cap, 50 ms × 2^attempts))`; cap 1 s for high, 2 s for normal; after a timeout, wait at least 1 s so a late callback can confirm the row first | `retry_wait` |
| 429 | `next_attempt_at = now() + Retry-After`; not counted toward escalation | `retry_wait` |
| 410 | Set the token's `invalidated_at`; cancel its other open rows; the user's other devices carry on. Skip all of this if the token was re-registered after the attempt started, so a 410 never undoes a fresh POST /devices | `expired` |
| Other 4xx | Record the reason, log at error level, alert | `dead` |

Retryable outcomes retry forever. A delivery open for more than 60 s shows in the `deliveries_stuck` metric and a warning log; in production that is where escalation to SMS or a call would start.

**Callback.** `POST /callbacks/gateway` runs `UPDATE deliveries SET status = 'confirmed', confirmed_at = $3 WHERE event_id = $1 AND device_token = $2 AND status IN ('in_flight','retry_wait','sent')`. It always returns 200. Accepting `in_flight` and `retry_wait` matters: a callback for a send whose result the worker never recorded closes the delivery, so it is not resent. Confirming an in\_flight or retry\_wait row finishes it, so it promotes the next event in its lane under the same lock; confirming a sent row promotes nothing, because the lane already moved on.

**Crashes.**

- **Worker killed.** Its rows stay `in_flight`. A 202 the gateway decides after the kill still sends its callback to the live API, which marks the row `confirmed`. A sweeper in every worker runs once a second and moves `in_flight` rows with `lease_until < now()` back to `retry_wait`. The 8 s lease outlasts the latest possible callback (up to 2 s to connect, 4 s for the gateway to decide, 0.2 s for the callback), so by then any 202 has already been confirmed and the resend is safe unless that callback was lost (next bullet).
- **API killed.** Nothing is acknowledged before commit, so the caller retries anything uncommitted. Callbacks fired while the API is down are lost, but those rows are already `sent`, so nothing is resent.
- **Whole service killed.** The grader hard-kills the service, so this is the main crash case. A send whose 202 is decided while the API is down loses its callback and is resent after restart: one duplicate each, at most one per send in flight, every one counted as `ambiguous_resend`. The API starts before the worker, and leases run 8 s from the claim or its last extension (extended when a send waited more than 500 ms at the connection gate), so callbacks that arrive once the API is back still confirm their rows first. Dropping ambiguous sends instead would trade duplicates for missed alerts, so the design doesn't.
- **Callback missing.** A lease that expires with no callback means either no 202 happened or its callback was lost. The gateway fires each callback once, and the API may be restarting or overloaded, so the sweeper can't tell which. It logs every lease recovery whose attempt may have reached the gateway as `ambiguous_resend` (the worker records that, before connecting, once the gate grants its slot) and resends, because a missed fall costs more than a double ring. The count bounds the duplicates; dedup by `event_id` in the app removes them.
- **Postgres killed.** Committed data survives through Postgres's own write-ahead log. The API returns 503 until it reconnects, and workers back off and reconnect.
- **Slow, not dead.** The `attempts` and `status` guard on every failure write rejects a stale worker; its 202 still closes the row.

## Priority and latency

A fall never waits behind normal events, other users' or its own user's. The 5 s p95 is reachable at baseline rates; at burst rates the gateway's own latency sets a ceiling no design can beat.

**Why two lanes.** The brief's ordering rule and its priority rule collide when a fall arrives for a user who already has normal events queued. With one lane per user, the fall would wait for all of them: 10,000 pings for one user at about 2 s each is hours. Priority wins. Falls keep their order among falls, normal events among normal events, and a fall may overtake earlier normal ones.

Normal events in a flood still run late: a lane finishes about one event every 2 s. That is the per-lane ceiling, not a priority problem.

**Capacity.** Each lane has at most one event in flight, so a run rarely needs more than about 1,000 sends at once, below the 1,500-slot cap. Order matters at the claim and at the connection gate, and both serve high priority first. The priority test lowers the cap to 50 to show that ordering at work.

**No idle waiting.** `LISTEN/NOTIFY` wakes workers within about 10 ms of commit, batched outside the ingest transaction. Each finished send triggers the next claim at once. The 100 ms tick only covers retries whose back-off has expired.

**Where the time goes.** We assume Teton's own harness times from `notify` to the *arrival* of the successful request at the gateway; this is an assumption, because the local eval doesn't time from `/notify` at all (its latency is a constant 200 ms). A first-try success costs a few milliseconds of claiming. What delays an event is the 0–4 s wait for the outcome of the event ahead of it in its lane, plus any retries. A lane therefore completes about one event every 2 s.

| Scenario | Events per user per second | Simulated p95, one lane per user |
| --- | --- | --- |
| baseline (50 rps, 200 users) | 0.25 | about 12 s |
| smoke (20 rps, 50 users) | 0.4 | about 12 s |
| burst (300 rps, 300 users) | 1.0 | about 28 s |
| adversarial (30% 5xx, 10% drops) | 0.5 | about 71 s |

A reviewer simulated these from the gateway's real behaviour; per-device lanes would be about half. Measured numbers in RESULTS.md replace them. The alternatives that would buy latency, hedged requests or sending B before A's outcome is known, each break a hard requirement (duplicates or ordering).

## Observability

`GET /events/{id}` answers "what happened to event X" in one call: the event, each delivery's current status, and the full timeline from `event_log`.

```text
evt_abc123  user_0042  high  seq=17  received 18:53:49.102
  tok_a  sent       3 attempts
    18:53:49.108  attempt 1  503      1.87 s
    18:53:51.02   attempt 2  timeout  5.00 s
    18:53:56.09   attempt 3  202      0.92 s   confirmed 18:53:57.21
  tok_b  expired    18:53:49.109  410  2.40 s  (token invalidated, 2 later rows cancelled)
```

- **Timeline kinds:** `received`, `duplicate_notify`, `fanned_out`, `no_devices`, `claimed`, `attempt` (status and latency), `retry_scheduled`, `rate_limited`, `token_expired`, `sent`, `confirmed`, `lease_recovered`, `ambiguous_resend`, `cancelled`, `dead`. Each row is written in the same statement as the state change, so the timeline can't disagree with the delivery's status.
- **Logs:** one JSON line per state change carrying `event_id`, `delivery_id`, `user_id`, `device_token`, `attempt`, `worker_id`. A log search by `event_id` tells the same story even when the database is down.
- **Metrics** at `GET /metrics` in Prometheus format:
  - gateway responses by status code, and gateway latency
  - open deliveries by status and priority (queue depth)
  - notify → `sent` and notify → `confirmed` latency, as p50, p95 and p99, by priority
  - retries, 429s, expired tokens, lease recoveries, `ambiguous_resend` and `deliveries_stuck`
  - callbacks received per 202 (warns near zero), and gateway connect time

The notify → `sent` histogram is the latency to report, because the local eval's own latency figure is always about 200 ms.

## Local setup and verification

`docker compose up` starts the whole service; the mock gateway runs on the host as the README describes, and the harness points at the API on port 8080.

| Container | Role | Notes |
| --- | --- | --- |
| `postgres` | Record and queue | Volume for data; healthcheck gates the apps |
| `api` | Express on 8080: notify, devices, callbacks, timeline, metrics | Runs migrations on start |
| `worker` | Claim loop, sends, retries, lease sweeper | `--scale worker=3` to run more |

The containers reach the host's gateway at `host.docker.internal:9000` (`extra_hosts: host-gateway` on Linux). The gateway runs on the host, so it calls the API on its published port: `CALLBACK_URL=http://localhost:8080/callbacks/gateway`. The gateway swallows callback errors, so a metric compares callbacks received with 202s and warns when the ratio nears zero. `make reset` resets the gateway and wipes the database, so no run inherits dead tokens.

```text
core/     db access, delivery state machine, gateway client, config
api/      notify, devices, callbacks, event timeline, metrics
worker/   claim loop, retries, lease sweeper
verify/   verifier and chaos script
docker-compose.yml  Makefile
```

**Verifier.** `make verify` joins three sources: the harness's submitted events (patch `submit.py` to also write them to a JSONL file in order), the gateway's `/_stats`, and our database. It waits until every delivery has finished before it reads, because run.py reads /\_stats only 5 s after the harness ends. It reports:

- delivery rate over every submitted (event, device) pair, excluding tokens the gateway expired, and the eval's own figure, because the eval counts only pairs the gateway received and its docstring and code disagree on expired tokens
- duplicate (event, token) pairs
- ordering violations, per device and per user
- notify → 202-arrival latency at p50, p95 and p99
- anything still open, with its timeline

**Scenarios.**

- [ ] smoke, baseline and burst at default gateway settings
- [ ] adversarial with `FAIL_5XX_RATE=0.3 DROP_RATE=0.1`
- [ ] `make chaos`: during baseline, `docker kill` the worker, then the API, then the whole service at once, then Postgres, restarting each within a second; then run the verifier and compare duplicates with `ambiguous_resend`
- [ ] priority: flood 10,000 normal events for 50 users, inject high events both for other users and for the flooded users themselves, with the in-flight cap lowered to 50; report high-priority p95 for both cases, and count falls that overtook an earlier normal event for the same user
- [ ] dedup storm: submit every event three times at once
- [ ] unit tests: the outcome-to-status table, back-off, and the sweeper's ambiguity check with a fake clock, and a race test: concurrent ingest and finishes never leave a lane with open deliveries but none ready

## Tradeoffs

The main bet is Postgres as both record and queue: one source of truth and one transaction per step, with a throughput ceiling far above this workload.

| Choice | Taken | Given up |
| --- | --- | --- |
| Postgres as the queue, no Kafka or Redis | Ordering, delayed retries, priority and dedup in one query and one transaction; no dual write. Brokers give neither per-key ordering under retry nor per-message delay, and would still need this database for state, dedup and the timeline | Isolation: ingest and delivery share one database, so a delivery-side storm can slow /notify. Separate connection pools for the API and workers, a statement\_timeout on claims, and Kafka in front of ingest (below) limit this |
| Lanes per user and priority | Every device gets A before any device gets B, within a priority | About 2× p95, and one slow phone holds up the user's others |
| 5 s gateway timeout | No duplicates from slow-but-successful sends | About 1 s more on each dropped request |
| Resend after an ambiguous crash | No missed alerts | Duplicates when a whole-service kill loses callbacks, at most one per send in flight, each counted as ambiguous\_resend |
| Falls overtake the same user's normal events | A fall never waits behind normal traffic, its own user's included | A fall can reach a phone before an earlier normal event for the same user, such as "left bed" arriving after the fall that followed it |
| Lane done at `sent` (the 202), not `confirmed` | A lost callback never blocks a lane | "Sent" means accepted by the provider, not shown on screen |

**Next, with another week:**

- Archive finished deliveries and partition `deliveries` by day, so the hot table stays small.
- Put Kafka in front of ingest only, keyed by user, if many producers appear or ingest must keep accepting during a delivery-side outage. Delivery state, lanes and retries stay in Postgres.
- Run Postgres with a synchronous standby. With asynchronous replication, a failover can lose a `/notify` that was already acknowledged.
- Move ordering to the client: a per-user sequence number in each payload lets the app reorder and drop duplicates itself, which is the only real fix for the crash window. It would also allow per-device lanes, roughly halving p95.
