# WI-05: Crash safety

## Goal
No delivery is lost when a worker dies mid-send. Per spec "Failure handling → Callback" and "Crashes".

## Scope
- Sweeper in every worker, once a second: move `in_flight` rows with `lease_until < now()` back to `retry_wait`, logging `lease_recovered` and `ambiguous_resend`.
- Lane repair in the same sweep: lanes with open deliveries but none ready get their earliest open event marked ready, logged `lane_repaired`.
- `POST /callbacks/gateway`: `UPDATE ... SET status = 'confirmed', confirmed_at = $3 WHERE event_id = $1 AND device_token = $2 AND status IN ('in_flight','retry_wait','sent')`. Always 200. Confirming an `in_flight` or `retry_wait` row finishes it and promotes under the lane lock; confirming a `sent` row promotes nothing.
- A 202 closes the row if it is still `in_flight` or `retry_wait`, even after its lease expired; if no row matches, log it and move on.
- Postgres down: workers back off and reconnect.

## Out of scope
The chaos script and whole-service and API kills (WI-09); `deliveries_stuck` metric (WI-08).

## Invariants touched
I7, I10, I11 (8 s lease), I14, I15, I16.

## Done when
```bash
make gateway                  # separate terminal, default settings
make baseline &               # mid-run:
sleep 15 && docker compose kill -s SIGKILL worker && sleep 1 && docker compose up -d worker
wait
# after the queue drains:
docker compose exec -T postgres psql -U postgres -tAc "
SELECT (SELECT count(*) FROM deliveries WHERE status NOT IN ('sent','confirmed','expired','cancelled')),
       (SELECT count(*) FROM events e WHERE NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = e.event_id)
          AND NOT EXISTS (SELECT 1 FROM event_log l WHERE l.event_id = e.event_id AND l.kind = 'no_devices'))"
# → 0|0   (no open or dead deliveries; every event fanned out or logged no_devices)
```
