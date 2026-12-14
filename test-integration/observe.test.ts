// Needs Postgres: `docker compose up -d postgres`, then `npm run test:integration`. Own database, like ingest.test.ts.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import express from "express";
import pg from "pg";
import { observeRouter } from "../api/observe.js";
import { ingest } from "../core/ingest.js";
import { migrate } from "../core/migrate.js";

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5433/postgres";
let pool: pg.Pool;
let server: ReturnType<express.Express["listen"]>;
let base: string;

before(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query("DROP DATABASE IF EXISTS notify_test_observe WITH (FORCE)");
  await admin.query("CREATE DATABASE notify_test_observe");
  await admin.end();
  pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, "/notify_test_observe") });
  await migrate(pool);
  server = express().use(observeRouter(pool)).listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end();
});

test("GET /events/:id returns the event, its deliveries and their timeline; 404 if unknown", async () => {
  await ingest(pool, { event_id: "evt_obs", recipient_user_id: "u1", title: "t", body: "b", priority: "high", occurred_at: "2026-12-14T00:00:00Z" }, { autoProvision: true });
  const body = await (await fetch(`${base}/events/evt_obs`)).json();
  assert.equal(body.event.event_id, "evt_obs");
  assert.ok(body.deliveries.length > 0);
  assert.deepEqual(body.event_log.map((r: { kind: string }) => r.kind), ["received", "fanned_out"]);
  assert.equal((await fetch(`${base}/events/evt_nope`)).status, 404);
});

test("GET /metrics serves every metric family in Prometheus text format", async () => {
  const res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
  const text = await res.text();
  for (const name of ["deliveries_open", "gateway_responses_5m", "gateway_latency_seconds", "gateway_connect_seconds",
    "sent_latency_seconds", "end_to_end_seconds", "log_events_total", "deliveries_stuck", "callbacks_per_202_5m"])
    assert.match(text, new RegExp(`^# TYPE notify_${name} `, "m"));
  assert.match(text, /^notify_log_events_total\{kind="lane_repaired"\} 0$/m);
});
