import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/database/db.js";
import { migrate } from "../src/database/migrate.js";
import { createBackup, lastBackupTime, listBackups, restoreBackup, tidyBackups } from "../src/jobs/backup.js";
import { newCipher } from "./helpers.js";

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-backup-"));
  const db = openDb(join(dir, "app.db"));
  migrate(db);
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('k', '\"v\"', 1)").run();
  db.prepare("INSERT INTO recipient_aliases (alias, jid, created_at) VALUES ('boss-alias-marker', 'x@s.whatsapp.net', 1)").run();
  return { dir, db, cipher: newCipher() };
};

describe("encrypted backups", () => {
  it("creates an encrypted snapshot that restores to an identical database", () => {
    const { dir, db, cipher } = setup();
    const file = createBackup(db, cipher, join(dir, "backups"));
    expect(readFileSync(file, "utf8")).not.toContain("SQLite format");
    expect(readFileSync(file).includes(Buffer.from("boss-alias-marker"))).toBe(false);
    const target = join(dir, "restored", "app.db");
    restoreBackup(file, cipher, target);
    const r = openDb(target);
    expect(r.prepare("SELECT alias FROM recipient_aliases").get()).toEqual({ alias: "boss-alias-marker" });
    expect(r.prepare("SELECT count(*) c FROM schema_migrations").get()).toEqual({ c: 12 });
  });

  it("works while the source database is in use (WAL) and leaves no snapshot behind", () => {
    const { dir, db, cipher } = setup();
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('later', '1', 2)").run();
    createBackup(db, cipher, join(dir, "backups"));
    expect(listBackups(join(dir, "backups"))).toHaveLength(1);
    expect(existsSync(join(dir, "backups", ".snapshot-x"))).toBe(false);
  });

  it("refuses the wrong key, tampered files, non-database content and overwrites", () => {
    const { dir, db, cipher } = setup();
    const file = createBackup(db, cipher, join(dir, "backups"));
    expect(() => restoreBackup(file, newCipher(), join(dir, "o1.db"))).toThrow();
    const parts = readFileSync(file, "utf8").split(":");
    parts[3] = Buffer.from("tampered").toString("base64");
    const bad = join(dir, "bad.enc");
    writeFileSync(bad, parts.join(":"));
    expect(() => restoreBackup(bad, cipher, join(dir, "o2.db"))).toThrow();
    const notDb = join(dir, "notdb.enc");
    writeFileSync(notDb, cipher.encrypt("just text", "backup:v1"));
    expect(() => restoreBackup(notDb, cipher, join(dir, "o3.db"))).toThrow(/SQLite/);
    const target = join(dir, "exists.db");
    writeFileSync(target, "x");
    expect(() => restoreBackup(file, cipher, target)).toThrow(/Refusing to overwrite/);
    restoreBackup(file, cipher, target, true);
    expect(readFileSync(target).subarray(0, 15).toString()).toBe("SQLite format 3");
  });

  it("keeps only the newest N backups", () => {
    const { dir, db, cipher } = setup();
    for (let i = 0; i < 5; i++) createBackup(db, cipher, join(dir, "backups"), 3, Date.UTC(2026, 0, 1 + i));
    const left = listBackups(join(dir, "backups"));
    expect(left).toHaveLength(3);
    expect(left[0]).toContain("2026-01-03");
    expect(lastBackupTime(join(dir, "backups"))).toBe(Date.UTC(2026, 0, 5));
    expect(lastBackupTime(join(dir, "nothing"))).toBe(0);
  });

  it("keeps two by default and removes half-written files, but nothing when none can be read", () => {
    const { dir, db, cipher } = setup();
    const out = join(dir, "backups");
    for (let i = 0; i < 4; i++) createBackup(db, cipher, out, undefined, Date.UTC(2026, 0, 1 + i));
    expect(listBackups(out)).toHaveLength(2);
    writeFileSync(join(out, "app-2026-02-01T00-00-00-000Z.db.enc"), "half");
    tidyBackups(newCipher(), out);
    expect(listBackups(out)).toHaveLength(3); // wrong key: leave everything alone
    tidyBackups(cipher, out);
    expect(listBackups(out).map((f) => f.slice(4, 14))).toEqual(["2026-01-03", "2026-01-04"]);
  });
});
