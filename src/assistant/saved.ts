import type { Db } from "../database/db.js";
import type { ContactsDirectory } from "../whatsapp/contacts.js";

export interface Member { jid: string; name: string }
const MAX_SAVED = 100;

/** Named recipient lists ("family") and message templates. Neither sends anything by itself. */
export class SavedItems {
  constructor(private readonly d: { db: Db; directory: ContactsDirectory }) {}

  private put(kind: "list" | "template", name: string, value: string): boolean {
    const exists = this.value(kind, name) !== undefined;
    if (!exists && (this.d.db.prepare("SELECT count(*) n FROM saved WHERE kind = ?").get(kind) as { n: number }).n >= MAX_SAVED) return false;
    this.d.db.prepare("INSERT INTO saved (kind, name, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(kind, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(kind, name.trim(), value, Date.now());
    return true;
  }

  private value(kind: "list" | "template", name: string): string | undefined {
    return (this.d.db.prepare("SELECT value FROM saved WHERE kind = ? AND name = ?").get(kind, name.trim()) as { value: string } | undefined)?.value;
  }

  private all(kind: "list" | "template") {
    return this.d.db.prepare("SELECT name, value FROM saved WHERE kind = ? ORDER BY name").all(kind) as { name: string; value: string }[];
  }

  /** Saves a list only if every entry resolves to exactly one known contact or group. */
  saveList(name: string, queries: string[]):
    | { status: "saved"; members: Member[] }
    | { status: "unresolved"; problems: { query: string; problem: string; candidates?: Member[] }[] }
    | { status: "invalid"; error: string } {
    const members = new Map<string, Member>();
    const problems: { query: string; problem: string; candidates?: Member[] }[] = [];
    for (const query of queries) {
      const q = query.trim();
      if (q.includes("@")) {
        if (this.d.directory.isKnown(q)) members.set(q, { jid: q, name: this.d.directory.nameFor(q) });
        else problems.push({ query, problem: "not one of your contacts or chats" });
        continue;
      }
      const r = this.d.directory.resolve(q);
      if (r.status === "ambiguous") problems.push({ query, problem: "several matches", candidates: r.candidates.map(({ jid, name }) => ({ jid, name })) });
      else if (r.status !== "resolved" || !this.d.directory.isKnown(r.recipient.jid)) problems.push({ query, problem: "not found" });
      else members.set(r.recipient.jid, { jid: r.recipient.jid, name: r.recipient.name });
    }
    if (problems.length) return { status: "unresolved", problems };
    if (members.size === 0) return { status: "invalid", error: "a list needs at least one member" };
    if (!this.put("list", name, JSON.stringify([...members.keys()]))) return { status: "invalid", error: `at most ${MAX_SAVED} lists` };
    return { status: "saved", members: [...members.values()] };
  }

  members(name: string): string[] | undefined {
    const v = this.value("list", name);
    return v === undefined ? undefined : (JSON.parse(v) as string[]);
  }

  lists(): { name: string; members: Member[] }[] {
    return this.all("list").map((r) => ({ name: r.name, members: (JSON.parse(r.value) as string[]).map((jid) => ({ jid, name: this.d.directory.nameFor(jid) })) }));
  }

  saveTemplate(name: string, text: string): boolean {
    return this.put("template", name, text);
  }

  templates(): { name: string; text: string }[] {
    return this.all("template").map((r) => ({ name: r.name, text: r.value }));
  }

  remove(kind: "list" | "template", name: string): boolean {
    return this.d.db.prepare("DELETE FROM saved WHERE kind = ? AND name = ?").run(kind, name.trim()).changes > 0;
  }
}
