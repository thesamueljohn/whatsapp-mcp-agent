import { createHash } from "node:crypto";
import type { AuditLog } from "../database/audit.js";
import type { Db } from "../database/db.js";
import type { ContactsDirectory } from "../whatsapp/contacts.js";
import type { SentStore } from "../whatsapp/sent-store.js";
import type { IncomingMessage, WaTransport } from "../whatsapp/transport.js";
import type { PollDef } from "./poll.js";

const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

export interface PollResults {
  id: string;
  chat: { jid: string; name: string };
  question: string;
  multiple: boolean;
  createdAt: number;
  /** People who have voted (each counted once, even with several choices). */
  voters: number;
  options: { text: string; votes: number; voters?: string[] }[];
}

interface PollRow { id: string; chat_jid: string; question: string; options: string; multiple: number; created_at: number }

/** Polls we sent, and the votes people cast on them. Vote contents are only ever option counts and names. */
export class PollService {
  constructor(
    private readonly d: {
      db: Db;
      audit: AuditLog;
      sent: SentStore;
      directory: ContactsDirectory;
      transport: WaTransport;
      onError?: (e: unknown) => void;
    },
  ) {}

  register(p: { id: string; chatJid: string; draftId?: string; poll: PollDef }): void {
    this.d.db
      .prepare("INSERT OR IGNORE INTO polls (id, chat_jid, question, options, multiple, draft_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(p.id, p.chatJid, p.poll.question, JSON.stringify(p.poll.options), p.poll.multiple ? 1 : 0, p.draftId ?? null, Date.now());
  }

  /** Reads votes on our polls. Anything that cannot be decrypted is ignored. */
  handleIncoming(messages: IncomingMessage[]): void {
    for (const m of messages) {
      const v = m.pollVote;
      if (!v) continue;
      try {
        const poll = this.row(v.pollId);
        const creation = poll && this.d.sent.get(v.pollId);
        if (!poll || !creation) continue;
        const read = this.d.transport.decryptPollVote?.({ creation, pollId: v.pollId, creatorJids: v.creatorJids, voterJids: v.voterJids, enc: v.enc });
        if (!read) {
          this.d.audit.record("system", "poll.vote_unreadable", v.pollId);
          continue;
        }
        // A new vote replaces the voter's earlier one; an empty choice means they took their vote back.
        this.d.db
          .prepare(
            `INSERT INTO poll_votes (poll_id, voter_jid, selected, ts) VALUES (?, ?, ?, ?)
             ON CONFLICT(poll_id, voter_jid) DO UPDATE SET selected = excluded.selected, ts = excluded.ts WHERE excluded.ts >= ts`,
          )
          .run(v.pollId, this.d.directory.canonicalJid(read.voter), JSON.stringify(read.selected), m.ts);
      } catch (e) {
        this.d.onError?.(e);
      }
    }
  }

  private row(id: string): PollRow | undefined {
    return this.d.db.prepare("SELECT * FROM polls WHERE id = ?").get(id) as PollRow | undefined;
  }

  /** Accepts the poll's WhatsApp id or the id of the draft it was sent from. */
  find(ref: string): PollRow | undefined {
    return this.row(ref) ?? (this.d.db.prepare("SELECT * FROM polls WHERE draft_id = ?").get(ref) as PollRow | undefined);
  }

  results(ref: string, opts: { names?: boolean } = {}): PollResults | undefined {
    const p = this.find(ref);
    if (!p) return undefined;
    const options: string[] = JSON.parse(p.options);
    const votes = this.d.db.prepare("SELECT voter_jid, selected FROM poll_votes WHERE poll_id = ?").all(p.id) as { voter_jid: string; selected: string }[];
    const hashes = options.map(sha256Hex);
    const out = options.map((text) => ({ text, votes: 0, voters: [] as string[] }));
    let voters = 0;
    for (const v of votes) {
      const chosen: string[] = JSON.parse(v.selected);
      let any = false;
      chosen.forEach((h) => {
        const i = hashes.indexOf(h);
        if (i < 0) return;
        any = true;
        out[i]!.votes++;
        out[i]!.voters.push(this.d.directory.nameFor(v.voter_jid));
      });
      if (any) voters++;
    }
    return {
      id: p.id,
      chat: { jid: p.chat_jid, name: this.d.directory.nameFor(p.chat_jid) },
      question: p.question,
      multiple: p.multiple === 1,
      createdAt: p.created_at,
      voters,
      options: out.map((o) => (opts.names ? o : { text: o.text, votes: o.votes })),
    };
  }

  list(limit = 20, names = false): PollResults[] {
    const rows = this.d.db.prepare("SELECT id FROM polls ORDER BY created_at DESC LIMIT ?").all(Math.min(limit, 50)) as { id: string }[];
    return rows.map((r) => this.results(r.id, { names })!);
  }

  /** A short message summarising the votes, ready to send to the same chat. */
  summaryText(ref: string, names = false): string | undefined {
    const r = this.results(ref, { names });
    if (!r) return undefined;
    const lines = r.options.map((o) => `${o.text}: ${o.votes}${names && o.voters?.length ? ` (${o.voters.join(", ")})` : ""}`);
    return `Poll results - ${r.question}\n${lines.join("\n")}\n${r.voters} ${r.voters === 1 ? "person" : "people"} voted.`;
  }

  purge(olderThan: number): void {
    this.d.db.prepare("DELETE FROM polls WHERE created_at < ?").run(olderThan);
  }
}
