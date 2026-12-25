import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import type { Db } from "../database/db.js";
import type { Cipher } from "../security/crypto.js";

const AAD = "backup:v1";
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");
/** Two copies: the data volume is small, and each one is as large as the database. */
export const KEEP_BACKUPS = 2;

/** Consistent online snapshot (VACUUM INTO), encrypted with the data key. Returns the backup path. */
export function createBackup(db: Db, cipher: Cipher, dir: string, keep = KEEP_BACKUPS, now = Date.now()): string {
  mkdirSync(dir, { recursive: true });
  // Make room before writing: a full disk would otherwise never get a new backup.
  tidyBackups(cipher, dir, Math.max(1, keep - 1));
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const tmp = join(dir, `.snapshot-${stamp}.db`);
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const out = join(dir, `app-${stamp}.db.enc`);
    try {
      writeFileSync(out, cipher.encrypt(readFileSync(tmp), AAD), { mode: 0o600 });
    } catch (e) {
      rmSync(out, { force: true });
      throw e;
    }
    prune(dir, keep);
    return out;
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function listBackups(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => /^app-.*\.db\.enc$/.test(f)).sort() : [];
}

/**
 * Removes half-written files (they do not decrypt) and all but the newest `keep`.
 * Nothing is removed unless at least one backup reads correctly, so a wrong key cannot wipe them.
 */
export function tidyBackups(cipher: Cipher, dir: string, keep = KEEP_BACKUPS): void {
  const readable = (f: string) => {
    try {
      cipher.decrypt(readFileSync(join(dir, f), "utf8"), AAD);
      return true;
    } catch {
      return false;
    }
  };
  const all = listBackups(dir);
  const good = all.filter(readable);
  if (good.length === 0) return;
  for (const f of all) if (!good.includes(f)) rmSync(join(dir, f), { force: true });
  prune(dir, keep);
}

function prune(dir: string, keep: number): void {
  for (const f of listBackups(dir).slice(0, Math.max(0, listBackups(dir).length - keep))) rmSync(join(dir, f), { force: true });
}

/** Decrypts and verifies a backup, then writes it to `target`. Refuses to overwrite unless `force`. */
export function restoreBackup(file: string, cipher: Cipher, target: string, force = false): void {
  if (existsSync(target) && !force) throw new Error(`Refusing to overwrite ${target} (pass --force to replace it)`);
  const data = cipher.decrypt(readFileSync(file, "utf8"), AAD); // throws on wrong key or tampering
  if (!data.subarray(0, 16).equals(SQLITE_MAGIC)) throw new Error("Backup does not contain a SQLite database");
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.restore-tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  const check = new Database(tmp, { readonly: true });
  try {
    const r = check.pragma("integrity_check", { simple: true });
    if (r !== "ok") throw new Error(`Integrity check failed: ${String(r)}`);
  } finally {
    check.close();
  }
  for (const ext of ["-wal", "-shm"]) rmSync(`${target}${ext}`, { force: true }); // stale journal must not be replayed onto the restored file
  rmSync(target, { force: true });
  writeFileSync(target, readFileSync(tmp), { mode: 0o600 });
  rmSync(tmp, { force: true });
}

/** Timestamp (ms) of the newest backup, parsed from its filename; 0 if none. */
export function lastBackupTime(dir: string): number {
  const last = listBackups(dir).at(-1);
  const m = last ? /^app-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d+)Z\.db\.enc$/.exec(last) : null;
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : 0;
}
