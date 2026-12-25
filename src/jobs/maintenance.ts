import type { Logger } from "pino";
import { join } from "node:path";
import type { Services } from "../services.js";
import { createBackup, lastBackupTime, tidyBackups } from "./backup.js";

/** Periodic housekeeping: expired sessions/tokens/drafts and message-history retention. Returns a stop function. */
export function startMaintenance(s: Services, logger: Logger, everyMs = 5 * 60_000): () => void {
  const run = () => {
    try {
      const now = Date.now();
      s.owner.purgeExpired();
      s.mediaStore.cleanupExpired();
      s.db.prepare("DELETE FROM oauth_records WHERE expires_at IS NOT NULL AND expires_at < ?").run(now);
      s.db.prepare("UPDATE drafts SET status = 'EXPIRED' WHERE status IN ('DRAFT','AWAITING_APPROVAL','APPROVED') AND expires_at < ?").run(now);
      s.conversations.purge(now - s.settings.get("messageRetentionDays") * 86_400_000);
      s.sentStore.purgeOlderThan(now - 7 * 86_400_000);
      s.files.purge(now - s.settings.get("messageRetentionDays") * 86_400_000);
      s.polls.purge(now - s.settings.get("messageRetentionDays") * 86_400_000);
      s.assistant.purge(now - s.settings.get("messageRetentionDays") * 86_400_000);
      s.history.purgeOlderThan(now - s.settings.get("messageRetentionDays") * 86_400_000);
    } catch (err) {
      logger.error({ err }, "maintenance failed");
    }
  };
  const backupDir = join(s.env.DATA_DIR, "backups");
  const backupIfDue = () => {
    try {
      const lastTs = lastBackupTime(backupDir);
      if (!(Date.now() - lastTs < 24 * 3600_000)) logger.info({ file: createBackup(s.db, s.cipher, backupDir) }, "backup created");
    } catch (err) {
      logger.error({ err }, "backup failed");
    }
  };
  try {
    tidyBackups(s.cipher, backupDir);
  } catch (err) {
    logger.error({ err }, "backup tidy failed");
  }
  run();
  setTimeout(backupIfDue, 60_000).unref();
  const t = setInterval(() => { run(); backupIfDue(); }, everyMs);
  t.unref();
  return () => clearInterval(t);
}
