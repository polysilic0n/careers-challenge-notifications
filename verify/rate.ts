/** Delivery rate, ours and the eval's (`eval/run.py` `score()`), from our pairs and the gateway's attempts. */
import type { Attempt } from "./common.js";

export const pairKey = (eventId: string, token: string) => `${eventId}\u0000${token}`;

/** Ours: our pairs with a 202 ÷ our pairs, minus undelivered pairs on expired tokens. Eval's: over gateway pairs. */
export function deliveryRate(dbPairs: { event_id: string; token: string }[], attempts: Attempt[], expired: string[]) {
  const n202 = new Map<string, number>();
  for (const a of attempts) n202.set(pairKey(a.event_id, a.token), (n202.get(pairKey(a.event_id, a.token)) ?? 0) + +(a.status === 202));
  const dead = new Set(expired);
  const ok = dbPairs.map((p) => ({ ok: (n202.get(pairKey(p.event_id, p.token)) ?? 0) > 0, dead: dead.has(p.token) }));
  const delivered = ok.filter((p) => p.ok).length;
  const counted = ok.filter((p) => p.ok || !p.dead).length;
  const evalDelivered = [...n202.values()].filter((c) => c > 0).length;
  return {
    delivered, counted, rate: delivered / Math.max(counted, 1),
    duplicates: [...n202.values()].filter((c) => c > 1).length,
    evalDelivered, evalPairs: n202.size, evalRate: evalDelivered / Math.max(n202.size, 1),
  };
}
