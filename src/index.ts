import { join } from "node:path";
import { loadEnv } from "./config/env.js";
import { createLogger } from "./logger.js";
import { openDb } from "./database/db.js";
import { migrate } from "./database/migrate.js";
import { createApp } from "./app.js";

const env = loadEnv();
const logger = createLogger(env.LOG_LEVEL);
const db = openDb(join(env.DATA_DIR, "app.db"));
logger.info({ applied: migrate(db) }, "migrations complete");

const server = createApp({ logger }).listen(env.PORT, () => logger.info({ port: env.PORT }, "listening"));

let closing = false;
function shutdown(signal: string): void {
  if (closing) return;
  closing = true;
  logger.info({ signal }, "shutting down");
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
