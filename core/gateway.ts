import http from "node:http";
import type { Duplex } from "node:stream";
import type { Gate } from "./gate.js";

/** One push: one request per token (spec "Worker loop" step 3). */
export interface PushMessage {
  event_id: string;
  device_token: string;
  title: string;
  body: string;
  priority: "high" | "normal";
}

/** What the gateway did with one request. Every kind except `response` means no status came back. */
export type GatewayResult =
  /** A status line arrived. `retryAfter` is the raw `Retry-After` header, if any. */
  | { kind: "response"; status: number; retryAfter: string | null }
  /** Connected and wrote the request, but no status within the response timeout (I11). */
  | { kind: "timeout" }
  /** The connection didn't open within the connect timeout. Nothing reached the gateway. */
  | { kind: "connect_timeout" }
  /** The connection failed before it opened (refused, unreachable). Nothing reached the gateway. */
  | { kind: "connect_error"; code: string }
  /** The connection broke after it opened. The gateway may have decided the request. */
  | { kind: "error"; code: string }
  /** Node refused to build the request (e.g. a GATEWAY_URL it can't use). Nothing was sent. */
  | { kind: "invalid_request"; code: string };

export interface PushTiming {
  /** From the gate granting a slot to the end of the attempt. */
  latencyMs: number;
  /** From the gate granting a slot to the socket's `connect`; null if it never connected. */
  connectMs: number | null;
}

export type PushOutcome =
  | (GatewayResult & PushTiming)
  /** `beforeConnect` said no: the request was never made. */
  | { kind: "skipped" };

export interface PushOptions {
  gatewayUrl: string;
  callbackUrl: string;
  /** I11: 2 s from creating the request to the socket's `connect`. */
  connectTimeoutMs?: number;
  /** I11: 5 s from the request being written to the status line. */
  responseTimeoutMs?: number;
  /**
   * Runs once the gate has granted a slot, before any connection opens. Resolving false (or throwing)
   * skips the send and frees the slot. The worker marks the attempt as reaching the wire here, and extends
   * the lease after a long gate wait; nothing is sent before that write commits.
   */
  beforeConnect?: () => Promise<boolean>;
  /** Tests only: supplies the socket instead of opening a TCP connection. */
  createConnection?: () => Duplex;
  /** Tests only: replaces DNS lookup, to give the host several addresses. */
  lookup?: http.RequestOptions["lookup"];
}

export const CONNECT_TIMEOUT_MS = 2000;
export const RESPONSE_TIMEOUT_MS = 5000;

/**
 * Sends one push. Holds a gate slot only while the connection is opening (I18), and releases it exactly
 * once: on `connect`, on a connect error, on the connect timeout, or when `beforeConnect` declines.
 * Never rejects for gateway or network trouble; those come back as a result kind.
 */
export async function push(gate: Gate, msg: PushMessage, opts: PushOptions): Promise<PushOutcome> {
  const release = await gate.acquire(msg.priority); // I8: falls open their connections first
  if (opts.beforeConnect) {
    let go: boolean;
    try {
      go = await opts.beforeConnect();
    } catch (err) {
      release();
      throw err;
    }
    if (!go) {
      release();
      return { kind: "skipped" };
    }
  }

  const connectTimeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const responseTimeoutMs = opts.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS;
  const started = performance.now();
  const payload = JSON.stringify({
    device_token: msg.device_token,
    event_id: msg.event_id,
    callback_url: opts.callbackUrl,
    title: msg.title,
    body: msg.body,
    priority: msg.priority,
    collapse_id: msg.event_id,
  });

  return new Promise<PushOutcome>((resolve) => {
    let settled = false;
    let connectMs: number | null = null;
    let connectTimer: NodeJS.Timeout | undefined;
    let responseTimer: NodeJS.Timeout | undefined;

    const finish = (result: GatewayResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(responseTimer);
      release();
      resolve({ ...result, latencyMs: performance.now() - started, connectMs });
    };

    // Built inside the try below: anything here that throws (encodeURIComponent on a lone surrogate) must
    // free the slot too. autoSelectFamilyAttemptTimeout isn't in @types/node's RequestOptions, but Node
    // passes request options on to net.connect.
    const buildOptions = (): http.RequestOptions & { autoSelectFamilyAttemptTimeout: number } => ({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        // event_id is any non-empty string (core/notify.ts), and Node throws on header values outside
        // Latin-1 printable. Percent-encoding leaves ordinary ids (letters, digits, _ - . ~) unchanged.
        "apns-collapse-id": encodeURIComponent(msg.event_id),
        Connection: "close",
      },
      // A fresh connection per push (the gateway speaks HTTP/1.0 anyway). Node ignores
      // createConnection when an agent option is given, so tests get one or the other.
      ...(opts.createConnection ? { createConnection: opts.createConnection as never } : { agent: false }),
      // host.docker.internal resolves to an IPv4 and an IPv6 address, and Node's happy eyeballs gives each
      // only 250 ms by default (Node 22), which ended connects with ETIMEDOUT long before our 2 s (I11).
      // Give every address the whole budget; our own timer still ends the attempt at connectTimeoutMs.
      autoSelectFamilyAttemptTimeout: connectTimeoutMs,
      ...(opts.lookup ? { lookup: opts.lookup } : {}),
    });
    let req: http.ClientRequest;
    try {
      req = http.request(new URL("/push", opts.gatewayUrl), buildOptions());
    } catch (err) {
      // A synchronous throw must still free the slot (I18), or a poison row leaks one per attempt.
      finish({ kind: "invalid_request", code: (err as { code?: string }).code ?? String(err) });
      return;
    }

    connectTimer = setTimeout(() => {
      finish({ kind: "connect_timeout" });
      req.destroy();
    }, connectTimeoutMs);

    const onConnect = () => {
      connectMs = performance.now() - started;
      clearTimeout(connectTimer);
      release(); // I18: the slot covers opening only
    };
    req.on("socket", (socket) => {
      if ((socket as { connecting?: boolean }).connecting) socket.once("connect", onConnect);
      else onConnect();
    });

    // `finish`: the whole request has been handed to the socket. The 5 s clock starts here (I11).
    req.on("finish", () => {
      if (settled) return;
      responseTimer = setTimeout(() => {
        finish({ kind: "timeout" });
        req.destroy();
      }, responseTimeoutMs);
    });

    req.on("response", (res) => {
      const ra = res.headers["retry-after"];
      finish({ kind: "response", status: res.statusCode ?? 0, retryAfter: typeof ra === "string" ? ra : null });
      res.resume(); // drain and drop the body
    });

    req.on("error", (err) => {
      const code = (err as { code?: string }).code ?? err.message;
      finish(connectMs === null ? { kind: "connect_error", code } : { kind: "error", code });
    });

    req.end(payload);
  });
}
