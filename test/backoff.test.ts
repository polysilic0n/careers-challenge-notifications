import assert from "node:assert/strict";
import { test } from "node:test";
import { Backoff } from "../core/backoff.js";

test("doubles from the minimum up to the cap, and a success resets it", () => {
  const b = new Backoff(100, 1000);
  assert.equal(b.failing, false);
  assert.deepEqual([b.fail(), b.fail(), b.fail(), b.fail(), b.fail(), b.fail()], [100, 200, 400, 800, 1000, 1000]);
  assert.equal(b.failing, true);
  b.reset();
  assert.equal(b.failing, false);
  assert.equal(b.fail(), 100);
});

test("defaults: 100 ms to 5 s", () => {
  const b = new Backoff();
  const waits = Array.from({ length: 10 }, () => b.fail());
  assert.equal(waits[0], 100);
  assert.equal(Math.max(...waits), 5000);
});
