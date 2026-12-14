import { setTimeout as sleep } from "node:timers/promises";
import type { AttemptInfo, ClaimedDelivery, RecordResult } from "../core/deliveries.js";
import type { Gate } from "../core/gate.js";
import { push, type GatewayResult, type PushOptions } from "../core/gateway.js";
import { errFields, log } from "../core/log.js";
import { classify, type Action } from "../core/outcome.js";

/** A claimed row plus the worker's monotonic clock when the claim returned. */
export interface Claimed extends ClaimedDelivery {
  claimedMono: number;
}

export interface SenderDeps {
  gate: Gate;
  push: Omit<PushOptions, "beforeConnect">;
  /**
   * Marks the attempt as reaching the wire and restarts the lease (core/deliveries.ts `markOnWire`).
   * False: the row is no longer this claim's, so the send is skipped.
   */
  markOnWire: (d: Claimed) => Promise<boolean>;
  record: (d: Claimed, action: Action, info: AttemptInfo) => Promise<RecordResult>;
  workerId: string;
  /** Gate waits longer than this are logged as `lease_extended` (every send restarts its lease). */
  extendLeaseAfterMs?: number;
  /** Waits between outcome-write retries when the database is unavailable. */
  recordRetryDelaysMs?: number[];
  now?: () => number;
  rand?: () => number;
}

export const EXTEND_LEASE_AFTER_MS = 500;
// About 3 s of retries in all. They can run past the lease (up to 7.5 s of push came first), which is safe:
// failure writes are guarded on attempts (I10), and a 202 is a fact that may close the row whoever owns it.
const RECORD_RETRY_DELAYS_MS = [100, 200, 400, 800, 1600];

function describe(r: GatewayResult): string {
  switch (r.kind) {
    case "response":
      return String(r.status);
    case "connect_error":
    case "error":
    case "invalid_request":
      return `${r.kind}: ${r.code}`;
    default:
      return r.kind;
  }
}

/**
 * One send task: wait for a gate slot, mark the attempt as reaching the wire (restarting the lease if that wait
 * was long), push, classify, record.
 * No transaction, row lock or pooled client is held while the gateway call is outstanding (I9).
 */
export function createSender(deps: SenderDeps): (d: Claimed) => Promise<void> {
  const now = deps.now ?? (() => performance.now());
  const rand = deps.rand ?? Math.random;
  const extendAfter = deps.extendLeaseAfterMs ?? EXTEND_LEASE_AFTER_MS;
  const retryDelays = deps.recordRetryDelaysMs ?? RECORD_RETRY_DELAYS_MS;

  return async (d) => {
    const ids = {
      event_id: d.event_id,
      delivery_id: Number(d.id),
      user_id: d.user_id,
      device_token: d.device_token,
      attempt: d.attempts,
      worker_id: deps.workerId,
    };

    // Every send writes its wire mark before connecting, so a lease recovery can tell an attempt that may have
    // reached the gateway (ambiguous) from one that never left the gate. The same write restarts the lease, so the
    // time spent at the gate and in this write never eats into the 8 s the gateway call needs (I11).
    const beforeConnect = async (): Promise<boolean> => {
      const waited = now() - d.claimedMono;
      try {
        if (await deps.markOnWire(d)) {
          if (waited > extendAfter) log("info", "lease_extended", { ...ids, gate_wait_ms: Math.round(waited) });
          return true;
        }
        log("warn", "send_dropped", { ...ids, reason: "lease_lost", gate_wait_ms: Math.round(waited) });
      } catch (err) {
        // Unmarked, the attempt could reach the gateway without the sweeper counting it as ambiguous; and without
        // a lease the row may be requeued mid-send. Leave it to the lease instead.
        log("warn", "send_dropped", { ...ids, reason: "mark_failed", ...errFields(err) });
      }
      return false;
    };

    const msg = {
      event_id: d.event_id,
      device_token: d.device_token,
      title: d.title,
      body: d.body,
      priority: d.priority > 0 ? ("high" as const) : ("normal" as const),
    };
    const out = await push(deps.gate, msg, { ...deps.push, beforeConnect });
    if (out.kind === "skipped") return;

    const action = classify(out, d.attempts, d.priority, rand);
    if (out.kind === "invalid_request") log("error", "invalid_request", { ...ids, code: out.code });
    const info: AttemptInfo = {
      outcome: describe(out),
      latencyMs: out.latencyMs,
      connectMs: out.connectMs,
      workerId: deps.workerId,
    };

    let result: RecordResult | undefined;
    for (let i = 0; ; i++) {
      try {
        result = await deps.record(d, action, info);
        break;
      } catch (err) {
        if (i >= retryDelays.length) {
          // The row stays in_flight; the lease runs out and the sweeper (WI-05) requeues it.
          log("error", "outcome_not_recorded", { ...ids, outcome: info.outcome, status: action.status, ...errFields(err) });
          return;
        }
        log("warn", "outcome_write_failed", { ...ids, outcome: info.outcome, retry_in_ms: retryDelays[i], ...errFields(err) });
        await sleep(retryDelays[i]);
      }
    }

    // Logged after COMMIT, so no line describes a rolled-back change.
    const common = { ...ids, outcome: info.outcome, latency_ms: Math.round(info.latencyMs) };
    if (!result.applied) {
      log("warn", "outcome_not_applied", { ...common, status: action.status });
    } else if (action.status === "retry_wait") {
      log("info", action.kind, { ...common, delay_ms: Math.round(action.delayMs) });
    } else {
      log(action.status === "dead" ? "error" : "info", action.kind, common);
    }
    if (action.status === "expired") {
      log("info", result.invalidated ? "token_invalidated" : "token_kept_reregistered", {
        ...ids,
        cancelled: result.cancelled.length,
      });
    }
    for (const c of result.cancelled) {
      log("info", "cancelled", { ...ids, event_id: c.event_id, delivery_id: Number(c.id), reason: "token_expired" });
    }
    for (const p of result.promoted) log("info", "lane_promoted", { ...p, user_id: d.user_id });
  };
}
