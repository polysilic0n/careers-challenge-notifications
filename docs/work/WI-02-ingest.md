# WI-02: Ingest

## Goal
`POST /notify` commits the event and its deliveries in one short transaction before acknowledging it, per spec "Ingest flow".

## Scope
1. Validate the body (README's `/notify` shape; `priority` is `high` or `normal`); 400 if malformed.
2. `BEGIN`; insert into `events` with `ON CONFLICT (event_id) DO NOTHING`. If nothing was inserted: compare `payload_hash`, commit, return 202 `{status: "duplicate"}`, or 409 if the payload differs. Log `duplicate_notify`.
3. Upsert `user_lanes`, take `next_seq` with `RETURNING` (the row lock orders concurrent notifies for one user).
4. Read the user's active devices. If the user never had a device row and `AUTO_PROVISION_DEVICES` is on, create 1–3 deterministic tokens from a hash of the user id. A user whose devices all expired gets none: log `no_devices`, fan out to none.
5. Insert one `deliveries` row per token with that `seq`, `priority`, `status = queued`. Set `ready = true` only when the user has no open delivery of the same priority (two lanes per user, one per priority).
6. Append `received` and `fanned_out` (device count) or `no_devices` to `event_log`.
7. `COMMIT`, return 202. If Postgres is unavailable, return 503, never a 2xx.

## Out of scope
The `NOTIFY deliveries_ready` notifier (WI-04); devices endpoints (WI-03); delivery.

## Invariants touched
I1, I2, I3, I4, I5, I6 (ready rule), I8 (separate lane per priority), I16.

## Done when
```bash
npm test        # → I1–I5 tests pass: no 2xx before commit and 503 with the database down; concurrent duplicates
                #   dedup by the constraint and 409 on a differing payload; one delivery per (event, device);
                #   seq in arrival order under the lane lock; auto-provisioning only for users with no device row
# Dedup storm: 100 events, each POSTed 3× at once
for i in $(seq 1 100); do for k in 1 2 3; do
  curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:8080/notify -H 'Content-Type: application/json' \
    -d "{\"event_id\":\"storm_$i\",\"recipient_user_id\":\"user_$((i % 10))\",\"title\":\"t\",\"body\":\"b\",\"priority\":\"normal\",\"occurred_at\":\"2026-12-13T00:00:00Z\"}" &
done; done | sort | uniq -c                                                       # → 300 × 202
docker compose exec -T postgres psql -U postgres -tAc "SELECT count(*) FROM events WHERE event_id LIKE 'storm_%'"   # → 100
```
