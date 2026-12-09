import { join } from "node:path";
import { restoreBackup, listBackups } from "../jobs/backup.js";
import { Cipher } from "../security/crypto.js";

// Usage: node dist/cli/restore.js [backup-file] [--force]
// Needs DATA_ENCRYPTION_KEY (the same key the backup was made with) and DATA_DIR. Stop the server first.
const args = process.argv.slice(2);
const force = args.includes("--force");
const dataDir = process.env.DATA_DIR ?? "./data";
const key = process.env.DATA_ENCRYPTION_KEY;
if (!key) {
  console.error("DATA_ENCRYPTION_KEY is required");
  process.exit(2);
}
const backups = join(dataDir, "backups");
const file = args.find((a) => !a.startsWith("--")) ?? (listBackups(backups).at(-1) ? join(backups, listBackups(backups).at(-1)!) : undefined);
if (!file) {
  console.error(`No backup found in ${backups}`);
  process.exit(2);
}
try {
  restoreBackup(file, new Cipher(key), join(dataDir, "app.db"), force);
  console.log(`Restored ${file} -> ${join(dataDir, "app.db")}`);
} catch (e) {
  console.error(`Restore failed: ${(e as Error).message}`);
  process.exit(1);
}
