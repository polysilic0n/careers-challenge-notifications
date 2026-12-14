// The sweep runner with injected sweeps and short intervals; no database. The SQL (lease_until < now() on
// Postgres's clock) is tested in test-integration/sweeper.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Backoff } from "../core/backoff.js";
import { Sweeper } from "../worker/sweep.js";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test("sweeps once per interval and kicks only when a sweep changed something", async () => {
  const results = [0, 2, 0];
  let sweeps = 0;
  let kicks = 0;
  const s = new Sweeper({
    sweep: async () => results[sweeps++] ?? 0,
    onChange: () => kicks++,
    intervalMs: 20,
  });
  s.start();
  assert.equal(sweeps, 0, "the first sweep waits one interval");
  await tick(70);
  await s.stop();
  assert.ok(sweeps >= 3, `sweeps ${sweeps}`);
  assert.equal(kicks, 1);
});

test("two sweeps never overlap, even when one outlasts the interval", async () => {
  let active = 0;
  let maxActive = 0;
  let sweeps = 0;
  const s = new Sweeper({
    sweep: async () => {
      sweeps++;
      active++;
      maxActive = Math.max(maxActive, active);
      await tick(30);
      active--;
      return 0;
    },
    onChange: () => {},
    intervalMs: 5,
  });
  s.start();
  await tick(100);
  await s.stop();
  assert.ok(sweeps >= 2, `sweeps ${sweeps}`);
  assert.equal(maxActive, 1);
});

test("a failing sweep backs off, then the interval resumes after a success", async () => {
  const at: number[] = [];
  const t0 = performance.now();
  let n = 0;
  const s = new Sweeper({
    sweep: async () => {
      at.push(performance.now() - t0);
      n++;
      if (n <= 2) throw new Error("db down");
      return 0;
    },
    onChange: () => {},
    intervalMs: 200,
    backoff: new Backoff(20, 1000),
  });
  s.start();
  await tick(320);
  await s.stop();
  // 200 (interval), +20 (back-off 1), +40 (back-off 2, success), then +200.
  assert.equal(at.length, 3, `sweeps at ${at.map(Math.round)}`);
  assert.ok(at[1]! - at[0]! < 60, `first retry after ${at[1]! - at[0]!} ms`);
  assert.ok(at[2]! - at[1]! < 90, `second retry after ${at[2]! - at[1]!} ms`);
});

test("stop waits for a sweep in progress and schedules no more", async () => {
  let sweeps = 0;
  let done = false;
  const s = new Sweeper({
    sweep: async () => {
      sweeps++;
      await tick(30);
      done = true;
      return 1;
    },
    onChange: () => {},
    intervalMs: 5,
  });
  s.start();
  await tick(15);
  await s.stop();
  assert.equal(done, true, "stop resolved only after the sweep finished");
  const after = sweeps;
  await tick(30);
  assert.equal(sweeps, after);
});
