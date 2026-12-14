import assert from "node:assert/strict";
import { test } from "node:test";
import { Backoff } from "../core/backoff.js";
import { ClaimLoop } from "../worker/loop.js";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** A process() whose tasks finish only when the test says so. */
function controlled() {
  const pending: (() => void)[] = [];
  return {
    pending,
    process: () => new Promise<void>((r) => pending.push(r)),
    finishOne: () => pending.shift()?.(),
  };
}

test("never claims past the free slots, and a finished send claims again at once", async () => {
  const limits: number[] = [];
  const p = controlled();
  let supply = 10;
  const loop = new ClaimLoop<number>({
    claim: async (limit) => {
      limits.push(limit);
      const n = Math.min(limit, supply);
      supply -= n;
      return Array.from({ length: n }, (_, i) => i);
    },
    process: p.process,
    maxInFlight: 3,
    batch: 50,
    pollMs: 10_000,
  });
  loop.kick();
  await tick();
  assert.deepEqual(limits, [3]);
  assert.equal(loop.active, 3);

  loop.kick();
  loop.kick();
  await tick();
  assert.deepEqual(limits, [3], "full: kicks don't claim");

  p.finishOne();
  await tick();
  assert.deepEqual(limits, [3, 1], "the finished send triggered a claim for its slot");
  assert.equal(loop.active, 3);
  loop.stop();
});

test("a full claim polls again after pollMs without any kick", async () => {
  let claims = 0;
  const loop = new ClaimLoop<number>({
    claim: async (limit) => {
      claims++;
      return Array.from({ length: limit }, (_, i) => i);
    },
    process: () => new Promise(() => {}),
    maxInFlight: 1000,
    batch: 2,
    pollMs: 20,
  });
  loop.kick();
  await tick();
  assert.equal(claims, 1);
  await tick(70);
  assert.ok(claims >= 3, `claims ${claims}`);
  loop.stop();
  const after = claims;
  await tick(50);
  assert.equal(claims, after, "stop ends polling");
});

test("a claim that comes back short waits for a kick", async () => {
  let claims = 0;
  const loop = new ClaimLoop<number>({
    claim: async () => {
      claims++;
      return [1];
    },
    process: () => new Promise(() => {}),
    maxInFlight: 1000,
    batch: 50,
    pollMs: 5,
  });
  loop.kick();
  await tick(40);
  assert.equal(claims, 1);
  loop.stop();
});

test("kicks during a claim fold into one more claim", async () => {
  let claims = 0;
  let open: (() => void) | null = null;
  const loop = new ClaimLoop<number>({
    claim: async () => {
      claims++;
      await new Promise<void>((r) => (open = r));
      return [];
    },
    process: async () => {},
    maxInFlight: 10,
    batch: 5,
    pollMs: 10_000,
  });
  loop.kick();
  for (let i = 0; i < 5; i++) loop.kick();
  await tick();
  assert.equal(claims, 1, "one claim at a time");
  open!();
  await tick();
  assert.equal(claims, 2, "five kicks, one extra claim");
  open!();
  await tick();
  assert.equal(claims, 2);
  loop.stop();
});

test("a failing claim backs off: kicks are ignored, then the loop claims again by itself", async () => {
  let claims = 0;
  let fail = 2;
  const loop = new ClaimLoop<number>({
    claim: async () => {
      claims++;
      if (fail > 0) {
        fail--;
        throw new Error("db down");
      }
      return [];
    },
    process: async () => {},
    maxInFlight: 10,
    batch: 5,
    pollMs: 10_000,
    backoff: new Backoff(30, 1000),
  });
  loop.kick();
  await tick();
  assert.equal(claims, 1);
  loop.kick();
  loop.kick();
  await tick(10);
  assert.equal(claims, 1, "kicks during the back-off don't claim");
  await tick(35);
  assert.equal(claims, 2, "first retry after 30 ms, failed again");
  await tick(35);
  assert.equal(claims, 2, "second wait is 60 ms");
  await tick(40);
  assert.equal(claims, 3, "second retry succeeded");
  loop.kick();
  await tick();
  assert.equal(claims, 4, "after a success, kicks claim at once again");
  loop.stop();
});

test("stop cancels a pending back-off retry", async () => {
  let claims = 0;
  const loop = new ClaimLoop<number>({
    claim: async () => {
      claims++;
      throw new Error("db down");
    },
    process: async () => {},
    maxInFlight: 10,
    batch: 5,
    pollMs: 10_000,
    backoff: new Backoff(10, 10),
  });
  loop.kick();
  await tick();
  loop.stop();
  await tick(40);
  assert.equal(claims, 1);
});

test("backpressure binds normal rows only: falls are claimed first, normals up to the gate's room", async (t) => {
  const calls: [number, boolean][] = [];
  let room = 3;
  const loop = new ClaimLoop<number>({
    claim: async (limit, highOnly) => {
      calls.push([limit, highOnly]);
      // One fall ready; it joins the gate queue, which takes one unit of room.
      if (highOnly) {
        room -= 1;
        return [1];
      }
      return Array.from({ length: limit }, (_, i) => i);
    },
    process: () => new Promise(() => {}),
    maxInFlight: 1500,
    batch: 50,
    pollMs: 10_000,
    room: () => room,
  });
  t.after(() => loop.stop()); // a failing assertion must not leave the poll timer running
  loop.kick();
  await tick();
  assert.deepEqual(
    calls,
    [
      [50, true],
      [2, false],
    ],
    "falls first, unbounded by room; then normals up to the room the falls left",
  );
  loop.stop();
});

test("a full gate queue of normal sends doesn't stop a high claim (WI-06b)", async (t) => {
  const calls: [number, boolean][] = [];
  const loop = new ClaimLoop<number>({
    claim: async (limit, highOnly) => {
      calls.push([limit, highOnly]);
      return highOnly ? [7] : Array.from({ length: limit }, (_, i) => i);
    },
    process: () => new Promise(() => {}),
    maxInFlight: 1500,
    batch: 50,
    pollMs: 10_000,
    room: () => 0, // 12 normal sends already waiting at the gate
  });
  loop.kick();
  await tick();
  assert.deepEqual(calls, [[50, true]], "the fall is claimed; no normal claim at room 0");
  assert.equal(loop.active, 1);
  loop.stop();
});

test("when the gate has room for a whole batch, one claim as before (high first inside the statement)", async (t) => {
  const calls: [number, boolean][] = [];
  const loop = new ClaimLoop<number>({
    claim: async (limit, highOnly) => {
      calls.push([limit, highOnly]);
      return [];
    },
    process: () => new Promise(() => {}),
    maxInFlight: 1500,
    batch: 50,
    pollMs: 10_000,
    room: () => 12 + 50,
  });
  t.after(() => loop.stop());
  loop.kick();
  await tick();
  assert.deepEqual(calls, [[50, false]]);
  loop.stop();
});

test("a high claim still respects the in-flight cap", async (t) => {
  const calls: [number, boolean][] = [];
  const loop = new ClaimLoop<number>({
    claim: async (limit, highOnly) => {
      calls.push([limit, highOnly]);
      return Array.from({ length: limit }, (_, i) => i);
    },
    process: () => new Promise(() => {}),
    maxInFlight: 3,
    batch: 50,
    pollMs: 10_000,
    room: () => 0,
  });
  t.after(() => loop.stop());
  loop.kick();
  await tick();
  assert.deepEqual(calls, [[3, true]], "capped at the free slots; nothing left for normals");
  loop.kick();
  await tick();
  assert.equal(calls.length, 1, "full: no claim at all");
  loop.stop();
});
