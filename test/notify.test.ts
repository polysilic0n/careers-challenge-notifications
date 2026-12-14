import assert from "node:assert/strict";
import { test } from "node:test";
import { autoTokens, parseNotify, payloadHash, type Notify } from "../core/notify.js";

const valid: Notify = {
  event_id: "evt_1",
  recipient_user_id: "user_1",
  title: "Fall detected, Room 14",
  body: "Please check immediately",
  priority: "high",
  occurred_at: "2026-05-23T18:53:49Z",
};

test("parseNotify accepts the README shape and ignores extra fields", () => {
  const r = parseNotify({ ...valid, extra: 1 });
  assert.deepEqual(r, { ok: true, value: valid });
  assert.ok(parseNotify({ ...valid, priority: "normal", occurred_at: "2026-05-23T18:53:49.123+02:00" }).ok);
});

test("parseNotify rejects malformed bodies", () => {
  const bad: unknown[] = [
    null,
    [],
    "x",
    { ...valid, event_id: "" },
    { ...valid, event_id: 5 },
    { ...valid, recipient_user_id: undefined },
    { ...valid, title: undefined },
    { ...valid, body: null },
    { ...valid, priority: "urgent" },
    { ...valid, priority: undefined },
    { ...valid, occurred_at: "yesterday" },
    { ...valid, occurred_at: "2026-05-23" },
    { ...valid, occurred_at: "2026-13-45T99:99:99Z" },
  ];
  for (const b of bad) assert.equal(parseNotify(b).ok, false, JSON.stringify(b));
});

test("payloadHash is stable and changes with every field", () => {
  assert.equal(payloadHash(valid), payloadHash({ ...valid }));
  for (const k of Object.keys(valid) as (keyof Notify)[]) {
    const changed = { ...valid, [k]: k === "priority" ? "normal" : `${valid[k]}x` } as Notify;
    assert.notEqual(payloadHash(changed), payloadHash(valid), k);
  }
});

test("autoTokens: deterministic, 1–3 per user, distinct across users", () => {
  const counts = new Set<number>();
  const all = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const t = autoTokens(`user_${i}`);
    assert.deepEqual(autoTokens(`user_${i}`), t);
    assert.ok(t.length >= 1 && t.length <= 3);
    counts.add(t.length);
    for (const tok of t) all.add(tok);
  }
  assert.deepEqual([...counts].sort(), [1, 2, 3]);
  // No token shared between two users.
  let total = 0;
  for (let i = 0; i < 200; i++) total += autoTokens(`user_${i}`).length;
  assert.equal(all.size, total);
});
