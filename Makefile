# Convenience targets. Requires Python 3.10+, no pip dependencies.

PYTHON ?= python3
GATEWAY_URL ?= http://localhost:9000
SERVICE_URL ?= http://localhost:8080

.PHONY: help gateway example smoke baseline burst adversarial reset health

help:
	@echo "Targets:"
	@echo "  gateway        run the mock push gateway on :9000"
	@echo "  example        run the example stub service on :8080 (replace with yours)"
	@echo "  smoke          run the smoke scenario against \$$SERVICE_URL"
	@echo "  baseline       run the baseline scenario"
	@echo "  burst          run the burst scenario"
	@echo "  adversarial    run the adversarial scenario (restart gateway with high failure rates first)"
	@echo "  reset          clear the gateway's in-memory state and our database"
	@echo "  health         check the gateway is up"
	@echo
	@echo "Override SERVICE_URL=... to point eval at your service."

gateway:
	$(PYTHON) mock_gateway/server.py

example:
	$(PYTHON) example_solution/service.py

smoke:
	$(PYTHON) eval/run.py smoke --target $(SERVICE_URL)

baseline:
	$(PYTHON) eval/run.py baseline --target $(SERVICE_URL)

burst:
	$(PYTHON) eval/run.py burst --target $(SERVICE_URL)

adversarial:
	@echo "Make sure the gateway is restarted with:"
	@echo "  FAIL_5XX_RATE=0.3 DROP_RATE=0.1 make gateway"
	$(PYTHON) eval/run.py adversarial --target $(SERVICE_URL)

# WI-07: also wipes our database, so no run inherits dead tokens. No RESTART IDENTITY: a worker's late write
# from the old run matches by delivery id, so ids must never be reused.
reset:
	curl -s -X POST $(GATEWAY_URL)/_reset; echo
	docker compose exec -T postgres psql -q -U postgres -c "TRUNCATE events, devices, user_lanes, deliveries, event_log"

health:
	curl -s $(GATEWAY_URL)/_health; echo

# Service lifecycle (WI-01). Teton's targets above are unchanged.
.PHONY: service kill-service restart-service

service:
	docker compose up -d --build

kill-service:
	docker compose kill -s SIGKILL api worker

restart-service:
	docker compose up -d api worker

# Verifier (WI-07): make verify SCENARIO=smoke [GATEWAY="FAIL_5XX_RATE=0.3 DROP_RATE=0.1"]
.PHONY: verify

verify:
	SCENARIO=$(SCENARIO) GATEWAY="$(GATEWAY)" npm run verify --silent

# App on the host (WI-07): api and worker as Node processes, Postgres still in Docker. Keep the app on the same
# side of Docker as the gateway: Docker Desktop's host.docker.internal forwarding stalls connects (WI-06).
.PHONY: service-host kill-service-host restart-service-host

HOST_ENV = DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres GATEWAY_URL=http://localhost:9000 \
	CALLBACK_URL=http://localhost:8080/callbacks/gateway AUTO_PROVISION_DEVICES=true PORT=8080

service-host:
	docker compose stop api worker
	docker compose up -d --wait postgres
	npm run build --silent
	$(MAKE) restart-service-host

# The API runs migrations, so the worker starts once /health answers.
restart-service-host:
	mkdir -p run
	$(HOST_ENV) nohup node dist/api/main.js >> run/api.log 2>&1 & echo $$! > run/api.pid
	for i in $$(seq 50); do curl -sf localhost:8080/health >/dev/null && break; sleep 0.2; done; curl -sf localhost:8080/health >/dev/null
	$(HOST_ENV) nohup node dist/worker/main.js >> run/worker.log 2>&1 & echo $$! > run/worker.pid

kill-service-host:
	kill -9 $$(cat run/api.pid) $$(cat run/worker.pid)
