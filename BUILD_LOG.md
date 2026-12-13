Build log

What was built, decided and caught, one entry per work item, newest at the bottom. Claude writes each entry at the end of the item. Lines marked Me: are mine: where I approved, corrected or overruled Claude. Earlier entries are never edited; a later entry corrects them.

Template
markdown
## WI-XX: <title> · <date> · <commit>

**Built:** what now exists, in two or three lines.

**Decisions:**
- <decision> — <why>

**Rejected:**
- <option> — <why not>

**Reviewer:** <PASS / PASS WITH RISKS / BLOCK>. <What it caught, and the fix.>

**Measured:** <command> → <numbers>. (Or: nothing to measure yet.)

**Unsure / follow-up:** <anything open, or "none">

**Me:** <where I corrected or overruled Claude, or "approved as planned">
## Audit: spec "Gateway facts" checked against the repo · 2026-12-13 · commit "Spec corrections from the audit"

**Built:** No code. Checked each row of the spec's "Gateway facts that set the numbers" table against `mock_gateway/server.py`, `eval/run.py`, `load_harness/submit.py` and the `Makefile`, with file and line for each. Corrected the spec, I18 in CLAUDE.md and the invariant-reviewer, and put `docs/spec.md` under git.

**Decisions:**
- request_queue_size: the spec said 5. It is `getattr(socket, "SOMAXCONN", 5)` in the stdlib (`socketserver.py:441`): 128 on the Homebrew Python 3.15.2 here, 5 on /usr/bin/python3 3.9.6. The README allows any 3.10+, so the 4-connection gate (I18) stays as a cheap guard, and the connect-time metric shows whether it matters.
- The eval's denominator is only the (event, token) pairs the gateway received (`run.py:88`), so an event that is never sent can't lower its delivery rate. It never uses `expired_tokens`, despite its docstring (`run.py:7–8`). The verifier counts from the harness's submitted events instead.
- In-flight pairs: attempts are recorded only after the gateway's 0–4 s wait (`server.py:142` and on), so at the 5 s `/_stats` read only pairs with an earlier failed attempt count as undelivered. Pairs not yet sent are absent. Fixed spec row 39.
- Lease: spec line 41 said 7 s, but the claim SQL and I11 say 8 s. Fixed to 8 s.
- Spec line 219: "the grader times from notify to arrival" is now marked as an assumption about Teton's harness. The local eval's latency is always `CALLBACK_DELAY_MS` (`run.py:77`, `server.py:180`).
- Removed `docs/spec.md` from `.gitignore`. A frozen spec whose changes must cite proof in a commit has to be in git.

**Rejected:**
- Closing the p95, fall-overtaking and crash-duplicate gaps against the README now. They are deliberate tradeoffs; the writeup reports them with measured numbers.
- Editing Teton's wrong docstrings and README lines (gateway "first sight" expiry, "callback you register", run.py's ordering claim). I17 forbids it; recorded here instead.

**Reviewer:** Not run. The change is docs and config only, with no ingest, claim, worker, callback, sweeper or schema code.

**Measured:** Nothing run against the gateway. Arithmetic only: with expiry rolling 2% per push, 1−0.98^n gives about 8% of tokens dying in smoke, 19% in baseline and burst, 35% in adversarial, and 33% at the README's 10,000 events over 500 users.

**Unsure / follow-up:**
- No burst test has shown that connection refusals happen on either Python version.
- The spec's ≥1 s wait after a timeout "so a late callback can confirm" has no support in the mock: a request that times out was a drop, and drops never return 202.
- The 8 s lease counts 0.2 s for the callback, but the gateway gives the callback up to 5 s (`server.py:90`).
- Asked to add `make service` / `kill-service` / `restart-service` to WI-01's scope, but `docs/work/` is empty and WI-01 doesn't exist yet. Not done.

**Me:**
