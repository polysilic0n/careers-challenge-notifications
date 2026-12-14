import express from "express";
import { errFields, log } from "../core/log.js";

export interface AppDeps {
  /** Resolves if the database answers; rejects otherwise. */
  checkDb: () => Promise<void>;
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

  return app;
}
