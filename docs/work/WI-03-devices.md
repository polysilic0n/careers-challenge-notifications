# WI-03: Devices

## Goal
Device registration and removal per spec "Ingest flow → Devices".

## Scope
- `POST /devices {user_id, token, platform}`: upsert the token, bump `registered_at`, clear `invalidated_at`.
- `DELETE /devices/{token}`: set `invalidated_at` and, in the same transaction, mark that token's open deliveries `cancelled`, taking the user's `user_lanes` lock and promoting the next event in the lane where the cancel finished the head event. Each change writes its `event_log` row (`cancelled`).

## Out of scope
410 handling (WI-04); fan-out to devices registered after an event (a snapshot by design).

## Invariants touched
I5, I7, I13 (`registered_at` is what a later 410 compares against), I15, I16.

## Done when
```bash
npm test   # → device tests pass: POST upserts, bumps registered_at, clears invalidated_at; DELETE sets
           #   invalidated_at, cancels the token's open rows, writes event_log, and promotes the lane's next event
```
