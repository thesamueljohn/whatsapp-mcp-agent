import { randomUUID } from "node:crypto";
import type { MessagingService } from "../approvals/messaging.js";
import type { Db } from "../database/db.js";
import type { ContactsDirectory } from "../whatsapp/contacts.js";

export type OccasionKind = "birthday" | "anniversary" | "other";
export interface Occasion { id: string; recipient: { jid: string; name: string }; kind: OccasionKind; label: string | null; month: number; day: number }
export interface Upcoming extends Occasion { date: string; daysUntil: number }

const MAX = 500;
const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

type Problem = { status: "ambiguous"; candidates: { jid: string; name: string }[] } | { status: "not_found" } | { status: "invalid"; error: string };

/** Dates worth a message. Saving one sends nothing: a routine drafts the greeting for the owner to review. */
export class OccasionService {
  constructor(private readonly d: { db: Db; directory: ContactsDirectory; messaging: MessagingService; now?: () => number }) {}

  save(input: { recipient?: string; recipientJid?: string; kind: OccasionKind; label?: string; month: number; day: number }): { status: "saved"; occasion: Occasion } | Problem {
    if (!Number.isInteger(input.month) || input.month < 1 || input.month > 12 || !Number.isInteger(input.day) || input.day < 1 || input.day > DAYS[input.month - 1]!) return { status: "invalid", error: "that is not a real date" };
    const c = this.d.messaging.compose({ recipient: input.recipient, recipientJid: input.recipientJid, text: "x" });
    if (c.status === "ambiguous") return { status: "ambiguous", candidates: c.candidates.map(({ jid, name }) => ({ jid, name })) };
    if (c.status !== "ok") return c.status === "not_found" ? { status: "not_found" } : { status: "invalid", error: c.error };
    const jid = this.d.directory.canonicalJid(c.jid);
    if (jid.endsWith("@g.us")) return { status: "invalid", error: "occasions are for people, not groups" };
    if (!this.d.directory.isKnown(jid)) return { status: "invalid", error: "this is not one of your contacts or chats" };
    const count = (this.d.db.prepare("SELECT count(*) n FROM occasions").get() as { n: number }).n;
    const existing = this.d.db.prepare("SELECT id FROM occasions WHERE jid = ? AND kind = ? AND month = ? AND day = ?").get(jid, input.kind, input.month, input.day) as { id: string } | undefined;
    if (!existing && count >= MAX) return { status: "invalid", error: `at most ${MAX} saved dates` };
    const id = existing?.id ?? randomUUID();
    this.d.db
      .prepare(
        `INSERT INTO occasions (id, jid, name, kind, label, month, day, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(jid, kind, month, day) DO UPDATE SET label = excluded.label, name = excluded.name`,
      )
      .run(id, jid, c.name, input.kind, input.label?.trim().slice(0, 100) || null, input.month, input.day, Date.now());
    return { status: "saved", occasion: this.view(this.row(id)!) };
  }

  private row(id: string) {
    return this.d.db.prepare("SELECT * FROM occasions WHERE id = ?").get(id) as { id: string; jid: string; name: string; kind: OccasionKind; label: string | null; month: number; day: number } | undefined;
  }

  private view(r: NonNullable<ReturnType<OccasionService["row"]>>): Occasion {
    return { id: r.id, recipient: { jid: r.jid, name: this.d.directory.nameFor(r.jid) !== r.jid ? this.d.directory.nameFor(r.jid) : r.name }, kind: r.kind, label: r.label, month: r.month, day: r.day };
  }

  /** Dates coming up in the next `days` days (including today), soonest first. 29 February falls on 28 February in other years. */
  upcoming(days: number, timezone = "Africa/Lagos"): Upcoming[] {
    const now = this.d.now?.() ?? Date.now();
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
    const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
    const today = Date.UTC(get("year"), get("month") - 1, get("day"));
    const out: Upcoming[] = [];
    for (const r of this.d.db.prepare("SELECT * FROM occasions").all() as NonNullable<ReturnType<OccasionService["row"]>>[]) {
      for (const year of [get("year"), get("year") + 1]) {
        const leap = new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1;
        const day = r.month === 2 && r.day === 29 && !leap ? 28 : r.day;
        const at = Date.UTC(year, r.month - 1, day);
        const daysUntil = Math.round((at - today) / 86_400_000);
        if (daysUntil >= 0 && daysUntil <= days) {
          out.push({ ...this.view(r), date: new Date(at).toISOString().slice(0, 10), daysUntil });
          break;
        }
      }
    }
    return out.sort((a, b) => a.daysUntil - b.daysUntil || a.recipient.name.localeCompare(b.recipient.name));
  }

  remove(id: string): boolean {
    return this.d.db.prepare("DELETE FROM occasions WHERE id = ?").run(id).changes === 1;
  }
}
