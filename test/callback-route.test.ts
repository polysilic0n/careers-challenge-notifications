// POST /callbacks/gateway with an injected confirm; no database. I14: always 200.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApp } from "../api/app.js";
import { parseCallback, type ConfirmResult, type GatewayCallback } from "../core/callbacks.js";

async function withServer<T>(
  confirm: (cb: GatewayCallback) => Promise<ConfirmResult>,
  fn: (base: string) => Promise<T>,
): Promise<T> {
  const unused = async (): Promise<never> => {
    throw new Error("unused");
  };
  const server = createApp({
    checkDb: async () => {},
    ingest: unused,
    registerDevice: unused,
    deleteDevice: unused,
    confirmCallback: confirm,
  }).listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  try {
    const { port } = server.address() as AddressInfo;
    return await fn(`http://127.0.0.1:${port}/callbacks/gateway`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

async function post(url: string, body: string, contentType = "application/json") {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": contentType }, body });
  await res.body?.cancel();
  return res.status;
}

const gatewayBody = JSON.stringify({ event_id: "evt_1", device_token: "tok_1", delivered_at: 1765600000.25, status: "delivered" });

test("passes the gateway's callback through and answers 200", async () => {
  const seen: GatewayCallback[] = [];
  await withServer(
    async (cb) => {
      seen.push(cb);
      return { kind: "confirmed", previous_status: "in_flight", promoted: "evt_2", user_id: "u1", delivery_id: "7" };
    },
    async (url) => {
      assert.equal(await post(url, gatewayBody), 200);
    },
  );
  assert.deepEqual(seen, [{ event_id: "evt_1", device_token: "tok_1", delivered_at: 1765600000.25 }]);
});

test("answers 200 for unmatched and already-finished rows", async () => {
  for (const r of [{ kind: "unknown" }, { kind: "not_applied", status: "confirmed" }] as ConfirmResult[]) {
    await withServer(async () => r, async (url) => assert.equal(await post(url, gatewayBody), 200));
  }
});

test("answers 200 when the database fails", async () => {
  await withServer(
    async () => {
      throw new Error("connection refused");
    },
    async (url) => assert.equal(await post(url, gatewayBody), 200),
  );
});

test("answers 200 to malformed, incomplete, oversized or oddly typed bodies, without confirming", async () => {
  let calls = 0;
  await withServer(
    async () => {
      calls++;
      return { kind: "unknown" };
    },
    async (url) => {
      assert.equal(await post(url, "{not json"), 200);
      assert.equal(await post(url, JSON.stringify({ event_id: "evt_1" })), 200);
      assert.equal(await post(url, "[]"), 200);
      assert.equal(await post(url, ""), 200);
      assert.equal(await post(url, "x".repeat(20_000)), 200);
      assert.equal(await post(url, gatewayBody, "text/plain"), 200);
    },
  );
  assert.equal(calls, 1, "only the well-formed text/plain body reached confirm");
});

test("parseCallback: delivered_at as number or numeric string; anything else falls back to null", () => {
  const p = (o: unknown) => parseCallback(JSON.stringify(o));
  assert.deepEqual(p({ event_id: "e", device_token: "t", delivered_at: 12.5 }), {
    ok: true,
    value: { event_id: "e", device_token: "t", delivered_at: 12.5 },
  });
  assert.equal((p({ event_id: "e", device_token: "t", delivered_at: "12.5" }) as { value: GatewayCallback }).value.delivered_at, 12.5);
  for (const bad of [undefined, null, "yesterday", -1, 0, true, "1e400"]) {
    const r = p({ event_id: "e", device_token: "t", delivered_at: bad });
    assert.equal(r.ok, true);
    assert.equal((r as { value: GatewayCallback }).value.delivered_at, null, `delivered_at ${String(bad)}`);
  }
  assert.equal(p({ device_token: "t" }).ok, false);
  assert.equal(p({ event_id: "e", device_token: "" }).ok, false);
  assert.equal(parseCallback("nope").ok, false);
});
