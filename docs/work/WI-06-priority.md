# WI-06: Priority

## Goal
A fall never waits behind normal events, other users' or its own user's. Per spec "Priority and latency".

## Scope
- High priority first at the connection gate (the claim already orders by `priority DESC` from WI-04, and each user has a high and a normal lane from WI-02).
- In-flight cap configurable through `MAX_IN_FLIGHT` (default 1,500), passed through by `docker-compose.yml` to the worker.
- The spec's priority scenario as a script under `verify/`, run with `npm run priority`: flood 10,000 normal events for 50 users, inject high events both for other users and for the flooded users themselves, with the cap at 50.
- Report high-priority p95 (notify → `sent`) for both groups, the normal-event p95 next to it, and the count of falls that overtook an earlier normal event for the same user.

## Out of scope
Metrics endpoint (WI-08). Changing the two-lane tradeoff: falls overtaking the same user's normal events is deliberate.

## Invariants touched
I8, I18.

## Done when
```bash
make gateway                         # default settings
docker compose down -v && make service   # clean database (make reset arrives in WI-07)
MAX_IN_FLIGHT=50 make restart-service
npm run priority                     # verify/ priority script → high-priority p95 < 5 s for falls to other users
                                     #   high-priority p95 < 5 s for falls to flooded users
                                     #   normal-event p95 printed next to them; overtake count printed
```

The 5 s target holds for both groups: a fall to a flooded user goes into its own high lane, so the flood
only costs a slot wait (about 40 ms at cap 50). If the run misses 5 s, record the measured numbers in
RESULTS.md and BUILD_LOG.md and stop. Don't change the target.
