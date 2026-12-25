import type { SettingsRepo } from "../database/settings.js";
import type { ContactsDirectory } from "../whatsapp/contacts.js";

/** Who sees a status posted through the agent: contacts saved by name, minus the owner's exclusions. */
export class StatusAudience {
  constructor(private readonly d: { settings: SettingsRepo; directory: ContactsDirectory }) {}

  viewers(): string[] {
    const out = new Set(this.d.settings.get("statusExclude"));
    return this.d.directory.savedContactJids().filter((jid) => !out.has(jid));
  }

  excluded(): { jid: string; name: string }[] {
    return this.d.settings.get("statusExclude").map((jid) => ({ jid, name: this.d.directory.nameFor(jid) }));
  }

  /** Adds by name or number (each must match exactly one contact) and removes by name, number or id. */
  update(change: { add?: string[]; remove?: string[] }): { status: "ok"; excluded: { jid: string; name: string }[]; viewers: number } | { status: "unresolved"; problems: string[] } {
    const problems: string[] = [];
    const find = (q: string): string | undefined => {
      if (q.includes("@")) return q;
      const r = this.d.directory.resolve(q);
      if (r.status === "resolved" && !r.recipient.isGroup) return this.d.directory.canonicalJid(r.recipient.jid);
      problems.push(`${q}: ${r.status === "ambiguous" ? "several matches" : "not found"}`);
      return undefined;
    };
    const add = (change.add ?? []).map(find);
    const remove = (change.remove ?? []).map(find);
    if (problems.length) return { status: "unresolved", problems };
    const set = new Set(this.d.settings.get("statusExclude"));
    for (const j of add) if (j) set.add(j);
    for (const j of remove) if (j) set.delete(j);
    this.d.settings.set("statusExclude", [...set].slice(0, 5000));
    return { status: "ok", excluded: this.excluded(), viewers: this.viewers().length };
  }
}
