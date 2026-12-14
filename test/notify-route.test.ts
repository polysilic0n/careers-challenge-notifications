import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApp } from "../api/app.js";
import type { IngestResult } from "../core/ingest.js";
import type { Notify } from "../core/notify.js";

const body = {
  event_id: "evt_1",
  recipient_user_id: "user_1",
  title: "t",
  body: "b",
  priority: "normal",
  occurred_at: "2026-12-13T00:00:00Z",
};

async function withServer<T>(ingest: (n: Notify) => Promise<IngestResult>, fn: (url: string) => Promise<T>) {
  const server = createApp({ checkDb: async () => {}, ingest, registerDevice: async () => { throw new Error("unused"); }, deleteDevice: async () => { throw new Error("unused"); }, confirmCallback: async () => { throw new Error("unused"); } }).listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    return await fn(`http://127.0.0.1:${port}/notify`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function post(url: string, payload: string, contentType = "application/json") {
  return fetch(url, { method: "POST", headers: { "Content-Type": contentType }, body: payload });
}

test("400 on malformed JSON, missing fields, bad priority, wrong content type", async () => {
  let called = false;
  await withServer(
    async () => {
      called = true;
      return { kind: "duplicate" };
    },
    async (url) => {
      assert.equal((await post(url, "{not json")).status, 400);
      assert.equal((await post(url, JSON.stringify({ ...body, event_id: undefined }))).status, 400);
      assert.equal((await post(url, JSON.stringify({ ...body, priority: "urgent" }))).status, 400);
      assert.equal((await post(url, JSON.stringify(body), "text/plain")).status, 400);
    },
  );
  assert.equal(called, false);
});

test("maps ingest results: accepted → 202, duplicate → 202, conflict → 409", async () => {
  const cases: [IngestResult, number, string | undefined][] = [
    [{ kind: "accepted", seq: 1, deliveries: 2, ready: true }, 202, "accepted"],
    [{ kind: "duplicate" }, 202, "duplicate"],
    [{ kind: "conflict" }, 409, undefined],
  ];
  for (const [result, status, s] of cases) {
    await withServer(
      async () => result,
      async (url) => {
        const res = await post(url, JSON.stringify(body));
        assert.equal(res.status, status);
        const json = (await res.json()) as { status?: string };
        assert.equal(json.status, s);
      },
    );
  }
});

test("I1: 503 when ingest fails (database down), never a 2xx", async () => {
  await withServer(
    async () => {
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    },
    async (url) => {
      const res = await post(url, JSON.stringify(body));
      assert.equal(res.status, 503);
      await res.body?.cancel();
    },
  );
});

test("I1: no response until ingest (the commit) resolves", async () => {
  let commit!: (r: IngestResult) => void;
  const pending = new Promise<IngestResult>((resolve) => (commit = resolve));
  await withServer(
    () => pending,
    async (url) => {
      let responded = false;
      const req = post(url, JSON.stringify(body)).then((r) => {
        responded = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(responded, false, "responded before commit");
      commit({ kind: "accepted", seq: 1, deliveries: 1, ready: true });
      const res = await req;
      assert.equal(res.status, 202);
      await res.body?.cancel();
    },
  );
});
