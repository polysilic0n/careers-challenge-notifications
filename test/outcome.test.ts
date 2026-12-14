import assert from "node:assert/strict";
import { test } from "node:test";
import { backoffMs, classify, retryAfterMs } from "../core/outcome.js";
import type { GatewayResult } from "../core/gateway.js";

const HIGH = 1;
const NORMAL = 0;
const res = (status: number, retryAfter: string | null = null): GatewayResult => ({ kind: "response", status, retryAfter });
const max = () => 0.999999;
const zero = () => 0;

test("outcome table: 202 sent, 410 expired, other 4xx dead, 5xx and network trouble retry (I12)", () => {
  assert.deepEqual(classify(res(202), 1, NORMAL, zero), { status: "sent", kind: "sent" });
  assert.deepEqual(classify(res(410), 1, NORMAL, zero), { status: "expired", kind: "token_expired", reason: "410" });
  for (const s of [400, 401, 403, 404, 413, 422]) {
    assert.deepEqual(classify(res(s), 1, NORMAL, zero), { status: "dead", kind: "dead", reason: String(s) }, String(s));
  }
  for (const s of [500, 502, 503, 504]) {
    const a = classify(res(s), 1, NORMAL, zero);
    assert.equal(a.status, "retry_wait", String(s));
    assert.equal(a.kind, "retry_scheduled");
  }
  for (const r of [
    { kind: "timeout" },
    { kind: "connect_timeout" },
    { kind: "connect_error", code: "ECONNREFUSED" },
    { kind: "error", code: "ECONNRESET" },
  ] as GatewayResult[]) {
    assert.equal(classify(r, 1, HIGH, zero).status, "retry_wait", r.kind);
  }
});

test("statuses a gateway shouldn't send (1xx, 3xx, 6xx), and requests we couldn't build, retry; only 410 and other 4xx stop (I12)", () => {
  for (const s of [100, 301, 302, 307, 600, 999]) {
    assert.equal(classify(res(s), 1, NORMAL, zero).status, "retry_wait", String(s));
  }
  assert.deepEqual(classify({ kind: "invalid_request", code: "ERR_INVALID_URL" }, 1, HIGH, zero), {
    status: "retry_wait",
    kind: "retry_scheduled",
    delayMs: 0,
    reason: "invalid request: ERR_INVALID_URL",
  });
});

test("retryable outcomes retry forever: still retry_wait after 10,000 attempts", () => {
  for (const r of [res(503), { kind: "timeout" } as GatewayResult, res(429)]) {
    assert.equal(classify(r, 10_000, NORMAL, max).status, "retry_wait");
  }
});

test("429 waits Retry-After for that delivery, with its own timeline kind", () => {
  assert.deepEqual(classify(res(429, "1"), 3, HIGH, max), {
    status: "retry_wait",
    kind: "rate_limited",
    delayMs: 1000,
    reason: "429",
  });
  assert.equal((classify(res(429, "7"), 1, NORMAL, max) as { delayMs: number }).delayMs, 7000);
  // Back-off doesn't apply: attempts don't change the wait.
  assert.equal((classify(res(429, "2"), 30, NORMAL, max) as { delayMs: number }).delayMs, 2000);
});

test("Retry-After: seconds, HTTP date, and a 1 s default when missing or unreadable", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  assert.equal(retryAfterMs("3", now), 3000);
  assert.equal(retryAfterMs(" 0 ", now), 0);
  assert.equal(retryAfterMs("Sun, 13 Dec 2026 12:00:05 GMT", now), 5000);
  assert.equal(retryAfterMs("Sun, 13 Dec 2026 11:00:00 GMT", now), 0, "a past date means now");
  assert.equal(retryAfterMs(null, now), 1000);
  assert.equal(retryAfterMs("soon", now), 1000);
  assert.equal(retryAfterMs("-5", now), 1000);
});

test("back-off is full jitter: rand × min(cap, 50 ms × 2^attempts), cap 1 s high, 2 s normal", () => {
  assert.equal(backoffMs(1, NORMAL, zero), 0);
  assert.equal(backoffMs(1, NORMAL, () => 0.5), 50);
  assert.equal(backoffMs(3, HIGH, () => 0.5), 200);
  assert.ok(Math.abs(backoffMs(1, NORMAL, max) - 100) < 0.01);
  assert.ok(Math.abs(backoffMs(4, NORMAL, max) - 800) < 0.01);
  // Caps.
  assert.ok(Math.abs(backoffMs(10, HIGH, max) - 1000) < 0.01);
  assert.ok(Math.abs(backoffMs(10, NORMAL, max) - 2000) < 0.01);
  assert.ok(Math.abs(backoffMs(5000, NORMAL, max) - 2000) < 0.01, "2^5000 overflows to Infinity; the cap holds");
  // Random draws stay in [0, bound).
  for (let i = 0; i < 1000; i++) {
    const v = backoffMs(2, NORMAL, Math.random);
    assert.ok(v >= 0 && v < 200);
  }
});

test("after a timeout, or a break after the request went out, wait at least 1 s (I11)", () => {
  for (const r of [{ kind: "timeout" }, { kind: "error", code: "ECONNRESET" }] as GatewayResult[]) {
    assert.equal((classify(r, 1, HIGH, zero) as { delayMs: number }).delayMs, 1000, r.kind);
    assert.ok(Math.abs((classify(r, 10, NORMAL, max) as { delayMs: number }).delayMs - 2000) < 0.01, r.kind);
  }
  // Nothing reached the gateway: plain back-off, no 1 s floor.
  assert.equal((classify({ kind: "connect_timeout" }, 1, HIGH, zero) as { delayMs: number }).delayMs, 0);
  assert.equal((classify({ kind: "connect_error", code: "ECONNREFUSED" }, 1, HIGH, zero) as { delayMs: number }).delayMs, 0);
  assert.equal((classify(res(503), 1, HIGH, zero) as { delayMs: number }).delayMs, 0);
});
