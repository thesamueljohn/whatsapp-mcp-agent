import type { CountryCode } from "libphonenumber-js";
import type { Db } from "../database/db.js";
import { e164ToJid, isGroupJid, jidToE164, normalizePhone } from "./phone.js";
import type { ChatRecord, ContactRecord } from "./transport.js";

export interface Candidate {
  jid: string;
  name: string;
  phone: string | null;
  isGroup: boolean;
  matchedBy: "alias" | "phone" | "name";
  lastActivityAt: number | null;
}

export type Resolution =
  | { status: "resolved"; recipient: Candidate; verified: boolean }
  | { status: "ambiguous"; candidates: Candidate[] }
  | { status: "none" };

const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export class ContactsDirectory {
  constructor(
    private readonly db: Db,
    private readonly region: () => CountryCode = () => "NG",
  ) {}

  upsertContacts(records: ContactRecord[]): void {
    const now = Date.now();
    const put = this.db.prepare(
      `INSERT INTO contacts (jid, lid, phone_e164, display_name, push_name, is_group, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(jid) DO UPDATE SET lid = COALESCE(excluded.lid, lid), phone_e164 = COALESCE(excluded.phone_e164, phone_e164),
         display_name = COALESCE(excluded.display_name, display_name), push_name = COALESCE(excluded.push_name, push_name), updated_at = excluded.updated_at`,
    );
    this.db.transaction(() => {
      for (const r of records) {
        const jid = r.phoneJid ?? r.jid;
        if (!jid || jid === "status@broadcast") continue;
        const lid = r.lid ?? (r.jid.endsWith("@lid") ? r.jid : undefined);
        if (r.phoneJid && lid) this.mergeLid(lid, r.phoneJid);
        put.run(jid, lid ?? null, jidToE164(jid), r.name ?? null, r.pushName ?? null, isGroupJid(jid) ? 1 : 0, now);
      }
    })();
  }

  /** True if the jid is a synced contact or chat (not just a number somebody typed). */
  isKnown(jid: string): boolean {
    return this.db.prepare("SELECT 1 FROM contacts WHERE jid = ? UNION SELECT 1 FROM chats WHERE jid = ?").get(jid, jid) !== undefined;
  }

  /** Maps a LID chat id to its phone-number id when the mapping is known. */
  canonicalJid(jid: string): string {
    if (!jid.endsWith("@lid")) return jid;
    return (this.db.prepare("SELECT jid FROM contacts WHERE lid = ?").get(jid) as { jid: string } | undefined)?.jid ?? jid;
  }

  noteIncoming(jid: string, ts: number): void {
    this.db.prepare("INSERT INTO last_incoming (jid, ts) VALUES (?, ?) ON CONFLICT(jid) DO UPDATE SET ts = MAX(ts, excluded.ts)").run(jid, ts);
  }

  /** When this chat last wrote to the owner (0 if not seen). */
  lastIncoming(jid: string): number {
    return (this.db.prepare("SELECT ts FROM last_incoming WHERE jid = ?").get(jid) as { ts: number } | undefined)?.ts ?? 0;
  }

  /** Phone-number ids of everyone saved by name in the address book. */
  savedContactJids(): string[] {
    return (this.db.prepare("SELECT jid FROM contacts WHERE is_group = 0 AND display_name IS NOT NULL AND jid LIKE '%@s.whatsapp.net'").all() as { jid: string }[]).map((r) => r.jid);
  }

  lidFor(jid: string): string | undefined {
    return (this.db.prepare("SELECT lid FROM contacts WHERE jid = ?").get(jid) as { lid: string | null } | undefined)?.lid ?? undefined;
  }

  /** Best display name for a chat id. */
  nameFor(jid: string): string {
    return this.candidateFor(jid, "name")?.name ?? jid;
  }

  /** True once at least one address-book (saved) contact name has been received. */
  hasSavedNames(): boolean {
    return this.db.prepare("SELECT 1 FROM contacts WHERE display_name IS NOT NULL AND is_group = 0 LIMIT 1").get() !== undefined;
  }

  /** Folds a LID-only row into its phone-number row once the mapping is known. */
  linkLid(lid: string, pn: string): void {
    this.db.transaction(() => {
      this.mergeLid(lid, pn);
      this.db
        .prepare(
          `INSERT INTO contacts (jid, lid, phone_e164, is_group, updated_at) VALUES (?, ?, ?, 0, ?)
           ON CONFLICT(jid) DO UPDATE SET lid = excluded.lid, updated_at = excluded.updated_at`,
        )
        .run(pn, lid, jidToE164(pn), Date.now());
    })();
  }

  private mergeLid(lid: string, pn: string): void {
    const old = this.db.prepare("SELECT display_name, push_name FROM contacts WHERE jid = ?").get(lid) as
      | { display_name: string | null; push_name: string | null }
      | undefined;
    if (!old || lid === pn) return;
    this.db
      .prepare(
        `INSERT INTO contacts (jid, lid, phone_e164, display_name, push_name, is_group, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(jid) DO UPDATE SET display_name = COALESCE(display_name, excluded.display_name), push_name = COALESCE(push_name, excluded.push_name), lid = excluded.lid`,
      )
      .run(pn, lid, jidToE164(pn), old.display_name, old.push_name, Date.now());
    this.db.prepare("DELETE FROM contacts WHERE jid = ?").run(lid);
  }

  upsertChats(chats: ChatRecord[]): void {
    const put = this.db.prepare(
      `INSERT INTO chats (jid, name, is_group, last_message_at, unread_count, updated_at) VALUES (?, ?, ?, ?, COALESCE(?, 0), ?)
       ON CONFLICT(jid) DO UPDATE SET name = COALESCE(excluded.name, name),
         last_message_at = MAX(COALESCE(excluded.last_message_at, 0), COALESCE(last_message_at, 0)),
         unread_count = CASE WHEN excluded.unread_count = 0 THEN unread_count ELSE excluded.unread_count END, updated_at = excluded.updated_at`,
    );
    const now = Date.now();
    this.db.transaction(() => {
      for (const c of chats) {
        if (c.jid === "status@broadcast") continue;
        put.run(c.jid, c.name ?? null, isGroupJid(c.jid) ? 1 : 0, c.lastMessageAt ?? null, c.unreadCount ?? null, now);
      }
    })();
  }

  touchChat(jid: string, ts: number): void {
    this.upsertChats([{ jid, lastMessageAt: ts }]);
  }

  setAlias(alias: string, jid: string): void {
    this.db
      .prepare("INSERT INTO recipient_aliases (alias, jid, created_at) VALUES (?, ?, ?) ON CONFLICT(alias) DO UPDATE SET jid = excluded.jid")
      .run(alias.trim(), jid, Date.now());
  }

  deleteAlias(alias: string): boolean {
    return this.db.prepare("DELETE FROM recipient_aliases WHERE alias = ?").run(alias.trim()).changes > 0;
  }

  listAliases(): { alias: string; jid: string }[] {
    return this.db.prepare("SELECT alias, jid FROM recipient_aliases ORDER BY alias").all() as { alias: string; jid: string }[];
  }

  private candidateFor(jid: string, matchedBy: Candidate["matchedBy"]): Candidate | null {
    const c = this.db.prepare("SELECT display_name, push_name, phone_e164 FROM contacts WHERE jid = ?").get(jid) as
      | { display_name: string | null; push_name: string | null; phone_e164: string | null }
      | undefined;
    const chat = this.db.prepare("SELECT name, last_message_at, is_group FROM chats WHERE jid = ?").get(jid) as
      | { name: string | null; last_message_at: number | null; is_group: number }
      | undefined;
    if (!c && !chat && !isGroupJid(jid)) return null;
    const phone = c?.phone_e164 ?? jidToE164(jid);
    return {
      jid,
      name: c?.display_name ?? chat?.name ?? c?.push_name ?? phone ?? jid,
      phone,
      isGroup: isGroupJid(jid),
      matchedBy,
      lastActivityAt: chat?.last_message_at ?? null,
    };
  }

  /** Searches contacts (name/push name/phone), aliases and group names. Never returns group participants. */
  search(query: string, opts: { limit?: number; groups?: boolean; contacts?: boolean } = {}): Candidate[] {
    const q = query.trim();
    if (!q) return [];
    const limit = opts.limit ?? 10;
    const found = new Map<string, Candidate>();
    const add = (jid: string, by: Candidate["matchedBy"]) => {
      if (found.has(jid)) return;
      const c = this.candidateFor(jid, by);
      if (c && (c.isGroup ? opts.groups !== false : opts.contacts !== false)) found.set(jid, c);
    };
    for (const a of this.db.prepare("SELECT jid FROM recipient_aliases WHERE alias LIKE ? ESCAPE '\\'").all(like(q)) as { jid: string }[]) add(a.jid, "alias");
    const e164 = normalizePhone(q, this.region());
    if (e164) for (const r of this.db.prepare("SELECT jid FROM contacts WHERE phone_e164 = ?").all(e164) as { jid: string }[]) add(r.jid, "phone");
    const digits = q.replace(/\D/g, "");
    if (digits.length >= 5)
      for (const r of this.db.prepare("SELECT jid FROM contacts WHERE phone_e164 LIKE ? LIMIT 50").all(`%${digits}%`) as { jid: string }[]) add(r.jid, "phone");
    for (const r of this.db
      .prepare("SELECT jid FROM contacts WHERE display_name LIKE ? ESCAPE '\\' OR push_name LIKE ? ESCAPE '\\' LIMIT 50")
      .all(like(q), like(q)) as { jid: string }[])
      add(r.jid, "name");
    for (const r of this.db.prepare("SELECT jid FROM chats WHERE name LIKE ? ESCAPE '\\' LIMIT 50").all(like(q)) as { jid: string }[]) add(r.jid, "name");

    const lower = q.toLowerCase();
    const rank = (c: Candidate) => (c.matchedBy === "alias" ? 0 : c.name.toLowerCase() === lower ? 1 : 2);
    return [...found.values()]
      .sort((a, b) => rank(a) - rank(b) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.name.localeCompare(b.name))
      .slice(0, limit);
  }

  /** Resolves free text to exactly one recipient, or returns candidates. Never guesses between several. */
  resolve(query: string): Resolution {
    const q = query.trim();
    const alias = this.db.prepare("SELECT jid FROM recipient_aliases WHERE alias = ?").get(q) as { jid: string } | undefined;
    if (alias) {
      const c = this.candidateFor(alias.jid, "alias") ?? { jid: alias.jid, name: q, phone: jidToE164(alias.jid), isGroup: isGroupJid(alias.jid), matchedBy: "alias" as const, lastActivityAt: null };
      return { status: "resolved", recipient: c, verified: true };
    }
    const e164 = normalizePhone(q, this.region());
    if (e164) {
      const jid = e164ToJid(e164);
      const known = this.candidateFor(jid, "phone");
      return {
        status: "resolved",
        recipient: known ?? { jid, name: e164, phone: e164, isGroup: false, matchedBy: "phone", lastActivityAt: null },
        verified: known !== null,
      };
    }
    const exact = this.search(q, { limit: 25 }).filter((c) => c.name.toLowerCase() === q.toLowerCase());
    const pool = exact.length ? exact : this.search(q, { limit: 25 });
    if (pool.length === 0) return { status: "none" };
    if (pool.length === 1) return { status: "resolved", recipient: pool[0]!, verified: true };
    return { status: "ambiguous", candidates: pool.slice(0, 10) };
  }

  listRecentChats(limit = 20, offset = 0): { jid: string; name: string; isGroup: boolean; lastMessageAt: number | null; unreadCount: number }[] {
    const rows = this.db
      .prepare("SELECT jid, name, is_group, last_message_at, unread_count FROM chats ORDER BY last_message_at DESC NULLS LAST LIMIT ? OFFSET ?")
      .all(limit, offset) as { jid: string; name: string | null; is_group: number; last_message_at: number | null; unread_count: number }[];
    return rows.map((r) => ({
      jid: r.jid,
      name: r.name ?? this.candidateFor(r.jid, "name")?.name ?? r.jid,
      isGroup: r.is_group === 1,
      lastMessageAt: r.last_message_at,
      unreadCount: r.unread_count,
    }));
  }

  counts(): { contacts: number; groups: number; chats: number } {
    const n = (sql: string) => (this.db.prepare(sql).get() as { n: number }).n;
    return {
      contacts: n("SELECT count(*) n FROM contacts WHERE is_group = 0"),
      groups: n("SELECT count(*) n FROM chats WHERE is_group = 1"),
      chats: n("SELECT count(*) n FROM chats"),
    };
  }
}
