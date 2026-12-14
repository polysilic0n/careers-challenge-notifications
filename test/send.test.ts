import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { AttemptInfo, RecordResult } from "../core/deliveries.js";
import { Gate } from "../core/gate.js";
import type { Action } from "../core/outcome.js";
import { createSender, type Claimed } from "../worker/send.js";

let requests = 0;
let server: http.Server;
let url: string;

before(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests++;
      res.writeHead(202).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const row = (): Claimed => ({
  id: "7",
  event_id: "evt_1",
  user_id: "u1",
  device_token: "tok",
  seq: "1",
  priority: 1,
  attempts: 2,
  title: "t",
  body: "b",
  claimed_at: new Date(),
  claimedMono: performance.now(),
});

const applied: RecordResult = { applied: true, invalidated: false, cancelled: [], promoted: [] };

function setup(mark: () => Promise<boolean>, record?: (a: Action, i: AttemptInfo) => Promise<RecordResult>) {
  const gate = new Gate(1);
  /** One entry per markOnWire call: "<id>/<attempts>". */
  const markCalls: string[] = [];
  const recorded: Action[] = [];
  const send = createSender({
    gate,
    push: { gatewayUrl: url, callbackUrl: "http://localhost:8080/callbacks/gateway" },
    markOnWire: async (d) => {
      markCalls.push(`${d.id}/${d.attempts}`);
      return mark();
    },
    record: async (_d, a, i) => {
      recorded.push(a);
      return record ? record(a, i) : applied;
    },
    workerId: "w1",
    extendLeaseAfterMs: 30,
    recordRetryDelaysMs: [1, 1, 1],
  });
  return { gate, send, markCalls, recorded };
}

/** Holds the gate's only slot for `ms`, then runs one send. */
async function slowGate(s: ReturnType<typeof setup>, ms: number) {
  const hold = await s.gate.acquire();
  const done = s.send(row());
  await new Promise((r) => setTimeout(r, ms));
  hold();
  await done;
}

test("a slow gate restarts the lease before connecting, then sends", async () => {
  const before = requests;
  const s = setup(async () => true);
  await slowGate(s, 60);
  assert.deepEqual(s.markCalls, ["7/2"], "guarded by this claim's id and attempts");
  assert.equal(requests - before, 1);
  assert.deepEqual(s.recorded, [{ status: "sent", kind: "sent" }]);
  assert.equal(s.gate.inUse, 0);
});

test("a slow gate whose wire mark matches nothing drops the send", async () => {
  const before = requests;
  const s = setup(async () => false);
  await slowGate(s, 60);
  assert.equal(s.markCalls.length, 1);
  assert.equal(requests - before, 0, "no request reached the gateway");
  assert.deepEqual(s.recorded, [], "nothing recorded: the row is no longer this claim's");
  assert.equal(s.gate.inUse, 0, "slot freed");
});

test("a wire mark that errors also drops the send", async () => {
  const before = requests;
  const s = setup(async () => {
    throw new Error("db down");
  });
  await slowGate(s, 60);
  assert.equal(requests - before, 0);
  assert.deepEqual(s.recorded, []);
  assert.equal(s.gate.inUse, 0);
});

test("a quick gate marks the attempt too, then sends", async () => {
  const before = requests;
  const s = setup(async () => true);
  await s.send(row());
  assert.deepEqual(s.markCalls, ["7/2"]);
  assert.equal(requests - before, 1);
  assert.equal(s.recorded.length, 1);
});

test("a quick gate whose wire mark matches nothing never reaches the gateway", async () => {
  const before = requests;
  const s = setup(async () => false);
  await s.send(row());
  assert.deepEqual(s.markCalls, ["7/2"]);
  assert.equal(requests - before, 0, "the sweeper took the row back; sending would be an unmarked attempt");
  assert.deepEqual(s.recorded, []);
  assert.equal(s.gate.inUse, 0);
});

test("no byte is sent before the wire mark has committed", async () => {
  const before = requests;
  let resolveMark!: (v: boolean) => void;
  const s = setup(() => new Promise<boolean>((r) => (resolveMark = r)));
  const done = s.send(row());
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(requests - before, 0, "still waiting on the mark");
  resolveMark(true);
  await done;
  assert.equal(requests - before, 1);
});

test("an outcome write that fails is retried with the same action and attempt info", async () => {
  let calls = 0;
  const infos: AttemptInfo[] = [];
  const s = setup(
    async () => true,
    async (_a, i) => {
      infos.push(i);
      if (++calls < 3) throw new Error("connection terminated");
      return applied;
    },
  );
  await s.send(row());
  assert.equal(calls, 3);
  assert.equal(new Set(s.recorded.map((a) => a.status)).size, 1);
  assert.equal(infos[0]!.outcome, "202");
  assert.deepEqual(infos[0], infos[2]);
});

test("an outcome write that keeps failing gives up without throwing", async () => {
  let calls = 0;
  const s = setup(
    async () => true,
    async () => {
      calls++;
      throw new Error("db down");
    },
  );
  await s.send(row());
  assert.equal(calls, 4, "first try plus three retries");
});
