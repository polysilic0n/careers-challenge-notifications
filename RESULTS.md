# Results

One row per measured run.

| Date | Commit | Scenario | Gateway settings | Numbers |
| --- | --- | --- | --- | --- |
| 2026-12-13 | 94917a4 | WI-02 dedup storm: 100 events × 3 concurrent POSTs, 10 users | gateway not involved (ingest only) | 300 × 202, 0 non-2xx; 100 `events` rows; 0 duplicate (event, token) pairs; each user's lane has seq 1..10; 200 `duplicate_notify` log rows; 0 api error logs |
