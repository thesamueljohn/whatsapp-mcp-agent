import type { Logger } from "pino";
import type { Services } from "../services.js";

/** Periodic housekeeping: expired sessions/tokens/drafts and message-history retention. Returns a stop function. */
export function startMaintenance(s: Services, logger: Logger, everyMs = 5 * 60_000): () => void {
  const run = () => {
    try {
      const now = Date.now();
      s.owner.purgeExpired();
      s.mediaStore.cleanupExpired();
      s.db.prepare("DELETE FROM oauth_records WHERE expires_at IS NOT NULL AND expires_at < ?").run(now);
      s.db.prepare("UPDATE drafts SET status = 'EXPIRED' WHERE status IN ('DRAFT','AWAITING_APPROVAL','APPROVED') AND expires_at < ?").run(now);
      s.history.purgeOlderThan(now - s.settings.get("messageRetentionDays") * 86_400_000);
    } catch (err) {
      logger.error({ err }, "maintenance failed");
    }
  };
  run();
  const t = setInterval(run, everyMs);
  t.unref();
  return () => clearInterval(t);
}
