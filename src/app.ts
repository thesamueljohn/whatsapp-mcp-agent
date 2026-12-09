import express, { type Express } from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { getOAuthProtectedResourceMetadataUrl, hostHeaderValidation, requireBearerAuth } from "@modelcontextprotocol/express";
import type { Logger } from "pino";
import { MCP_SCOPES } from "./auth/oidc.js";
import { createMcpServer } from "./mcp/server.js";
import type { Services } from "./services.js";
import { mountMediaRoutes } from "./web/media-routes.js";
import { mountOwnerRoutes } from "./web/owner-routes.js";

const OIDC_PATHS = /^\/(auth|token|reg|jwks|me|session)(\/|$)|^\/\.well-known\/openid-configuration$/;

export function createApp(deps: { logger: Logger; services: Services }): Express {
  const { services, logger } = deps;
  const base = new URL(services.env.PUBLIC_BASE_URL);
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          // OAuth consent/approval forms redirect to the client's callback after submit.
          formAction: ["'self'", "https:", "http://localhost:*", "http://127.0.0.1:*"],
        },
      },
    }),
  );
  app.use(cookieParser());

  // Liveness/readiness are independent of WhatsApp connection state.
  app.get("/healthz", (_req, res) => void res.json({ status: "ok" }));
  app.get("/readyz", (_req, res) => {
    try {
      services.db.prepare("SELECT 1").get();
      res.json({ status: "ready" });
    } catch {
      res.status(503).json({ status: "not_ready" });
    }
  });
  app.get("/whatsapp/health", (_req, res) => {
    const s = services.connection.status();
    res.json({ state: s.state, pairingRequired: s.pairingRequired, lastConnectedAt: s.lastConnectedAt });
  });

  // ---- OAuth discovery for MCP clients ----
  const prm = {
    resource: services.mcpUrl,
    authorization_servers: [services.env.PUBLIC_BASE_URL],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "WhatsApp Agent",
  };
  app.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (_req, res) => void res.json(prm));

  // Owner-facing pages (setup, login, consent, approval). Registered before the provider so /interaction is ours.
  const guards = mountOwnerRoutes({ app, owner: services.owner, provider: services.provider, messaging: services.messaging, audit: services.audit, db: services.db, publicBaseUrl: services.env.PUBLIC_BASE_URL, logger });

  mountMediaRoutes({ app, needSession: guards.needSession, owner: services.owner, store: services.mediaStore, uploads: services.uploads, messaging: services.messaging, audit: services.audit, logger });

  // oidc-provider is a Koa app; it must see the raw request, so no Express body parsers run before it.
  const oidc = services.provider.callback();
  app.get("/.well-known/oauth-authorization-server", (req, res) => {
    req.url = "/.well-known/openid-configuration";
    oidc(req, res);
  });
  app.use((req, res, next) => (OIDC_PATHS.test(req.path) ? oidc(req, res) : next()));

  // ---- MCP endpoint ----
  const mcp = createMcpHandler((ctx) => createMcpServer({ services, messaging: services.messaging }, ctx.authInfo), {
    onerror: (e) => logger.error({ err: e }, "mcp error"),
  });
  app.all(
    "/mcp",
    hostHeaderValidation([base.hostname]),
    rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }),
    requireBearerAuth({ verifier: services.verifier, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(services.mcpUrl)).toString(), expectedResource: new URL(services.mcpUrl) }),
    // The SDK handler reads and size-limits the body itself (do not add express.json here).
    toNodeHandler(mcp, { onerror: (e) => logger.error({ err: e }) }),
  );
  return app;
}
