import express from "express";
import { parseDevice, type DeleteResult, type DeviceRegistration, type RegisterResult } from "../core/devices.js";
import type { IngestResult } from "../core/ingest.js";
import { errFields, log } from "../core/log.js";
import { parseNotify, type Notify } from "../core/notify.js";

export interface AppDeps {
  /** Resolves if the database answers; rejects otherwise. */
  checkDb: () => Promise<void>;
  /** Commits the event; resolves only after COMMIT, rejects on any database error. */
  ingest: (n: Notify) => Promise<IngestResult>;
  /** Upserts a device token; rejects on any database error. */
  registerDevice: (d: DeviceRegistration) => Promise<RegisterResult>;
  /** Invalidates a token and cancels its open deliveries in one transaction; resolves only after COMMIT. */
  deleteDevice: (token: string) => Promise<DeleteResult>;
}

export function createApp(deps: AppDeps): express.Express {
  const app = express();
  app.disable("x-powered-by");

  app.get("/health", async (_req, res) => {
    try {
      await deps.checkDb();
      res.status(200).json({ status: "ok" });
    } catch (err) {
      log("warn", "health check failed", errFields(err));
      res.status(503).json({ status: "unavailable", reason: "database" });
    }
  });

  app.post("/notify", express.json({ limit: "64kb" }), async (req, res) => {
    const parsed = parseNotify(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: "invalid notify body", details: parsed.errors });
      return;
    }
    const n = parsed.value;

    let result: IngestResult;
    try {
      result = await deps.ingest(n);
    } catch (err) {
      // I1: nothing committed is acknowledged unless ingest resolved; the caller retries, and dedup makes that safe.
      log("error", "notify failed", { event_id: n.event_id, user_id: n.recipient_user_id, ...errFields(err) });
      res.status(503).json({ error: "database unavailable" });
      return;
    }

    switch (result.kind) {
      case "accepted":
        res.status(202).json({ status: "accepted", event_id: n.event_id, deliveries: result.deliveries });
        return;
      case "duplicate":
        res.status(202).json({ status: "duplicate", event_id: n.event_id });
        return;
      case "conflict":
        res.status(409).json({ error: "event_id already used with a different payload", event_id: n.event_id });
        return;
    }
  });

  app.post("/devices", express.json({ limit: "16kb" }), async (req, res) => {
    const parsed = parseDevice(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: "invalid device body", details: parsed.errors });
      return;
    }
    const d = parsed.value;
    let result: RegisterResult;
    try {
      result = await deps.registerDevice(d);
    } catch (err) {
      log("error", "device register failed", { user_id: d.user_id, device_token: d.token, ...errFields(err) });
      res.status(503).json({ error: "database unavailable" });
      return;
    }
    switch (result.kind) {
      case "created":
        res.status(201).json({ status: "registered", token: d.token });
        return;
      case "updated":
        res.status(200).json({ status: "registered", token: d.token });
        return;
      case "conflict":
        res.status(409).json({ error: "token is registered to another user", token: d.token });
        return;
    }
  });

  app.delete("/devices/:token", async (req, res) => {
    const token = req.params.token;
    let result: DeleteResult;
    try {
      result = await deps.deleteDevice(token);
    } catch (err) {
      log("error", "device delete failed", { device_token: token, ...errFields(err) });
      res.status(503).json({ error: "database unavailable" });
      return;
    }
    if (result.kind === "not_found") {
      res.status(404).json({ error: "unknown token", token });
      return;
    }
    res.status(200).json({ status: "invalidated", token, cancelled: result.cancelled });
  });

  // Malformed JSON from express.json() lands here.
  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      res.status(status).json({ error: (err as Error).message });
      return;
    }
    next(err);
  });

  return app;
}
