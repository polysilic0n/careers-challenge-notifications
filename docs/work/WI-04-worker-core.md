# WI-04: Worker core

## Goal
Workers claim ready deliveries, send them to the gateway and record each outcome, keeping per-lane order. Per spec "Delivery flow" and "Failure handling".

## Scope
- Notifier in each API process: one `NOTIFY deliveries_ready` at most every 10 ms after commits (never inside the ingest transaction).
- Worker wake-up: dedicated `LISTEN` connection outside the pool, with reconnect; a 100 ms tick for due retries; 50 ms polling while the last claim came back full.
- The spec's claim statement: up to 50 rows, `ready`, `queued`/`retry_wait`, due, `ORDER BY priority DESC, next_attempt_at`, `FOR UPDATE SKIP LOCKED`, sets `in_flight`, `lease_until = now() + 8 s`, `attempts + 1`.
- Up to 1,500 sends in flight per worker as async tasks. One request per token with `callback_url` and `event_id` in the body, collapse-id = `event_id`.
- Connection gate: at most 4 connections opening at once per worker. 2 s connect timeout; 5 s timeout from when the request is written.
- Outcome in one short transaction: lock the user's `user_lanes` row, write status and `event_log`, and if the delivery finished and no other delivery of its event is open, mark the next event in that lane ready. Failure writes guarded by `id`, `attempts`, `status = 'in_flight'`.
- Outcome table: 202 → `sent`; 5xx/timeout/connection error → `retry_wait` with full-jitter back-off `rand(0, min(cap, 50 ms × 2^attempts))`, cap 1 s high / 2 s normal, ≥1 s after a timeout; 429 → `retry_wait` at `now() + Retry-After`, not counted toward escalation; 410 → `expired`, invalidate the token and cancel its other open rows unless it was re-registered after the attempt started; other 4xx → `dead`. Retryable outcomes retry forever.
- Claim again at once after each finished send.

## Out of scope
Leases expiring, the sweeper, callbacks, and a 202 closing a `retry_wait` row (WI-05); high-priority-first at the gate and a configurable cap (WI-06); metrics (WI-08).

## Invariants touched
I6, I7, I8 (claim order), I9, I10, I11, I12, I13, I15, I16, I18.

## Done when
```bash
make gateway   # separate terminal, default settings
make smoke     # → scorecard duplicate_pairs 0
# after the queue drains:
docker compose exec -T postgres psql -U postgres -tAc \
  "SELECT count(*) FROM deliveries WHERE status IN ('queued','in_flight','retry_wait')"     # → 0
# ordering per lane (user + priority), strict: no later-seq delivery was first claimed before every
# delivery of an earlier seq in the same lane had finished. Finish time = first finishing event_log row;
# claim time = first `claimed` event_log row (written by the claim statement itself, I16).
docker compose exec -T postgres psql -U postgres -c "
WITH fin AS (
  SELECT delivery_id, min(at) AS finished_at FROM event_log
  WHERE kind IN ('sent','confirmed','token_expired','cancelled','dead') GROUP BY delivery_id),
clm AS (
  SELECT delivery_id, min(at) AS first_claimed FROM event_log
  WHERE kind = 'claimed' GROUP BY delivery_id)
SELECT a.user_id, a.priority, a.seq AS earlier_seq, a.id AS earlier_delivery,
       b.seq AS later_seq, b.id AS later_delivery
FROM deliveries a
JOIN deliveries b ON b.user_id = a.user_id AND b.priority = a.priority AND b.seq > a.seq
JOIN clm c ON c.delivery_id = b.id
LEFT JOIN fin f ON f.delivery_id = a.id
WHERE f.finished_at IS NULL OR c.first_claimed < f.finished_at;"                       # → 0 rows
```
