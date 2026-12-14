// Route behaviour of POST /devices and DELETE /devices/:token with injected deps; no database.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApp, type AppDeps } from "../api/app.js";
import { parseDevice, type DeleteResult, type DeviceRegistration, type RegisterResult } from "../core/devices.js";

const body = { user_id: "user_1", token: "tok_1", platform: "ios" };

async function withServer<T>(
  devices: Pick<AppDeps, "registerDevice" | "deleteDevice">,
  fn: (base: string) => Promise<T>,
): Promise<T> {
  const server = createApp({
    checkDb: async () => {},
    ingest: async () => {
      throw new Error("unused");
    },
    confirmCallback: async () => {
      throw new Error("unused");
    },
    ...devices,
  }).listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const unusedDelete = async (): Promise<DeleteResult> => {
  throw new Error("unused");
};
const unusedRegister = async (): Promise<RegisterResult> => {
  throw new Error("unused");
};

function post(base: string, payload: string, contentType = "application/json") {
  return fetch(`${base}/devices`, { method: "POST", headers: { "Content-Type": contentType }, body: payload });
}

test("parseDevice accepts the README shape, ignores extra fields, rejects empty or missing fields", () => {
  assert.deepEqual(parseDevice({ ...body, extra: 1 }), { ok: true, value: body });
  for (const bad of [
    null,
    [],
    "x",
    { ...body, user_id: "" },
    { ...body, token: undefined },
    { ...body, platform: 3 },
  ]) {
    assert.equal(parseDevice(bad).ok, false, JSON.stringify(bad));
  }
});

test("POST /devices: 400 on malformed JSON, bad fields or wrong content type, without touching the database", async () => {
  let called = false;
  await withServer(
    {
      registerDevice: async () => {
        called = true;
        return { kind: "created" };
      },
      deleteDevice: unusedDelete,
    },
    async (base) => {
      assert.equal((await post(base, "{nope")).status, 400);
      assert.equal((await post(base, JSON.stringify({ ...body, token: "" }))).status, 400);
      assert.equal((await post(base, JSON.stringify(body), "text/plain")).status, 400);
    },
  );
  assert.equal(called, false);
});

test("POST /devices maps results: created → 201, updated → 200, conflict → 409, database error → 503", async () => {
  const cases: [() => Promise<RegisterResult>, number][] = [
    [async () => ({ kind: "created" }), 201],
    [async () => ({ kind: "updated" }), 200],
    [async () => ({ kind: "conflict" }), 409],
    [
      async () => {
        throw new Error("connection refused");
      },
      503,
    ],
  ];
  for (const [impl, status] of cases) {
    let got: DeviceRegistration | undefined;
    await withServer(
      {
        registerDevice: (d) => {
          got = d;
          return impl();
        },
        deleteDevice: unusedDelete,
      },
      async (base) => {
        const res = await post(base, JSON.stringify(body));
        assert.equal(res.status, status);
        await res.body?.cancel();
      },
    );
    assert.deepEqual(got, body);
  }
});

test("DELETE /devices/:token passes the decoded token and maps results: 200, 404, 503", async () => {
  const cases: [() => Promise<DeleteResult>, number, unknown][] = [
    [async () => ({ kind: "invalidated", cancelled: 2 }), 200, { status: "invalidated", token: "auto:u 1:2", cancelled: 2 }],
    [async () => ({ kind: "not_found" }), 404, undefined],
    [
      async () => {
        throw new Error("connection refused");
      },
      503,
      undefined,
    ],
  ];
  for (const [impl, status, json] of cases) {
    let got: string | undefined;
    await withServer(
      {
        registerDevice: unusedRegister,
        deleteDevice: (t) => {
          got = t;
          return impl();
        },
      },
      async (base) => {
        const res = await fetch(`${base}/devices/${encodeURIComponent("auto:u 1:2")}`, { method: "DELETE" });
        assert.equal(res.status, status);
        if (json !== undefined) assert.deepEqual(await res.json(), json);
        else await res.body?.cancel();
      },
    );
    assert.equal(got, "auto:u 1:2");
  }
});
