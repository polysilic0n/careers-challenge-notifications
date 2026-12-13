# WI-09: Chaos

## Goal
Show that crashes lose nothing and that every duplicate is accounted for. Per spec "Crashes" and "Scenarios".

## Scope
- `make chaos`: during baseline, kill the worker, then the API, then the whole service at once (`make kill-service`), then Postgres, restarting each within a second; then run the verifier and compare duplicates with `ambiguous_resend`.
- `/chaos` skill in `.claude/skills/chaos/SKILL.md` that runs this procedure and records the result in RESULTS.md.

## Out of scope
Fixing duplicates from a whole-service kill: the spec accepts one per send in flight, each counted as `ambiguous_resend`.

## Invariants touched
I1, I3, I10, I14, I15 (exercised, not changed).

## Done when
```bash
make reset && make chaos      # → verifier: 0 lost deliveries (expired tokens excluded)
                              #   duplicates ≤ ambiguous_resend (the count bounds them; a lease can expire with no 202)
                              #   row in RESULTS.md
/chaos                        # reproduces the run
```
