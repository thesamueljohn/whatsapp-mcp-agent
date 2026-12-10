import { randomUUID } from "node:crypto";
import type { MessagingService } from "../approvals/messaging.js";
import type { AuditLog } from "../database/audit.js";
import type { Db } from "../database/db.js";
import type { Scheduler } from "../jobs/scheduler.js";
import type { Cipher } from "../security/crypto.js";
import type { ContactsDirectory } from "../whatsapp/contacts.js";

export interface ReplyDraft { id: string; recipient: { jid: string; name: string }; text: string; createdAt: number; theyWroteSince: boolean }
export interface FollowUp {
  id: string;
  recipient: { jid: string; name: string };
  note: string;
  dueAt: string;
  /** replied: they have written since. due: time passed with no reply. waiting: not yet due. */
  state: "replied" | "due" | "waiting";
  nudge: { text: string | null; status: string; result: string | null } | null;
}

type Target = { recipient?: string; recipientJid?: string };
export type Problem = { status: "ambiguous"; candidates: { jid: string; name: string }[] } | { status: "not_found" } | { status: "invalid"; error: string };

const MAX_OPEN = 100;

interface Deps { db: Db; cipher: Cipher; audit: AuditLog; directory: ContactsDirectory; messaging: MessagingService; scheduler: Scheduler; now?: () => number }

/** Replies prepared ahead for the owner to review, and "tell me / nudge them if they don't answer". */
export class AssistantService {
  constructor(private readonly d: Deps) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  private person(t: Target): { status: "ok"; jid: string; name: string } | Problem {
    const c = this.d.messaging.compose({ ...t, text: "x" });
    if (c.status === "ambiguous") return { status: "ambiguous", candidates: c.candidates.map(({ jid, name }) => ({ jid, name })) };
    if (c.status !== "ok") return c.status === "not_found" ? { status: "not_found" } : { status: "invalid", error: c.error };
    const jid = this.d.directory.canonicalJid(c.jid);
    if (!this.d.directory.isKnown(jid)) return { status: "invalid", error: "this is not one of your contacts or chats" };
    return { status: "ok", jid, name: c.name };
  }

  // ---- reply drafts ----

  /** Never sends. A newer draft for the same chat replaces the older one. */
  saveDraft(input: Target & { text: string }): { status: "saved"; id: string; name: string } | Problem {
    const text = input.text.trim();
    if (!text) return { status: "invalid", error: "text is required" };
    const p = this.person(input);
    if (p.status !== "ok") return p;
    this.d.db.prepare("UPDATE reply_drafts SET status = 'DISCARDED' WHERE jid = ? AND status = 'PENDING'").run(p.jid);
    const id = randomUUID();
    this.d.db.prepare("INSERT INTO reply_drafts (id, jid, name, body_enc, status, created_at) VALUES (?, ?, ?, ?, 'PENDING', ?)").run(id, p.jid, p.name, this.d.cipher.encrypt(text, `reply_drafts:${id}`), this.now());
    return { status: "saved", id, name: p.name };
  }

  /** Pending drafts. One is dropped from the list once something has been sent to that chat after it was written. */
  drafts(): ReplyDraft[] {
    const rows = this.d.db
      .prepare(
        `SELECT * FROM reply_drafts r WHERE status = 'PENDING' AND NOT EXISTS (
           SELECT 1 FROM drafts d WHERE d.recipient_jid = r.jid AND d.status IN ('SUBMITTED','DELIVERED','READ') AND d.created_at > r.created_at)
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(MAX_OPEN) as { id: string; jid: string; name: string; body_enc: string; created_at: number }[];
    return rows.map((r) => ({
      id: r.id,
      recipient: { jid: r.jid, name: r.name },
      text: this.d.cipher.decryptString(r.body_enc, `reply_drafts:${r.id}`),
      createdAt: r.created_at,
      theyWroteSince: this.d.directory.lastIncoming(r.jid) > r.created_at,
    }));
  }

  discardDraft(id: string): boolean {
    return this.d.db.prepare("UPDATE reply_drafts SET status = 'DISCARDED' WHERE id = ? AND status = 'PENDING'").run(id).changes === 1;
  }

  /** Owner-only (authenticated dashboard): the click is the approval, for exactly the text shown. */
  async sendDraft(id: string, text: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const draft = this.drafts().find((x) => x.id === id);
    if (!draft) return { ok: false, reason: "this draft is no longer pending" };
    const p = this.d.messaging.prepare({ recipientJid: draft.recipient.jid, text: text.trim() }, "owner");
    if (p.status !== "prepared") return { ok: false, reason: p.status === "invalid" ? p.error : p.status };
    if (p.draft.status === "AWAITING_APPROVAL") this.d.messaging.approve(p.draft.draftId, "owner");
    // Claimed before sending so a double click cannot send twice.
    if (!this.discardDraft(id)) return { ok: false, reason: "this draft is no longer pending" };
    const res = await this.d.messaging.send(p.draft.draftId, "owner", `reply-draft:${id}`);
    if (res.status === "SUBMITTED" || res.status === "DELIVERED" || res.status === "READ") {
      this.d.db.prepare("UPDATE reply_drafts SET status = 'SENT' WHERE id = ?").run(id);
      return { ok: true };
    }
    if (res.status === "UNKNOWN") return { ok: false, reason: "outcome unknown; check the chat before sending again" };
    this.d.db.prepare("UPDATE reply_drafts SET status = 'PENDING' WHERE id = ?").run(id);
    return { ok: false, reason: "error" in res ? res.error : "reason" in res ? res.reason : res.status };
  }

  // ---- follow-ups ----

  followUp(input: Target & { note: string; dueAt: number; nudge?: string }, actor: string): { status: "created"; followUp: FollowUp } | Problem {
    const now = this.now();
    if (!Number.isFinite(input.dueAt) || input.dueAt <= now) return { status: "invalid", error: "by must be in the future" };
    const p = this.person(input);
    if (p.status !== "ok") return p;
    if (p.jid.endsWith("@g.us")) return { status: "invalid", error: "follow-ups are for one person, not a group" };
    if (this.followUps().length >= MAX_OPEN) return { status: "invalid", error: `there are already ${MAX_OPEN} follow-ups` };
    let scheduleId: string | null = null;
    const nudge = input.nudge?.trim();
    if (nudge) {
      const s = this.d.scheduler.create({ recipientJid: p.jid, text: nudge, sendAt: input.dueAt, unlessReplySince: now }, actor);
      if (s.status !== "scheduled") return s.status === "ambiguous" ? { status: "invalid", error: "ambiguous recipient" } : s.status === "not_found" ? { status: "not_found" } : s;
      scheduleId = s.schedule.id;
    }
    const id = randomUUID();
    this.d.db.prepare("INSERT INTO follow_ups (id, jid, name, note, since, due_at, schedule_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, p.jid, p.name, input.note.trim(), now, input.dueAt, scheduleId);
    this.d.audit.record(actor, "followup.create", id, { recipient: p.jid, dueAt: input.dueAt, nudge: !!nudge });
    return { status: "created", followUp: this.followUps().find((f) => f.id === id)! };
  }

  followUps(): FollowUp[] {
    const rows = this.d.db
      .prepare(
        `SELECT f.*, s.text nudge_text, s.status nudge_status, s.last_result FROM follow_ups f
         LEFT JOIN scheduled_sends s ON s.id = f.schedule_id ORDER BY due_at LIMIT ?`,
      )
      .all(MAX_OPEN) as { id: string; jid: string; name: string; note: string; since: number; due_at: number; nudge_text: string | null; nudge_status: string | null; last_result: string | null }[];
    return rows.map((r) => ({
      id: r.id,
      recipient: { jid: r.jid, name: r.name },
      note: r.note,
      dueAt: new Date(r.due_at).toISOString(),
      state: this.d.directory.lastIncoming(r.jid) > r.since ? "replied" : this.now() >= r.due_at ? "due" : "waiting",
      nudge: r.nudge_status ? { text: r.nudge_text, status: r.nudge_status, result: r.last_result } : null,
    }));
  }

  /** Removes the follow-up and cancels its nudge if it has not gone out. */
  closeFollowUp(id: string, actor: string): boolean {
    const r = this.d.db.prepare("SELECT schedule_id FROM follow_ups WHERE id = ?").get(id) as { schedule_id: string | null } | undefined;
    if (!r) return false;
    if (r.schedule_id) this.d.scheduler.cancel(r.schedule_id, actor);
    this.d.db.prepare("DELETE FROM follow_ups WHERE id = ?").run(id);
    return true;
  }

  purge(olderThan: number): void {
    this.d.db.prepare("DELETE FROM reply_drafts WHERE created_at < ?").run(olderThan);
    this.d.db.prepare("DELETE FROM follow_ups WHERE due_at < ?").run(olderThan);
  }
}
