import { randomInt, randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { MessagingService, SendAs } from "../approvals/messaging.js";
import type { AuditLog } from "../database/audit.js";
import type { Db } from "../database/db.js";
import type { SettingsRepo } from "../database/settings.js";
import type { MediaStore } from "../media/store.js";
import { sha256Hex } from "../security/crypto.js";
import type { ConnectionManager } from "../whatsapp/connection.js";
import type { ContactsDirectory } from "../whatsapp/contacts.js";
import type { IncomingMessage } from "../whatsapp/transport.js";

type BatchStatus = "PENDING_CONFIRM" | "RUNNING" | "PAUSED" | "DONE" | "CANCELLED" | "EXPIRED";
type ItemStatus = "PENDING" | "SENDING" | "SENT" | "FAILED" | "SKIPPED" | "UNKNOWN";

interface BatchRow {
  id: string; status: BatchStatus; template: string; attachment_ids: string; send_as: SendAs; content_hash: string;
  created_by: string; confirmed_by: string | null; next_send_at: number; note: string | null; created_at: number;
}
interface ItemRow { batch_id: string; position: number; jid: string; name: string; body: string; status: ItemStatus; note: string | null }

export interface BatchView {
  batchId: string;
  status: BatchStatus;
  template: string;
  attachments: number;
  note: string | null;
  createdAt: number;
  total: number;
  counts: Record<string, number>;
  recipients: { jid: string; name: string; message: string; status: ItemStatus; note: string | null }[];
  confirmUrl: string;
}

export type PrepareBatchResult =
  | { status: "prepared"; batch: BatchView }
  | { status: "unresolved"; problems: { query: string; problem: string; candidates?: { jid: string; name: string }[] }[] }
  | { status: "invalid"; error: string };

const CONFIRM_TTL_MS = 60 * 60_000;
const MIN_GAP_MS = 30_000;
const MAX_GAP_MS = 90_000;
const RETRY_MS = 5 * 60_000;
const STOP = /^\s*(stop|unsubscribe)[\s.!]*$/i;

export interface BatchDeps {
  db: Db;
  audit: AuditLog;
  settings: SettingsRepo;
  directory: ContactsDirectory;
  messaging: MessagingService;
  mediaStore: MediaStore;
  connection: ConnectionManager;
  publicBaseUrl: string;
  now?: () => number;
}

const render = (template: string, name: string) =>
  template.replace(/\{name\}/gi, () => name).replace(/\{first_name\}/gi, () => name.split(/\s+/)[0] ?? name);

/**
 * One message to many known contacts/groups. Always confirmed by the owner (even with per-message approval off),
 * sent slowly through MessagingService, and never repeated to someone it may already have reached.
 */
export class BatchService {
  private busy = false;
  constructor(private readonly d: BatchDeps) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  prepare(input: { recipients: string[]; text?: string; attachmentIds?: string[]; sendAs?: SendAs }, actor: string): PrepareBatchResult {
    const wanted = input.recipients.map((r) => r.trim()).filter(Boolean);
    const max = this.d.settings.get("maxBatchSize");
    if (wanted.length === 0) return { status: "invalid", error: "recipients is required" };
    if (wanted.length > max) return { status: "invalid", error: `at most ${max} recipients per batch` };
    const template = input.text?.trim() ?? "";
    const ids = input.attachmentIds ?? [];
    const sendAs = input.sendAs ?? "auto";

    const problems: Extract<PrepareBatchResult, { status: "unresolved" }>["problems"] = [];
    const found = new Map<string, { name: string; body: string }>();
    for (const query of wanted) {
      const c = this.d.messaging.compose({
        ...(query.includes("@") ? { recipientJid: query } : { recipient: query }),
        text: template ? render(template, "x") : undefined,
        attachmentIds: ids,
        sendAs,
      });
      if (c.status === "ambiguous") problems.push({ query, problem: "several matches", candidates: c.candidates.map(({ jid, name }) => ({ jid, name })) });
      else if (c.status === "not_found") problems.push({ query, problem: "not found" });
      else if (c.status === "invalid") return { status: "invalid", error: c.error };
      else if (!this.d.directory.isKnown(c.jid)) problems.push({ query, problem: "not one of your contacts or chats" });
      else found.set(c.jid, { name: c.name, body: render(template, c.name) });
    }
    if (problems.length) return { status: "unresolved", problems };

    const now = this.now();
    const id = randomUUID();
    const rows = [...found].map(([jid, v], position) => {
      const out = this.isOptedOut(jid);
      return { batch_id: id, position, jid, name: v.name, body: v.body, status: out ? "SKIPPED" : "PENDING", note: out ? "asked to stop" : null };
    });
    const attachmentIds = JSON.stringify(ids);
    this.d.db.transaction(() => {
      this.d.db
        .prepare("INSERT INTO batches (id, status, template, attachment_ids, send_as, content_hash, created_by, created_at) VALUES (?, 'PENDING_CONFIRM', ?, ?, ?, ?, ?, ?)")
        .run(id, template, attachmentIds, sendAs, this.hash(rows, attachmentIds, sendAs), actor, now);
      const put = this.d.db.prepare("INSERT INTO batch_items (batch_id, position, jid, name, body, status, note) VALUES (@batch_id, @position, @jid, @name, @body, @status, @note)");
      for (const r of rows) put.run(r);
    })();
    for (const m of ids) this.d.mediaStore.keepUntil(m, now + 2 * 86_400_000);
    this.d.audit.record(actor, "batch.prepare", id, { recipients: rows.length });
    return { status: "prepared", batch: this.view(id)! };
  }

  /** Owner-only (authenticated dashboard). `expected` is the recipient count the owner saw. */
  confirm(id: string, expected: number, actor: string): { ok: true } | { ok: false; reason: string } {
    const b = this.row(id);
    if (!b || b.status !== "PENDING_CONFIRM" || this.now() - b.created_at > CONFIRM_TTL_MS) return { ok: false, reason: "batch is not waiting for confirmation" };
    const items = this.items(id);
    if (expected !== items.length) return { ok: false, reason: "recipient count does not match" };
    if (this.hash(items, b.attachment_ids, b.send_as) !== b.content_hash) return { ok: false, reason: "batch content integrity check failed" };
    const today = (this.d.db
      .prepare("SELECT count(*) n FROM batch_items i JOIN batches b ON b.id = i.batch_id WHERE b.confirmed_at > ? AND i.status != 'SKIPPED'")
      .get(this.now() - 86_400_000) as { n: number }).n;
    const adding = items.filter((i) => i.status === "PENDING").length;
    if (today + adding > this.d.settings.get("maxBulkPerDay")) return { ok: false, reason: "daily bulk limit reached" };
    this.d.db.prepare("UPDATE batches SET status = 'RUNNING', confirmed_by = ?, confirmed_at = ? WHERE id = ?").run(actor, this.now(), id);
    this.d.audit.record(actor, "batch.confirm", id, { recipients: items.length });
    return { ok: true };
  }

  pause(id: string, actor: string): boolean {
    return this.transition(id, ["RUNNING"], "PAUSED", actor);
  }

  /** Owner-only. */
  resume(id: string, actor: string): boolean {
    return this.transition(id, ["PAUSED"], "RUNNING", actor);
  }

  cancel(id: string, actor: string): boolean {
    return this.transition(id, ["PENDING_CONFIRM", "RUNNING", "PAUSED"], "CANCELLED", actor);
  }

  view(id: string): BatchView | undefined {
    const b = this.row(id);
    if (!b) return undefined;
    const items = this.items(id);
    const counts: Record<string, number> = {};
    for (const i of items) counts[i.status] = (counts[i.status] ?? 0) + 1;
    return {
      batchId: b.id,
      status: b.status,
      template: b.template,
      attachments: (JSON.parse(b.attachment_ids) as string[]).length,
      note: b.note,
      createdAt: b.created_at,
      total: items.length,
      counts,
      recipients: items.map((i) => ({ jid: i.jid, name: i.name, message: i.body, status: i.status, note: i.note })),
      confirmUrl: `${this.d.publicBaseUrl}/#/bulk`,
    };
  }

  list(limit = 20): BatchView[] {
    return (this.d.db.prepare("SELECT id FROM batches ORDER BY created_at DESC LIMIT ?").all(limit) as { id: string }[]).map((r) => this.view(r.id)!);
  }

  /** Anyone we have bulk-messaged who replies "stop" is skipped from then on. */
  handleIncoming(messages: IncomingMessage[]): void {
    for (const m of messages) {
      if (m.fromMe || !m.text || !STOP.test(m.text) || m.chatJid.endsWith("@g.us")) continue;
      const jid = this.d.directory.canonicalJid(m.chatJid);
      if (!this.d.db.prepare("SELECT 1 FROM batch_items WHERE jid = ?").get(jid)) continue;
      this.d.db.prepare("INSERT OR IGNORE INTO bulk_optouts (jid, created_at) VALUES (?, ?)").run(jid, this.now());
      this.d.db.prepare("UPDATE batch_items SET status = 'SKIPPED', note = 'asked to stop' WHERE jid = ? AND status = 'PENDING'").run(jid);
      this.d.audit.record("system", "batch.optout", jid);
    }
  }

  /** A send interrupted by a restart may have gone out, so it is never repeated. */
  recover(): void {
    this.d.db.prepare("UPDATE batch_items SET status = 'UNKNOWN', note = 'interrupted by a restart; not resent' WHERE status = 'SENDING'").run();
  }

  /** Sends at most one message per call, with a randomised gap between sends across all batches. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = this.now();
      this.d.db.prepare("UPDATE batches SET status = 'EXPIRED' WHERE status = 'PENDING_CONFIRM' AND created_at < ?").run(now - CONFIRM_TTL_MS);
      const gate = (this.d.db.prepare("SELECT max(next_send_at) t FROM batches").get() as { t: number | null }).t ?? 0;
      if (now < gate) return;
      const b = this.d.db.prepare("SELECT * FROM batches WHERE status = 'RUNNING' ORDER BY confirmed_at LIMIT 1").get() as BatchRow | undefined;
      if (b) await this.sendNext(b);
    } finally {
      this.busy = false;
    }
  }

  start(logger: Logger, everyMs = 5_000): () => void {
    this.recover();
    const t = setInterval(() => void this.tick().catch((err) => logger.error({ err }, "bulk sender failed")), everyMs);
    t.unref();
    return () => clearInterval(t);
  }

  private async sendNext(b: BatchRow): Promise<void> {
    const item = this.d.db.prepare("SELECT * FROM batch_items WHERE batch_id = ? AND status = 'PENDING' ORDER BY position LIMIT 1").get(b.id) as ItemRow | undefined;
    if (!item) {
      this.d.db.prepare("UPDATE batches SET status = 'DONE', note = NULL WHERE id = ?").run(b.id);
      this.d.audit.record("system", "batch.done", b.id);
      return;
    }
    if (this.d.settings.get("sendingDisabled")) {
      this.d.db.prepare("UPDATE batches SET status = 'PAUSED', note = 'paused: sending was disabled (kill switch)' WHERE id = ?").run(b.id);
      return;
    }
    if (this.d.connection.status().state !== "CONNECTED") return;
    if (this.hash(this.items(b.id), b.attachment_ids, b.send_as) !== b.content_hash) {
      this.d.db.prepare("UPDATE batches SET status = 'CANCELLED', note = 'content integrity check failed' WHERE id = ?").run(b.id);
      return;
    }
    const set = (status: ItemStatus, note: string | null) =>
      this.d.db
        .prepare("UPDATE batch_items SET status = ?, note = ?, sent_at = ? WHERE batch_id = ? AND jid = ?")
        .run(status, note, status === "SENT" ? this.now() : null, b.id, item.jid);
    const wait = (ms: number, note: string | null) => this.d.db.prepare("UPDATE batches SET next_send_at = ?, note = ? WHERE id = ?").run(this.now() + ms, note, b.id);

    set("SENDING", null);
    const actor = `batch:${b.id}`;
    const p = this.d.messaging.prepare(
      { recipientJid: item.jid, text: item.body || undefined, attachmentIds: JSON.parse(b.attachment_ids) as string[], sendAs: b.send_as },
      actor,
    );
    if (p.status !== "prepared") return void set("FAILED", p.status === "invalid" ? p.error : p.status);
    if (p.draft.status === "AWAITING_APPROVAL") this.d.messaging.approve(p.draft.draftId, `${b.confirmed_by ?? "owner"} via ${actor}`);
    const res = await this.d.messaging.send(p.draft.draftId, actor, `${actor}:${item.jid}`);
    if (res.status === "NOT_CONNECTED" || res.status === "BLOCKED") {
      set("PENDING", null); // nothing was sent (e.g. hourly limit); try again later
      return void wait(RETRY_MS, res.reason);
    }
    if (res.status === "SUBMITTED" || res.status === "DELIVERED" || res.status === "READ") set("SENT", null);
    else if (res.status === "UNKNOWN") set("UNKNOWN", "outcome unknown; not resent");
    else set("FAILED", "error" in res ? res.error : res.status);
    wait(randomInt(MIN_GAP_MS, MAX_GAP_MS), null);
  }

  private transition(id: string, from: BatchStatus[], to: BatchStatus, actor: string): boolean {
    const marks = from.map(() => "?").join(",");
    const ok = this.d.db.prepare(`UPDATE batches SET status = ?, note = NULL WHERE id = ? AND status IN (${marks})`).run(to, id, ...from).changes === 1;
    if (ok) this.d.audit.record(actor, `batch.${to.toLowerCase()}`, id);
    return ok;
  }

  private hash(items: Pick<ItemRow, "jid" | "body">[], attachmentIds: string, sendAs: string): string {
    return sha256Hex(JSON.stringify([items.map((i) => [i.jid, i.body]), attachmentIds, sendAs]));
  }

  private isOptedOut(jid: string): boolean {
    return this.d.db.prepare("SELECT 1 FROM bulk_optouts WHERE jid = ?").get(jid) !== undefined;
  }

  private row(id: string): BatchRow | undefined {
    return this.d.db.prepare("SELECT * FROM batches WHERE id = ?").get(id) as BatchRow | undefined;
  }

  private items(id: string): ItemRow[] {
    return this.d.db.prepare("SELECT * FROM batch_items WHERE batch_id = ? ORDER BY position").all(id) as ItemRow[];
  }
}
