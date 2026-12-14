import express from "express";
import type { IngestResult } from "../core/ingest.js";
import { errFields, log } from "../core/log.js";
import { parseNotify, type Notify } from "../core/notify.js";

export interface AppDeps {
  /** Resolves if the database answers; rejects otherwise. */
  checkDb: () => Promise<void>;
  /** Commits the event; resolves only after COMMIT, rejects on any database error. */
  ingest: (n: Notify) => Promise<IngestResult>;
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
