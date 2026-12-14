import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Gate } from "../core/gate.js";
import { push, type PushMessage } from "../core/gateway.js";

// An in-process stub that answers per device_token. Not the mock gateway: no randomness, no Python.
interface Seen {
  body: Record<string, unknown>;
  headers: http.IncomingHttpHeaders;
}
const seen: Seen[] = [];
let held: http.ServerResponse[] = [];
let releaseSlow: (() => void) | null = null;
let server: http.Server;
let url: string;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      seen.push({ body, headers: req.headers });
      switch (body.device_token) {
        case "ok":
          res.writeHead(202, { "Content-Type": "application/json" }).end('{"status":"queued"}');
          return;
        case "gone":
          res.writeHead(410).end('{"error":"token expired"}');
          return;
        case "limited":
          res.writeHead(429, { "Retry-After": "1" }).end('{"error":"rate limited"}');
          return;
        case "flaky":
          res.writeHead(503).end('{"error":"transient"}');
          return;
        case "slow":
          releaseSlow = () => res.writeHead(202).end("{}");
          return;
        case "drop":
          held.push(res); // never answered
          return;
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  for (const r of held) r.destroy();
  held = [];
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

const msg = (token: string): PushMessage => ({
  event_id: `evt_${token}`,
  device_token: token,
  title: "Fall detected",
  body: "Room 14",
  priority: "high",
});
const opts = () => ({ gatewayUrl: url, callbackUrl: "http://localhost:8080/callbacks/gateway" });

test("one request per token with callback_url, event_id and the collapse id", async () => {
  const out = await push(new Gate(4), msg("ok"), opts());
  assert.equal(out.kind, "response");
  assert.equal((out as { status: number }).status, 202);
  const s = seen.find((x) => x.body.device_token === "ok")!;
  assert.deepEqual(s.body, {
    device_token: "ok",
    event_id: "evt_ok",
    callback_url: "http://localhost:8080/callbacks/gateway",
    title: "Fall detected",
    body: "Room 14",
    priority: "high",
    collapse_id: "evt_ok",
  });
  assert.equal(s.headers["apns-collapse-id"], "evt_ok");
  assert.ok((out as { connectMs: number }).connectMs >= 0);
});

test("any event_id goes out: the collapse-id header is percent-encoded, the body keeps the raw id", async () => {
  const gate = new Gate(1);
  for (const id of ["跌倒-1", "line\nbreak", "emoji 🚨", "evt_plain-1.x~"]) {
    const m = { ...msg("ok"), event_id: id };
    const out = await push(gate, m, opts());
    assert.equal(out.kind, "response", id);
    const s = seen.at(-1)!;
    assert.equal(s.body.event_id, id);
    assert.equal(s.body.collapse_id, id);
    assert.equal(s.headers["apns-collapse-id"], encodeURIComponent(id));
  }
  assert.equal(seen.at(-1)!.headers["apns-collapse-id"], "evt_plain-1.x~", "ordinary ids are unchanged");
  assert.equal(gate.inUse, 0);
});

test("410, 429 with Retry-After, and 503 come back as statuses", async () => {
  const gate = new Gate(4);
  assert.deepEqual(pick(await push(gate, msg("gone"), opts())), { kind: "response", status: 410, retryAfter: null });
  assert.deepEqual(pick(await push(gate, msg("limited"), opts())), { kind: "response", status: 429, retryAfter: "1" });
  assert.deepEqual(pick(await push(gate, msg("flaky"), opts())), { kind: "response", status: 503, retryAfter: null });
});

test("no status within the response timeout is a timeout, and the connection is closed", async () => {
  const t0 = performance.now();
  const out = await push(new Gate(4), msg("drop"), { ...opts(), responseTimeoutMs: 100 });
  assert.equal(out.kind, "timeout");
  const took = performance.now() - t0;
  assert.ok(took >= 95 && took < 1000, `took ${took} ms`);
});

test("the gate slot covers connecting only: it is free while the response is pending", async () => {
  const gate = new Gate(1);
  const pending = push(gate, msg("slow"), opts());
  while (!releaseSlow) await new Promise((r) => setTimeout(r, 5));
  assert.equal(gate.inUse, 0, "slot released on connect, before the response");
  releaseSlow();
  assert.equal(((await pending) as { status: number }).status, 202);
});

function pick(o: Awaited<ReturnType<typeof push>>) {
  if (o.kind !== "response") return o;
  return { kind: o.kind, status: o.status, retryAfter: o.retryAfter };
}
