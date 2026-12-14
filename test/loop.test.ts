import assert from "node:assert/strict";
import { test } from "node:test";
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

test("a failing claim doesn't stop the loop; the next kick tries again", async () => {
  let claims = 0;
  const loop = new ClaimLoop<number>({
    claim: async () => {
      claims++;
      if (claims === 1) throw new Error("db down");
      return [];
    },
    process: async () => {},
    maxInFlight: 10,
    batch: 5,
    pollMs: 10_000,
  });
  loop.kick();
  await tick();
  loop.kick();
  await tick();
  assert.equal(claims, 2);
  loop.stop();
});
