import type { GatewayResult } from "./gateway.js";

/** The status change one gateway result calls for (spec "Failure handling"). */
export type Action =
  | { status: "sent"; kind: "sent" }
  | { status: "retry_wait"; kind: "retry_scheduled" | "rate_limited"; delayMs: number; reason: string }
  | { status: "expired"; kind: "token_expired"; reason: string }
  | { status: "dead"; kind: "dead"; reason: string };

export const BACKOFF_BASE_MS = 50;
export const BACKOFF_CAP_HIGH_MS = 1000;
export const BACKOFF_CAP_NORMAL_MS = 2000;
/** I11: after a timeout, wait at least this long so a late callback can confirm the row first. */
export const MIN_WAIT_AFTER_TIMEOUT_MS = 1000;
/** Retry-After missing or unreadable. The mock always sends "1" (mock_gateway/server.py:161). */
export const DEFAULT_RETRY_AFTER_MS = 1000;

/** Full jitter: rand(0, min(cap, 50 ms × 2^attempts)), cap 1 s for high, 2 s for normal. */
export function backoffMs(attempts: number, priority: number, rand: () => number): number {
  const cap = priority > 0 ? BACKOFF_CAP_HIGH_MS : BACKOFF_CAP_NORMAL_MS;
  return rand() * Math.min(cap, BACKOFF_BASE_MS * 2 ** attempts);
}

/** Retry-After as delta-seconds or an HTTP date, in ms from `nowMs`; the default if absent or unreadable. */
export function retryAfterMs(raw: string | null, nowMs: number = Date.now()): number {
  if (raw === null) return DEFAULT_RETRY_AFTER_MS;
  const v = raw.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  // HTTP dates have a weekday and month name; without letters, Date.parse would read "-5" as year −5.
  const at = /[A-Za-z]/.test(v) ? Date.parse(v) : NaN;
  if (!Number.isNaN(at)) return Math.max(0, at - nowMs);
  return DEFAULT_RETRY_AFTER_MS;
}

/**
 * Maps one result to its action. `attempts` is the row's count after this claim; `rand` returns [0, 1).
 * Only 410 and other 4xx stop retries (I12); everything retryable retries forever.
 */
export function classify(
  result: GatewayResult,
  attempts: number,
  priority: number,
  rand: () => number = Math.random,
  nowMs: number = Date.now(),
): Action {
  const retry = (reason: string, minMs = 0): Action => ({
    status: "retry_wait",
    kind: "retry_scheduled",
    delayMs: Math.max(minMs, backoffMs(attempts, priority, rand)),
    reason,
  });

  switch (result.kind) {
    case "timeout":
      return retry("timeout", MIN_WAIT_AFTER_TIMEOUT_MS);
    // Broken after the request went out: the gateway may have accepted it, so treat it like a timeout.
    case "error":
      return retry(`connection error after connect: ${result.code}`, MIN_WAIT_AFTER_TIMEOUT_MS);
    case "connect_timeout":
      return retry("connect timeout");
    case "connect_error":
      return retry(`connect error: ${result.code}`);
    // We couldn't build the request: nothing was sent. Only 410 and other 4xx stop retries (I12), and the
    // likely cause is per-worker (a bad GATEWAY_URL), so retry and log at error level rather than drop alerts.
    case "invalid_request":
      return retry(`invalid request: ${result.code}`);
    case "response":
      break;
  }

  const s = result.status;
  if (s >= 200 && s < 300) return { status: "sent", kind: "sent" };
  if (s === 429) {
    return { status: "retry_wait", kind: "rate_limited", delayMs: retryAfterMs(result.retryAfter, nowMs), reason: "429" };
  }
  if (s === 410) return { status: "expired", kind: "token_expired", reason: "410" };
  if (s >= 400 && s < 500) return { status: "dead", kind: "dead", reason: String(s) };
  // 5xx, and anything a gateway shouldn't send (1xx, 3xx, 6xx+, e.g. a proxy's redirect): only 410 and
  // other 4xx stop retries (I12), so these retry rather than drop an alert.
  return retry(String(s));
}
