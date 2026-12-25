import { loadEnv } from "./config/env.js";
import { createLogger } from "./logger.js";
import { createServices } from "./services.js";
import { createApp } from "./app.js";
import { startMaintenance } from "./jobs/maintenance.js";
import { Alerts, ntfyPoster } from "./assistant/alerts.js";

const env = loadEnv();
const logger = createLogger(env.LOG_LEVEL);
const services = createServices(env, logger);

startMaintenance(services, logger);
services.scheduler.start(logger);
services.batches.start(logger);
if (env.NTFY_URL) new Alerts({ db: services.db, connection: services.connection, assistant: services.assistant, post: ntfyPoster(env.NTFY_URL) }).start(logger);
const server = createApp({ logger, services }).listen(env.PORT, () => logger.info({ port: env.PORT }, "listening"));

// Resume the linked-device session after a restart/deploy. With no stored session we wait for the
// owner to start pairing from the dashboard rather than spinning up QR cycles unattended.
if (services.transport.hasSession()) {
  services.connection.start().catch((err) => logger.error({ err }, "failed to start whatsapp"));
} else {
  logger.info("no WhatsApp session stored; waiting for owner to pair");
}

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  logger.info({ signal }, "shutting down");
  setTimeout(() => process.exit(1), 10_000).unref();
  await services.connection.shutdown().catch((err) => logger.error({ err }, "whatsapp shutdown failed"));
  server.close(() => {
    services.db.close();
    process.exit(0);
  });
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
// A WhatsApp logout is a state, not a crash: never exit (and restart-loop) because of it.
process.on("unhandledRejection", (err) => logger.error({ err }, "unhandled rejection"));
