# WI-08: Observability

## Goal
Answer "what happened to event X" in one call, and expose the spec's metrics. Per spec "Observability".

## Scope
- `GET /events/{id}`: the event, each delivery's current status, and the full timeline from `event_log` (the spec's example output).
- Logs: one JSON line per state change with `event_id`, `delivery_id`, `user_id`, `device_token`, `attempt`, `worker_id`.
- `GET /metrics` in Prometheus format: gateway responses by status and gateway latency; open deliveries by status and priority; notify → `sent` and notify → `confirmed` latency p50/p95/p99 by priority; retries, 429s, expired tokens, lease recoveries, `ambiguous_resend`, `deliveries_stuck` (open > 60 s, with a warning log); callbacks received per 202 (warns near zero); gateway connect time.

## Out of scope
Dashboards, alert routing, SMS escalation.

## Invariants touched
I16 (the timeline is only as good as the same-transaction `event_log` writes).

## Done when
```bash
make smoke
curl -s localhost:8080/events/<an event_id from the run>     # → event, every delivery's status, full timeline, one response
curl -s localhost:8080/metrics | grep -E 'callbacks|connect'  # → callbacks-per-202 and connect-time series present
```
