# WI-01: Scaffold

## Goal
A runnable skeleton: Postgres, an `api` and a `worker` from one TypeScript codebase, the spec's schema, a health check, and the Makefile commands the grader will use to kill and restart the service.

## Scope
- `docker-compose.yml` with `postgres` (Postgres 17, data volume, healthcheck that gates the apps), `api` (port 8080) and `worker`, per spec "Local setup and verification".
- Containers reach the host gateway at `host.docker.internal:9000` (`extra_hosts: host-gateway` on Linux). Env: `CALLBACK_URL=http://localhost:8080/callbacks/gateway`, `AUTO_PROVISION_DEVICES` on.
- TypeScript on Node 22, Express, plain `pg`. Layout per the spec: `core/`, `api/`, `worker/`, `verify/`.
- Two entrypoints: `api` (runs migrations on start, serves `GET /health`) and `worker` (starts and idles).
- Migrations for the spec's "Data model": `events`, `devices`, `user_lanes`, `deliveries` (with `UNIQUE (event_id, device_token)`), `event_log`, plus the five indexes listed under "Indexes".
- `npm test` wired up (it may have no tests yet).
- Makefile targets (added beside Teton's, which stay unchanged):
  - `make service`: `docker compose up -d --build`
  - `make kill-service`: `docker compose kill -s SIGKILL api worker` (both at once)
  - `make restart-service`: `docker compose up -d api worker`

## Out of scope
Any endpoint other than `/health`; worker logic; `make reset`, `make verify` and `make chaos` (WI-07, WI-09).

## Invariants touched
I3 (unique constraint), I6 (claim index), I16 (`event_log` table), I17 (don't touch Teton's files; Makefile additions only).

## Done when
```bash
make service
curl -s -o /dev/null -w '%{http_code}\n' localhost:8080/health        # → 200
docker compose exec -T postgres psql -U postgres -c '\dt'              # → events, devices, user_lanes, deliveries, event_log
make kill-service && docker compose ps -a                              # → api and worker exited (137)
make restart-service
curl -s -o /dev/null -w '%{http_code}\n' localhost:8080/health        # → 200
```
