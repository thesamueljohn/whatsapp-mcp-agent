import express, { type Express } from "express";
import helmet from "helmet";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { Logger } from "pino";
import { createMcpServer } from "./mcp/server.js";
import type { Services } from "./services.js";

export function createApp(deps: { logger: Logger; services?: Services }): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(helmet());

  // Liveness/readiness are independent of WhatsApp connection state.
  app.get("/healthz", (_req, res) => void res.json({ status: "ok" }));
  app.get("/readyz", (_req, res) => void res.json({ status: "ready" }));

  // Connection health is exposed separately so a WhatsApp logout never fails liveness/readiness.
  app.get("/whatsapp/health", (_req, res) => {
    const s = deps.services?.connection.status();
    res.json(s ? { state: s.state, pairingRequired: s.pairingRequired, lastConnectedAt: s.lastConnectedAt } : { state: "UNAVAILABLE" });
  });

  const mcp = createMcpHandler(() => createMcpServer(), { onerror: (e) => deps.logger.error({ err: e }, "mcp error") });
  // The handler reads and size-limits the body itself (do not add express.json here).
  // TODO(phase 3): requireBearerAuth + scope checks in front of this route.
  app.all("/mcp", toNodeHandler(mcp, { onerror: (e) => deps.logger.error({ err: e }) }));
  return app;
}
