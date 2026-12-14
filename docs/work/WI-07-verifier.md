# WI-07: Verifier and RESULTS.md

## Goal
Our own measurement, independent of the eval's blind spots, and a repeatable run procedure. A slim version of spec "Verifier": under 150 new lines.

## Scope
- `make verify SCENARIO=<name> [GATEWAY="<settings>"]` (`verify/verify.ts`). Waits until no delivery is `queued`, `retry_wait` or `in_flight`, then reads the gateway's `/_stats` and our database. Reports:
  - duplicate (event, token) pairs: more than one 202 at the gateway
  - delivery rate over our (event, device) pairs, excluding pairs that never got a 202 and whose token the gateway expired; and the eval's own figure (`run.py` `score()`) computed on the drained `/_stats`
  - every pair without a 202, with its gateway statuses and our status (expected: all end in 410, or were cancelled with no attempt because the token was already invalidated)
  - ordering violations per lane (user + priority), using WI-04's Done-when query (expected 0)
  - falls that overtook an earlier normal event on the same device (reported, not a violation)
  - latency p50/p95/p99 by priority, from `events.received_at` to the gateway's `received_at` of the pair's first 202
- Prints the report and appends one RESULTS.md row: date, commit, scenario, whether the app ran on the host or in Docker, gateway settings, numbers.
- `make reset`: truncates `events`, `devices`, `user_lanes`, `deliveries`, `event_log`, then `POST /_reset` to the gateway.
- Shared database and drain code moves from `verify/priority.ts` to `verify/common.ts`.
- One unit test for the rate calculation (`test/verify-rate.test.ts`). `npm test` stays unit-only.

## Out of scope
- The JSONL patch to `load_harness/submit.py`. Our deliveries table is the list of submitted pairs, so an event the API refused (non-2xx) is invisible to the verifier. The spec's Verifier paragraph still describes the patch.
- The `/verify-run` skill. The run procedure is the Done-when below.
- Ordering per user (across priorities): falls overtaking normal events is reported instead.
- "Anything still open, with its timeline": the verifier waits for the drain, and reports the open count if it times out.
- Chaos (WI-09); `GET /events/{id}` (WI-08).

## Invariants touched
None. The verifier only reads; `make reset` wipes the database between runs. No change to Teton's files (I17).

## Done when
```bash
make reset && make smoke && make verify SCENARIO=smoke              # → row in RESULTS.md
make reset && make baseline && make verify SCENARIO=baseline        # → row in RESULTS.md
make reset && make burst && make verify SCENARIO=burst              # → row in RESULTS.md
# restart the gateway: FAIL_5XX_RATE=0.3 DROP_RATE=0.1 make gateway
make reset && make adversarial && make verify SCENARIO=adversarial GATEWAY="FAIL_5XX_RATE=0.3 DROP_RATE=0.1"
```
RESULTS.md holds one row each for smoke, baseline, burst and adversarial; 0 duplicates and 0 ordering violations in each.
