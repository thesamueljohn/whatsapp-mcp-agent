import type { Db } from "./db.js";

export class AuditLog {
  constructor(private readonly db: Db) {}

  /** Never put secrets or message bodies in `detail`; keep it to ids and short descriptions. */
  record(actor: string, action: string, target?: string, detail?: unknown): void {
    this.db
      .prepare("INSERT INTO audit_log (ts, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)")
      .run(Date.now(), actor, action, target ?? null, detail === undefined ? null : JSON.stringify(detail));
  }

  recent(limit = 50, offset = 0) {
    return this.db.prepare("SELECT id, ts, actor, action, target, detail FROM audit_log ORDER BY id DESC LIMIT ? OFFSET ?").all(limit, offset);
  }
}
