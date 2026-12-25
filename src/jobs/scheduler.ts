import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { AuditLog } from "../database/audit.js";
import type { Db } from "../database/db.js";
import type { SettingsRepo } from "../database/settings.js";
import type { ComposeError, MessagingService, PrepareInput, SendAs } from "../approvals/messaging.js";
import type { MediaStore } from "../media/store.js";
import { sha256Hex } from "../security/crypto.js";
import type { PollDef } from "../polls/poll.js";
import type { PollService } from "../polls/service.js";
import type { ConnectionManager } from "../whatsapp/connection.js";

export type Recurrence = "none" | "daily" | "weekly";
type Status = "PENDING_APPROVAL" | "SCHEDULED" | "RUNNING" | "DONE" | "CANCELLED" | "MISSED" | "FAILED" | "UNKNOWN";

interface Row {
  id: string; recipient_jid: string; recipient_name: string; message_type: string; text: string | null; caption: string | null;
  attachment_ids: string; attachment_hashes: string; send_as: SendAs; first_run_at: number; run_at: number; recurrence: Recurrence;
  poll: string | null; results_of: string | null; status_post: string | null;
  status: Status; content_hash: string; unless_reply_since: number | null; created_by: string; approved_by: string | null; last_run_at: number | null; last_result: string | null; created_at: number;
}

export interface ScheduleView {
  id: string;
  recipient: { jid: string; name: string; isGroup: boolean };
  messageType: string;
  text: string | null;
  caption: string | null;
  poll: PollDef | null;
  /** For a message that reports a poll's results when it runs. */
  resultsOf: { pollId: string; question: string } | null;
  sendAt: string;
  repeat: Recurrence;
  status: Status;
  lastResult: string | null;
}

/** A run that is later than this (computer off, WhatsApp down) is reported as missed instead of sent late. */
export const GRACE_MS = 30 * 60_000;
const PERIOD: Record<Recurrence, number> = { none: 0, daily: 86_400_000, weekly: 7 * 86_400_000 };
const MAX_ACTIVE = 100;
const YEAR = 366 * 86_400_000;

export interface SchedulerDeps {
  db: Db;
  audit: AuditLog;
  settings: SettingsRepo;
  messaging: MessagingService;
  mediaStore: MediaStore;
  connection: ConnectionManager;
  polls?: PollService;
  now?: () => number;
}

const hashOf = (r: Pick<Row, "recipient_jid" | "message_type" | "text" | "caption" | "attachment_hashes" | "send_as" | "first_run_at" | "recurrence" | "poll" | "results_of" | "status_post">) =>
  sha256Hex(JSON.stringify([r.recipient_jid, r.message_type, r.text, r.caption, r.attachment_hashes, r.send_as, r.first_run_at, r.recurrence, ...(r.poll || r.results_of ? [r.poll, r.results_of] : []), ...(r.status_post ? [r.status_post] : [])]));

/** Sends approved content at a later time, always through MessagingService so every send safeguard applies. */
export class Scheduler {
  private busy = false;
  constructor(private readonly d: SchedulerDeps) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  create(input: Omit<PrepareInput, "quotedMessageId"> & { sendAt: number; repeat?: Recurrence; unlessReplySince?: number }, actor: string):
    | { status: "scheduled"; schedule: ScheduleView }
    | ComposeError {
    const now = this.now();
    if (!Number.isFinite(input.sendAt) || input.sendAt <= now) return { status: "invalid", error: "send_at must be in the future" };
    if (input.sendAt > now + YEAR) return { status: "invalid", error: "send_at cannot be more than a year ahead" };
    const active = (this.d.db.prepare("SELECT count(*) n FROM scheduled_sends WHERE status IN ('PENDING_APPROVAL','SCHEDULED')").get() as { n: number }).n;
    if (active >= MAX_ACTIVE) return { status: "invalid", error: `there are already ${MAX_ACTIVE} scheduled messages` };
    const c = this.d.messaging.compose(input);
    if (c.status !== "ok") return c;
    const needsApproval = this.d.settings.get("requireApproval");
    const base = {
      recipient_jid: c.jid, message_type: c.type, text: c.text, caption: c.caption, attachment_hashes: JSON.stringify(c.attachmentHashes),
      send_as: c.sendAs, first_run_at: input.sendAt, recurrence: input.repeat ?? "none", poll: c.poll, results_of: null, status_post: c.type === "status" ? c.target : null,
    };
    const row: Row = {
      ...base, unless_reply_since: input.unlessReplySince ?? null, id: randomUUID(), recipient_name: c.name, attachment_ids: JSON.stringify(c.attachmentIds), run_at: input.sendAt,
      status: needsApproval ? "PENDING_APPROVAL" : "SCHEDULED", content_hash: hashOf(base), created_by: actor,
      approved_by: needsApproval ? null : "auto-approval (owner disabled per-message approval)", last_run_at: null, last_result: null, created_at: now,
    };
    this.insert(row);
    this.keepMedia(row);
    this.d.audit.record(actor, "schedule.create", row.id, { recipient: row.recipient_jid, runAt: row.run_at, repeat: row.recurrence });
    return { status: "scheduled", schedule: this.view(row) };
  }

  private insert(row: Row): void {
    this.d.db
      .prepare(
        `INSERT INTO scheduled_sends (id, recipient_jid, recipient_name, message_type, text, caption, attachment_ids, attachment_hashes, send_as, first_run_at, run_at, recurrence, poll, results_of, status_post, status, content_hash, unless_reply_since, created_by, approved_by, created_at)
         VALUES (@id, @recipient_jid, @recipient_name, @message_type, @text, @caption, @attachment_ids, @attachment_hashes, @send_as, @first_run_at, @run_at, @recurrence, @poll, @results_of, @status_post, @status, @content_hash, @unless_reply_since, @created_by, @approved_by, @created_at)`,
      )
      .run(row);
  }

  /** Sends a summary of a poll's votes to the poll's own chat at the given time. The text is built when it runs. */
  createPollResults(input: { pollId: string; sendAt: number; names?: boolean }, actor: string): { status: "scheduled"; schedule: ScheduleView } | { status: "invalid"; error: string } {
    const now = this.now();
    if (!Number.isFinite(input.sendAt) || input.sendAt <= now) return { status: "invalid", error: "send_at must be in the future" };
    if (input.sendAt > now + YEAR) return { status: "invalid", error: "send_at cannot be more than a year ahead" };
    const sent = this.d.polls?.find(input.pollId);
    const pending = sent ? undefined : (this.d.db.prepare("SELECT recipient_jid, recipient_name, poll FROM drafts WHERE id = ? AND send_kind = 'poll'").get(input.pollId) as { recipient_jid: string; recipient_name: string; poll: string } | undefined);
    if (!sent && !pending) return { status: "invalid", error: "no poll with that id was sent by this agent" };
    const poll = { id: input.pollId, chat_jid: (sent?.chat_jid ?? pending!.recipient_jid) as string, question: sent?.question ?? (JSON.parse(pending!.poll) as { question: string }).question, name: pending?.recipient_name };
    const needsApproval = this.d.settings.get("requireApproval");
    const base = {
      recipient_jid: poll.chat_jid, message_type: "poll_results", text: null, caption: null, attachment_hashes: "[]", send_as: "auto" as SendAs,
      first_run_at: input.sendAt, recurrence: "none" as Recurrence, poll: null, status_post: null, results_of: JSON.stringify({ pollId: poll.id, names: input.names === true }),
    };
    const row: Row = {
      ...base, unless_reply_since: null, id: randomUUID(), recipient_name: poll.name ?? this.d.polls!.results(poll.id)!.chat.name, attachment_ids: "[]", run_at: input.sendAt,
      status: needsApproval ? "PENDING_APPROVAL" : "SCHEDULED", content_hash: hashOf(base), created_by: actor,
      approved_by: needsApproval ? null : "auto-approval (owner disabled per-message approval)", last_run_at: null, last_result: null, created_at: now,
    };
    this.insert(row);
    this.d.audit.record(actor, "schedule.create", row.id, { recipient: row.recipient_jid, runAt: row.run_at, resultsOf: poll.id });
    return { status: "scheduled", schedule: this.view(row) };
  }

  /** Owner-only (authenticated dashboard). */
  approve(id: string, actor: string): boolean {
    const ok = this.d.db.prepare("UPDATE scheduled_sends SET status = 'SCHEDULED', approved_by = ? WHERE id = ? AND status = 'PENDING_APPROVAL' AND run_at > ?").run(actor, id, this.now() - GRACE_MS).changes === 1;
    if (ok) this.d.audit.record(actor, "schedule.approve", id);
    return ok;
  }

  cancel(id: string, actor: string): boolean {
    const ok = this.d.db.prepare("UPDATE scheduled_sends SET status = 'CANCELLED' WHERE id = ? AND status IN ('PENDING_APPROVAL','SCHEDULED')").run(id).changes === 1;
    if (ok) this.d.audit.record(actor, "schedule.cancel", id);
    return ok;
  }

  list(limit = 50): ScheduleView[] {
    const rows = this.d.db
      .prepare("SELECT * FROM scheduled_sends ORDER BY (status IN ('PENDING_APPROVAL','SCHEDULED','RUNNING')) DESC, run_at ASC LIMIT ?")
      .all(limit) as Row[];
    return rows.map((r) => this.view(r));
  }

  /** A run interrupted by a restart may or may not have gone out, so it is never repeated. */
  recover(): void {
    for (const r of this.d.db.prepare("SELECT * FROM scheduled_sends WHERE status = 'RUNNING'").all() as Row[]) {
      this.finish(r, "UNKNOWN", "interrupted by a restart; not resent - check the chat");
    }
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const due = this.d.db
        .prepare("SELECT * FROM scheduled_sends WHERE status IN ('PENDING_APPROVAL','SCHEDULED') AND run_at <= ? ORDER BY run_at")
        .all(this.now()) as Row[];
      for (const r of due) await this.run(r);
    } finally {
      this.busy = false;
    }
  }

  start(logger: Logger, everyMs = 15_000): () => void {
    this.recover();
    const t = setInterval(() => void this.tick().catch((err) => logger.error({ err }, "scheduler failed")), everyMs);
    t.unref();
    return () => clearInterval(t);
  }

  private async run(r: Row): Promise<void> {
    if (r.unless_reply_since !== null) {
      const last = (this.d.db.prepare("SELECT ts FROM last_incoming WHERE jid = ?").get(r.recipient_jid) as { ts: number } | undefined)?.ts ?? 0;
      if (last > r.unless_reply_since) return this.finish(r, "CANCELLED", "not sent: they replied");
    }
    if (this.now() - r.run_at > GRACE_MS) {
      return this.finish(r, "MISSED", r.status === "PENDING_APPROVAL" ? "not approved in time" : "missed: this computer or WhatsApp was unavailable");
    }
    if (r.status !== "SCHEDULED") return;
    if (this.d.settings.get("sendingDisabled")) return this.finish(r, "FAILED", "skipped: sending was disabled (kill switch)");
    if (this.d.connection.status().state !== "CONNECTED") return; // retried on the next tick, within the grace window
    if (this.d.db.prepare("UPDATE scheduled_sends SET status = 'RUNNING' WHERE id = ? AND status = 'SCHEDULED'").run(r.id).changes !== 1) return;
    if (hashOf(r) !== r.content_hash) return this.finish(r, "FAILED", "content integrity check failed");

    const actor = `schedule:${r.id}`;
    const ids: string[] = JSON.parse(r.attachment_ids);
    let summary: string | undefined;
    if (r.results_of) {
      const ref = JSON.parse(r.results_of) as { pollId: string; names: boolean };
      summary = this.d.polls?.summaryText(ref.pollId, ref.names);
      if (!summary) return this.finish(r, "FAILED", "the poll is no longer available");
    }
    const p = this.d.messaging.prepare(
      { recipientJid: r.recipient_jid, text: summary ?? r.text ?? undefined, caption: r.caption ?? undefined, attachmentIds: ids, sendAs: r.send_as, poll: r.poll ? (JSON.parse(r.poll) as PollDef) : undefined,
        status: r.status_post ? { background: (JSON.parse(r.status_post) as { background?: string }).background, only: (JSON.parse(r.status_post) as { only?: string[] }).only } : undefined },
      actor,
    );
    if (p.status !== "prepared") return this.finish(r, "FAILED", p.status === "invalid" ? p.error : p.status);
    const hashes = p.draft.attachments.map((a) => a.sha256);
    if (JSON.stringify(hashes) !== r.attachment_hashes) return this.finish(r, "FAILED", "attachment changed or expired");
    if (p.draft.status === "AWAITING_APPROVAL") this.d.messaging.approve(p.draft.draftId, `${r.approved_by ?? "owner"} via ${actor}`);

    const res = await this.d.messaging.send(p.draft.draftId, actor, `${actor}:${r.run_at}`);
    switch (res.status) {
      case "SUBMITTED":
      case "DELIVERED":
      case "READ":
        return this.finish(r, "DONE", "sent");
      case "UNKNOWN":
        return this.finish(r, "UNKNOWN", "outcome unknown; not resent - check the chat");
      case "NOT_CONNECTED":
      case "BLOCKED": // e.g. hourly limit: nothing was sent, try again within the grace window
        this.d.db.prepare("UPDATE scheduled_sends SET status = 'SCHEDULED', last_result = ? WHERE id = ?").run(res.reason, r.id);
        return;
      default:
        return this.finish(r, "FAILED", "error" in res ? res.error : res.status);
    }
  }

  /** Records the outcome of one run; repeating schedules move to their next future slot. */
  private finish(r: Row, outcome: Status, note: string): void {
    const now = this.now();
    const period = PERIOD[r.recurrence];
    if (period && !(r.status === "PENDING_APPROVAL")) {
      let next = r.run_at + period;
      while (next <= now) next += period;
      this.d.db.prepare("UPDATE scheduled_sends SET status = 'SCHEDULED', run_at = ?, last_run_at = ?, last_result = ? WHERE id = ?").run(next, now, note, r.id);
      this.keepMedia({ ...r, run_at: next });
    } else {
      this.d.db.prepare("UPDATE scheduled_sends SET status = ?, last_run_at = ?, last_result = ? WHERE id = ?").run(outcome, now, note, r.id);
    }
    this.d.audit.record(`schedule:${r.id}`, "schedule.run", r.id, { outcome, note });
  }

  private keepMedia(r: Pick<Row, "attachment_ids" | "run_at">): void {
    for (const id of JSON.parse(r.attachment_ids) as string[]) this.d.mediaStore.keepUntil(id, r.run_at + 86_400_000);
  }

  private view(r: Row): ScheduleView {
    return {
      id: r.id,
      recipient: { jid: r.recipient_jid, name: r.recipient_name, isGroup: r.recipient_jid.endsWith("@g.us") },
      messageType: r.message_type, text: r.text, caption: r.caption, poll: r.poll ? (JSON.parse(r.poll) as PollDef) : null,
      resultsOf: r.results_of ? { pollId: (JSON.parse(r.results_of) as { pollId: string }).pollId, question: this.d.polls?.results((JSON.parse(r.results_of) as { pollId: string }).pollId)?.question ?? "(poll not sent yet)" } : null,
      sendAt: new Date(r.run_at).toISOString(),
      repeat: r.recurrence, status: r.status, lastResult: r.last_result,
    };
  }
}
