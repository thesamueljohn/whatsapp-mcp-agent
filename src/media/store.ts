import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { Db } from "../database/db.js";
import { Cipher, randomToken, sha256Hex } from "../security/crypto.js";
import type { MediaInfo, MediaResolver } from "./types.js";
import { MediaError, safeFilename, sniff } from "./validate.js";

export type MediaSource = "upload" | "url" | "drive";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface StoredMedia extends MediaInfo {
  kind: "image" | "document" | "audio" | "video";
  source: MediaSource;
  createdAt: number;
}

interface Row {
  id: string; original_name: string; stored_path: string; mime: string; size: number; sha256: string; source: MediaSource; created_at: number; expires_at: number;
}

/** Private, encrypted-at-rest media storage. File paths derive only from random ids, never from user input. */
const kindOf = (mime: string): "image" | "document" | "audio" | "video" =>
  mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" : mime.startsWith("video/") ? "video" : "document";

export class MediaStore implements MediaResolver {
  private readonly dir: string;

  constructor(
    private readonly db: Db,
    private readonly cipher: Cipher,
    dataDir: string,
    private readonly opts: { maxBytes: number; ttlMs: () => number },
  ) {
    this.dir = resolve(dataDir, "media");
    mkdirSync(this.dir, { recursive: true });
  }

  get maxBytes(): number {
    return this.opts.maxBytes;
  }

  private pathFor(id: string): string {
    if (!UUID.test(id)) throw new MediaError("Invalid media id", "not_found");
    const p = resolve(this.dir, `${id}.bin`);
    if (!p.startsWith(this.dir + sep)) throw new MediaError("Invalid media path", "invalid");
    return p;
  }

  private toInfo(r: Row): StoredMedia {
    return { id: r.id, originalName: r.original_name, mime: r.mime, size: r.size, sha256: r.sha256, expiresAt: r.expires_at, kind: kindOf(r.mime), source: r.source, createdAt: r.created_at };
  }

  async save(data: Buffer, originalName: string, source: MediaSource): Promise<StoredMedia> {
    if (data.length > this.opts.maxBytes) throw new MediaError(`File exceeds the ${Math.floor(this.opts.maxBytes / 1_048_576)} MB limit`, "too_large");
    const sniffed = sniff(data, originalName);
    const id = randomUUID();
    const path = this.pathFor(id);
    await writeFile(path, this.cipher.encrypt(data, `media:${id}`), { mode: 0o600 });
    const now = Date.now();
    const row: Row = { id, original_name: safeFilename(originalName, sniffed.ext), stored_path: `${id}.bin`, mime: sniffed.mime, size: data.length, sha256: sha256Hex(data), source, created_at: now, expires_at: now + this.opts.ttlMs() };
    this.db.prepare("INSERT INTO media (id, original_name, stored_path, mime, size, sha256, source, created_at, expires_at) VALUES (@id, @original_name, @stored_path, @mime, @size, @sha256, @source, @created_at, @expires_at)").run(row);
    return this.toInfo(row);
  }

  get(id: string): StoredMedia | undefined {
    if (!UUID.test(id)) return undefined;
    const r = this.db.prepare("SELECT * FROM media WHERE id = ?").get(id) as Row | undefined;
    return r ? this.toInfo(r) : undefined;
  }

  /** Extends (never shortens) how long a file is kept, e.g. until a scheduled send has run. */
  keepUntil(id: string, ts: number): void {
    this.db.prepare("UPDATE media SET expires_at = MAX(expires_at, ?) WHERE id = ?").run(ts, id);
  }

  async read(id: string): Promise<Buffer> {
    const info = this.get(id);
    if (!info) throw new MediaError("Attachment not found", "not_found");
    if (info.expiresAt < Date.now()) throw new MediaError("Attachment expired", "expired");
    const data = this.cipher.decrypt(await readFile(this.pathFor(id), "utf8"), `media:${id}`);
    if (sha256Hex(data) !== info.sha256) throw new MediaError("Stored file failed its integrity check", "invalid");
    return data;
  }

  list(limit = 20, offset = 0): StoredMedia[] {
    return (this.db.prepare("SELECT * FROM media WHERE expires_at > ? ORDER BY created_at DESC LIMIT ? OFFSET ?").all(Date.now(), Math.min(limit, 100), offset) as Row[]).map((r) => this.toInfo(r));
  }

  delete(id: string): boolean {
    if (!UUID.test(id)) return false;
    rmSync(this.pathFor(id), { force: true });
    return this.db.prepare("DELETE FROM media WHERE id = ?").run(id).changes > 0;
  }

  /** Deletes expired files and rows. Returns how many were removed. */
  cleanupExpired(): number {
    const rows = this.db.prepare("SELECT id FROM media WHERE expires_at < ?").all(Date.now()) as { id: string }[];
    for (const r of rows) this.delete(r.id);
    this.db.prepare("DELETE FROM upload_sessions WHERE expires_at < ?").run(Date.now() - 3_600_000);
    return rows.length;
  }
}

const DIRECT_PREFIX = "direct.";
const DIRECT_TTL_MS = 5 * 60_000;

/** Short-lived, single-use upload links. Only a hash of the token is stored. */
export class UploadSessions {
  constructor(
    private readonly db: Db,
    private readonly publicBaseUrl: string,
    private readonly ttlMs = 15 * 60_000,
  ) {}

  create(): { url: string; expiresAt: number } {
    const { token, expiresAt } = this.issue("", this.ttlMs);
    return { url: `${this.publicBaseUrl}/upload/${token}`, expiresAt };
  }

  /** A link that needs no sign-in, for a program (e.g. Claude's code sandbox) to push one file to. Short-lived. */
  createDirect(): { url: string; expiresAt: number } {
    const { token, expiresAt } = this.issue(DIRECT_PREFIX, DIRECT_TTL_MS);
    return { url: `${this.publicBaseUrl}/upload-direct/${token}`, expiresAt };
  }

  /** The prefix is part of the hashed token, so a sign-in link can never be replayed as a direct one. */
  checkDirect(token: string): string | null {
    return token.startsWith(DIRECT_PREFIX) ? this.check(token) : null;
  }

  private issue(prefix: string, ttlMs: number): { token: string; expiresAt: number } {
    const token = prefix + randomToken(32);
    const now = Date.now();
    this.db.prepare("INSERT INTO upload_sessions (id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)").run(randomUUID(), sha256Hex(token), now, now + ttlMs);
    return { token, expiresAt: now + ttlMs };
  }

  /** Returns the session id if the token is valid, unexpired and unused. */
  check(token: string): string | null {
    const r = this.db.prepare("SELECT id, expires_at, used_at FROM upload_sessions WHERE token_hash = ?").get(sha256Hex(token)) as { id: string; expires_at: number; used_at: number | null } | undefined;
    return r && !r.used_at && r.expires_at > Date.now() ? r.id : null;
  }

  /** Atomically marks the session used; false if it was already used (prevents double-use races). */
  complete(sessionId: string, mediaId: string): boolean {
    return this.db.prepare("UPDATE upload_sessions SET used_at = ?, media_id = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?").run(Date.now(), mediaId, sessionId, Date.now()).changes === 1;
  }
}
