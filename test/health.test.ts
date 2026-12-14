import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApp } from "../api/app.js";

async function getHealth(checkDb: () => Promise<void>): Promise<number> {
  const server = createApp({ checkDb, ingest: async () => ({ kind: "duplicate" }), registerDevice: async () => { throw new Error("unused"); }, deleteDevice: async () => { throw new Error("unused"); }, confirmCallback: async () => { throw new Error("unused"); } }).listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    await res.body?.cancel();
    return res.status;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("GET /health is 200 when the database answers", async () => {
  assert.equal(await getHealth(async () => {}), 200);
});

test("GET /health is 503 when the database is down", async () => {
  assert.equal(
    await getHealth(async () => {
      throw new Error("connect ECONNREFUSED");
    }),
    503,
  );
});
