import assert from "node:assert/strict";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { test } from "node:test";
import { Gate, maxGateQueue } from "../core/gate.js";
import { push, type PushMessage } from "../core/gateway.js";

const msg: PushMessage = { event_id: "e1", device_token: "t1", title: "x", body: "y", priority: "high" };

test("at most `max` holders at once; a freed slot passes to the first waiter (I18)", async () => {
  const gate = new Gate(4);
  let holding = 0;
  let peak = 0;
  const order: number[] = [];
  await Promise.all(
    Array.from({ length: 20 }, async (_, i) => {
      const release = await gate.acquire();
      order.push(i);
      holding++;
      peak = Math.max(peak, holding);
      await new Promise((r) => setTimeout(r, 2 + (i % 3)));
      holding--;
      release();
    }),
  );
  assert.equal(peak, 4);
  assert.deepEqual(order, Array.from({ length: 20 }, (_, i) => i), "first come, first served");
  assert.equal(gate.inUse, 0);
  assert.equal(gate.waiting, 0);
});

test("releasing twice frees one slot only", async () => {
  const gate = new Gate(2);
  const a = await gate.acquire();
  await gate.acquire();
  a();
  a();
  assert.equal(gate.inUse, 1);
  // With a waiter: a second call must not hand over a second slot.
  const gate2 = new Gate(1);
  const r1 = await gate2.acquire();
  let got = 0;
  void gate2.acquire().then(() => got++);
  void gate2.acquire().then(() => got++);
  r1();
  r1();
  await new Promise((r) => setImmediate(r));
  assert.equal(got, 1);
  assert.equal(gate2.inUse, 1);
});

test("a freed slot goes to a waiting high-priority caller first, FIFO within each priority (I8)", async () => {
  const gate = new Gate(1);
  const hold = await gate.acquire("normal");
  const order: string[] = [];
  const wait = (name: string, p: "high" | "normal") =>
    gate.acquire(p).then((release) => {
      order.push(name);
      release();
    });
  const all = Promise.all([wait("n1", "normal"), wait("n2", "normal"), wait("h1", "high"), wait("h2", "high"), wait("n3", "normal")]);
  assert.equal(gate.waiting, 5);
  hold();
  await all;
  assert.deepEqual(order, ["h1", "h2", "n1", "n2", "n3"]);
  assert.equal(gate.inUse, 0);
  assert.equal(gate.waiting, 0);
});

test("push asks the gate with the message's priority", async () => {
  const gate = new Gate(1);
  const hold = await gate.acquire();
  const order: string[] = [];
  // beforeConnect says no, so nothing connects: only the order the gate grants slots in matters.
  const opts = { gatewayUrl: "http://127.0.0.1:1", callbackUrl: "http://x/cb" };
  const n = push(gate, { ...msg, priority: "normal" }, { ...opts, beforeConnect: async () => (order.push("normal"), false) });
  const h = push(gate, { ...msg, priority: "high" }, { ...opts, beforeConnect: async () => (order.push("high"), false) });
  hold();
  await Promise.all([n, h]);
  assert.deepEqual(order, ["high", "normal"]);
});

test("onRelease runs after every release, once the slot has passed on", async () => {
  const seen: [number, number][] = [];
  const gate: Gate = new Gate(1, () => seen.push([gate.inUse, gate.waiting]));
  const a = await gate.acquire();
  const b = gate.acquire();
  a();
  a(); // a second release is a no-op and doesn't call back again
  (await b)();
  assert.deepEqual(seen, [
    [1, 0],
    [0, 0],
  ]);
});

test("gate queue bound: every waiter starts within the lease even if each connect takes the full timeout", () => {
  assert.equal(maxGateQueue(4, 8000, 2000, 1000), 12);
  assert.equal(maxGateQueue(4, 8000, 2000, 0), 16);
  assert.equal(maxGateQueue(1, 2500, 2000, 1000), 0, "never negative, and 0 when one round doesn't fit");
  // Worst case for the last waiter (index n-1): floor((n-1)/slots)+1 full rounds before it gets a slot.
  for (const [slots, lease, ct, margin] of [[4, 8000, 2000, 1000], [3, 9000, 2000, 500], [2, 8000, 1500, 1000]] as const) {
    const n = maxGateQueue(slots, lease, ct, margin);
    assert.ok((Math.floor((n - 1) / slots) + 1) * ct <= lease - margin, `last waiter fits (${slots}, ${lease}, ${ct})`);
    assert.ok((Math.floor(n / slots) + 1) * ct > lease - margin, `one more would not (${slots}, ${lease}, ${ct})`);
  }
});

/** A socket that never finishes connecting, so only the connect timeout can end the attempt. */
const neverConnects = () => {
  const s = new net.Socket();
  (s as unknown as { connecting: boolean }).connecting = true;
  return s;
};

test("the 2 s connect timeout releases the slot exactly once", async () => {
  const gate = new Gate(2);
  const other = await gate.acquire(); // someone else's slot, which must stay held
  const out = await push(gate, msg, {
    gatewayUrl: "http://127.0.0.1:9",
    callbackUrl: "http://localhost:8080/callbacks/gateway",
    connectTimeoutMs: 50,
    createConnection: neverConnects,
  });
  assert.equal(out.kind, "connect_timeout");
  // A double release would have freed `other`'s slot too.
  assert.equal(gate.inUse, 1);
  // Let the destroyed socket's events run, then check again.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gate.inUse, 1);
  other();
  assert.equal(gate.inUse, 0);
});

test("connect error, success and skip each release the slot exactly once", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(202).end("{}"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const closed = net.createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const deadPort = (closed.address() as AddressInfo).port;
  await new Promise<void>((r) => closed.close(() => r()));
  try {
    const gate = new Gate(2);
    const other = await gate.acquire();
    const base = { callbackUrl: "http://localhost:8080/callbacks/gateway" };

    const refused = await push(gate, msg, { ...base, gatewayUrl: `http://127.0.0.1:${deadPort}` });
    assert.equal(refused.kind, "connect_error");
    assert.equal(gate.inUse, 1);

    const ok = await push(gate, msg, { ...base, gatewayUrl: `http://127.0.0.1:${port}` });
    assert.equal(ok.kind, "response");
    assert.equal(gate.inUse, 1);

    const skipped = await push(gate, msg, { ...base, gatewayUrl: `http://127.0.0.1:${port}`, beforeConnect: async () => false });
    assert.equal(skipped.kind, "skipped");
    assert.equal(gate.inUse, 1);

    await assert.rejects(
      push(gate, msg, {
        ...base,
        gatewayUrl: `http://127.0.0.1:${port}`,
        beforeConnect: async () => {
          throw new Error("db down");
        },
      }),
    );
    assert.equal(gate.inUse, 1);

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(gate.inUse, 1);
    other();
    assert.equal(gate.inUse, 0);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

/** True if a connect to 10.255.255.1 hangs here (it is unroutable on most networks), so the test can use it. */
async function blackHoleHangs(): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: "10.255.255.1", port: 9 });
    const t = setTimeout(() => {
      s.destroy();
      resolve(true);
    }, 400);
    s.once("error", () => {
      clearTimeout(t);
      resolve(false);
    });
    s.once("connect", () => {
      clearTimeout(t);
      s.destroy();
      resolve(false);
    });
  });
}

test("a host with two addresses gets the whole connect timeout, not Node's 250 ms per address (I11)", async (t) => {
  if (!(await blackHoleHangs())) {
    t.skip("10.255.255.1 doesn't hang on this network");
    return;
  }
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(202).end("{}"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    // First address hangs, second would answer. With Node's default the attempt moves on (or fails with
    // ETIMEDOUT) after 250 ms; with ours the first address keeps the whole 700 ms budget.
    const lookup = ((_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) =>
      cb(null, [
        { address: "10.255.255.1", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ])) as never;
    const t0 = performance.now();
    const out = await push(new Gate(1), msg, {
      gatewayUrl: `http://multi.test:${port}`,
      callbackUrl: "http://localhost:8080/callbacks/gateway",
      connectTimeoutMs: 700,
      lookup,
    });
    const took = performance.now() - t0;
    assert.equal(out.kind, "connect_timeout");
    assert.ok(took >= 690, `took ${took} ms`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("a request Node refuses to build releases its slot and comes back as invalid_request", async () => {
  const gate = new Gate(2);
  const other = await gate.acquire();
  // http.request throws synchronously on a protocol it doesn't speak.
  const out = await push(gate, msg, { gatewayUrl: "ftp://127.0.0.1:9", callbackUrl: "http://x/cb" });
  assert.equal(out.kind, "invalid_request");
  assert.equal((out as { code: string }).code, "ERR_INVALID_PROTOCOL");
  assert.equal(gate.inUse, 1, "only the other holder's slot is still in use");
  other();
  assert.equal(gate.inUse, 0);
});

test("a throw while building the request options (a lone surrogate in event_id) also releases the slot", async () => {
  const gate = new Gate(1);
  const out = await push(gate, { ...msg, event_id: "a\ud800" }, { gatewayUrl: "http://127.0.0.1:9", callbackUrl: "http://x/cb" });
  assert.equal(out.kind, "invalid_request");
  assert.equal(gate.inUse, 0);
});
