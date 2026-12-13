# WI-10: Writeup

## Goal
The submission Teton asked for (README "What to send us"), grounded in measured numbers and recorded decisions.

## Scope
- `DESIGN.md`, about two pages, describing what was built (not the plan).
- `SUBMISSION.md` under 400 words: stack and why; the two or three hardest tradeoffs, drawn from BUILD_LOG.md; what's next with another week; how to run it against `mock_gateway/`; reported metrics from RESULTS.md.
- Names `make kill-service` and `make restart-service` as the grader's kill and restart commands.
- Reports the deliberate gaps with measured numbers: p95 vs the README's 5 s, falls overtaking the same user's normal events, duplicates on a whole-service kill.

## Out of scope
The email, CV and links (the user's).

## Invariants touched
None.

## Done when
```bash
wc -w SUBMISSION.md     # → under 400 words
grep -n 'kill-service\|restart-service' SUBMISSION.md   # → both named
```
Every claim in SUBMISSION.md points to a RESULTS.md row or a BUILD_LOG.md entry (checked line by line).
