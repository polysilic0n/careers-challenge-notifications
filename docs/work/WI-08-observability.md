# WI-08: Observability

## Goal
Answer "what happened to event X" in one call, and expose the spec's metrics. Per spec "Observability".

## Scope
Slim: about 150 new lines (157, after adding end-to-end latency and question-style HELP text), no new tables, no metrics library. Both routes live in `api/observe.ts`.
- `GET /events/{id}`: the event, each delivery's current status, and its full timeline from `event_log`, in one JSON response. 404 if unknown, 503 if the database is down.
- `GET /metrics` in Prometheus text format, computed from the database on each request (the API and worker are separate processes, so no in-process counters):
  - open deliveries by status and priority;
  - gateway responses by outcome, and gateway latency p50/p95/p99 over the last 5 minutes, from `attempt` rows;
  - gateway connect time p95, last 5 minutes (`attempt` rows record `connect_ms`);
  - notify → `sent` latency p50/p95/p99 by priority, last 5 minutes;
  - end to end: notify → the row that finished the delivery (`confirmed`, `token_expired`, `cancelled`, `dead`), p50/p95/p99 by priority and outcome, last 5 minutes;
  - counters of `retry_scheduled`, `rate_limited` (429), `token_expired`, `lease_recovered`, `ambiguous_resend`, `lane_repaired`;
  - `deliveries_stuck`: open for more than 60 s;
  - callbacks per 202, last 5 minutes. Only callbacks that confirm a row reach the database, so this is `confirmed` rows ÷ 202 attempts; duplicate and unknown callbacks are only logged.
- Each `# HELP` line states the question its metric answers and how to read it.
- One integration test for `/events/{id}` and one for `/metrics` (`test-integration/observe.test.ts`). `npm test` stays unit-only.

## Out of scope
Dashboards, alert routing, SMS escalation. Warning logs for stuck deliveries and a low callback ratio (read the metrics instead). The per-state-change JSON log line: earlier WIs already write it; no change here. An index for the metric scans of `event_log`.

## Invariants touched
I16 (the timeline is only as good as the same-transaction `event_log` writes).

## Done when
```bash
make service-host && make reset && make smoke
curl -s localhost:8080/events/<an event_id from the run>     # → event, every delivery's status, full timeline, one response
curl -s localhost:8080/metrics | grep -E 'callbacks|connect'  # → callbacks-per-202 and connect-time series present
```
