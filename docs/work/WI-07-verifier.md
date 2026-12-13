# WI-07: Verifier and RESULTS.md

## Goal
Our own measurement, independent of the eval's blind spots, and a repeatable run procedure. Per spec "Verifier".

## Scope
- The documented JSONL patch to `load_harness/submit.py`: also write each submitted event, in order, to a JSONL file. No other change to Teton's files.
- `make verify`: joins the JSONL, the gateway's `/_stats` and our database. Waits until every delivery has finished before it reads. Reports:
  - delivery rate over every submitted (event, device) pair, excluding tokens the gateway expired, and the eval's own figure
  - duplicate (event, token) pairs
  - ordering violations per lane (user + priority) and per user
  - notify → 202-arrival latency p50, p95, p99
  - anything still open, with its timeline
- `make reset`: reset the gateway and wipe the database, so no run inherits dead tokens.
- RESULTS.md row per run: date, commit, scenario, gateway settings, numbers.
- `/verify-run` skill in `.claude/skills/verify-run/SKILL.md`: reset, start the gateway with the scenario's settings, run the scenario, `make verify`, append to RESULTS.md.

## Out of scope
Chaos (WI-09); `GET /events/{id}` (WI-08; "anything still open" reads `event_log` directly).

## Invariants touched
I17 (only the JSONL patch to `submit.py`).

## Done when
```bash
make reset && make smoke && make verify        # → row in RESULTS.md
make reset && make baseline && make verify     # → row in RESULTS.md
make reset && make burst && make verify        # → row in RESULTS.md
/verify-run adversarial                        # gateway FAIL_5XX_RATE=0.3 DROP_RATE=0.1 → row in RESULTS.md
```
RESULTS.md holds one row each for smoke, baseline, burst and adversarial, the last recorded by `/verify-run`.
