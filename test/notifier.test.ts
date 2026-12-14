import assert from "node:assert/strict";
import { test } from "node:test";
import { createNotifier } from "../core/notifier.js";

test("pokes within 10 ms fold into one NOTIFY; a later poke sends another", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let sent = 0;
  const n = createNotifier(async () => sent++, 10);

  n.poke();
  n.poke();
  n.poke();
  assert.equal(sent, 0, "nothing goes out synchronously, so never inside the caller's transaction");
  t.mock.timers.tick(9);
  assert.equal(sent, 0);
  t.mock.timers.tick(1);
  assert.equal(sent, 1);

  n.poke();
  t.mock.timers.tick(10);
  assert.equal(sent, 2);

  // 100 pokes over 50 ms: one NOTIFY per 10 ms window at most.
  for (let i = 0; i < 100; i++) {
    n.poke();
    t.mock.timers.tick(0.5);
  }
  t.mock.timers.tick(10);
  assert.ok(sent - 2 <= 6, `sent ${sent - 2}`);
  n.stop();
});

test("a failing NOTIFY never throws into the caller, and stop cancels a pending one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const n = createNotifier(async () => {
    calls++;
    throw new Error("db down");
  }, 10);
  n.poke();
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.equal(calls, 1);

  n.poke();
  n.stop();
  t.mock.timers.tick(20);
  n.poke();
  t.mock.timers.tick(20);
  assert.equal(calls, 1);
});
