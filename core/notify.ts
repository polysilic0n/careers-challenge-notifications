import { createHash } from "node:crypto";

/** A validated POST /notify body (README shape). */
export interface Notify {
  event_id: string;
  recipient_user_id: string;
  title: string;
  body: string;
  priority: "high" | "normal";
  occurred_at: string;
}

export type ParseResult = { ok: true; value: Notify } | { ok: false; errors: string[] };

// RFC 3339 / ISO-8601 date-time with a zone, e.g. 2026-05-23T18:53:49Z or …+02:00.
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function parseNotify(raw: unknown): ParseResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: ["body must be a JSON object"] };
  }
  const b = raw as Record<string, unknown>;
  const errors: string[] = [];

  for (const f of ["event_id", "recipient_user_id"] as const) {
    if (typeof b[f] !== "string" || (b[f] as string).length === 0) errors.push(`${f} must be a non-empty string`);
  }
  for (const f of ["title", "body"] as const) {
    if (typeof b[f] !== "string") errors.push(`${f} must be a string`);
  }
  if (b.priority !== "high" && b.priority !== "normal") errors.push('priority must be "high" or "normal"');
  if (
    typeof b.occurred_at !== "string" ||
    !ISO_DATE_TIME.test(b.occurred_at) ||
    Number.isNaN(Date.parse(b.occurred_at))
  ) {
    errors.push("occurred_at must be an ISO-8601 date-time with a zone");
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      event_id: b.event_id as string,
      recipient_user_id: b.recipient_user_id as string,
      title: b.title as string,
      body: b.body as string,
      priority: b.priority as "high" | "normal",
      occurred_at: b.occurred_at as string,
    },
  };
}

/** sha256 over the validated fields in a fixed order; a retry with the same payload hashes the same (I2). */
export function payloadHash(n: Notify): string {
  const canonical = JSON.stringify([
    n.event_id,
    n.recipient_user_id,
    n.title,
    n.body,
    n.priority,
    n.occurred_at,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * 1–3 deterministic stand-in tokens `auto:<user_id>:<n>` for a user who never had a device row (I5).
 * The count comes from a hash of the user id; the token embeds the id itself, so two users never share one
 * (`n` is a single digit, so everything before the last ':' is the user id).
 */
export function autoTokens(userId: string): string[] {
  const count = 1 + (createHash("sha256").update(userId).digest()[0]! % 3);
  return Array.from({ length: count }, (_, i) => `auto:${userId}:${i + 1}`);
}

export function priorityValue(p: Notify["priority"]): number {
  return p === "high" ? 1 : 0;
}
