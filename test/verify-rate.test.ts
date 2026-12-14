import assert from "node:assert/strict";
import { test } from "node:test";
import type { Attempt } from "../verify/common.js";
import { deliveryRate } from "../verify/rate.js";

test("delivery rate excludes undelivered pairs on expired tokens; the eval's figure counts gateway pairs only", () => {
  const at = (event_id: string, token: string, status: number | string): Attempt => ({ event_id, token, status, received_at: 0 });
  const pairs = ["once", "gone410", "cancelled", "thenExpired"].map((e) => ({ event_id: e, token: e === "once" ? "t-ok" : "t-dead" }));
  const attempts = [
    at("once", "t-ok", 202),
    at("gone410", "t-dead", 500),
    at("gone410", "t-dead", 410),
    at("thenExpired", "t-dead", 202), // delivered, then its token expired: stays in both counts
    // "cancelled": token already invalidated, never sent, so the gateway has no attempt
  ];
  const r = deliveryRate(pairs, attempts, ["t-dead"]);
  // delivered: once, thenExpired; gone410 and cancelled leave the denominator; the eval sees 3 pairs
  assert.deepEqual(r, { delivered: 2, counted: 2, rate: 1, duplicates: 0, evalDelivered: 2, evalPairs: 3, evalRate: 2 / 3 });
});
