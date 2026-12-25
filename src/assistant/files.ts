import { randomUUID } from "node:crypto";
import type { Db } from "../database/db.js";
import type { SettingsRepo } from "../database/settings.js";
import type { MediaStore, StoredMedia } from "../media/store.js";
import type { Cipher } from "../security/crypto.js";
import type { ContactsDirectory } from "../whatsapp/contacts.js";
import type { IncomingMessage, WaTransport } from "../whatsapp/transport.js";

export interface FoundFile {
  id: string;
  from: { jid: string; name: string };
  chat: { jid: string; name: string };
  kind: string;
  name: string;
  caption: string | null;
  mime: string;
  size: number;
  at: string;
}

interface Row { id: string; msg_id: string; chat_jid: string; sender_jid: string; kind: string; mime: string; size: number; ts: number; content_enc: string }
interface Content { name: string; caption: string | null; raw: string }

/** An index of files people sent. Nothing is downloaded until the owner asks for one. */
export class FilesService {
  constructor(private readonly d: { db: Db; cipher: Cipher; settings: SettingsRepo; directory: ContactsDirectory; mediaStore: MediaStore; transport: WaTransport }) {}

  record(messages: IncomingMessage[]): void {
    if (!this.d.settings.get("historySyncEnabled")) return;
    const put = this.d.db.prepare("INSERT OR IGNORE INTO incoming_files (id, msg_id, chat_jid, sender_jid, kind, mime, size, ts, content_enc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const m of messages) {
      if (!m.file || m.fromMe) continue;
      const id = randomUUID();
      const chat = this.d.directory.canonicalJid(m.chatJid);
      const content: Content = { name: m.file.name.slice(0, 200), caption: m.text?.slice(0, 500) ?? null, raw: Buffer.from(m.file.raw).toString("base64") };
      put.run(id, m.id, chat, this.d.directory.canonicalJid(m.senderJid ?? m.chatJid), m.file.kind, m.file.mime, m.file.size, m.ts, this.d.cipher.encrypt(JSON.stringify(content), `file:${id}`));
    }
  }

  private content(r: Row): Content {
    return JSON.parse(this.d.cipher.decryptString(r.content_enc, `file:${r.id}`)) as Content;
  }

  private view(r: Row): FoundFile {
    const c = this.content(r);
    const who = (jid: string) => ({ jid, name: this.d.directory.nameFor(jid) });
    return { id: r.id, from: who(r.sender_jid), chat: who(r.chat_jid), kind: r.kind, name: c.name, caption: c.caption, mime: r.mime, size: r.size, at: new Date(r.ts).toISOString() };
  }

  /** Newest first. `person` matches what they sent directly or in a group; `words` match the file name or caption. */
  find(q: { jid?: string; words?: string; kind?: string; days?: number; limit?: number }): FoundFile[] {
    const since = Date.now() - (q.days ?? 30) * 86_400_000;
    const rows = this.d.db
      .prepare("SELECT * FROM incoming_files WHERE ts >= ? AND (? IS NULL OR chat_jid = ? OR sender_jid = ?) AND (? IS NULL OR kind = ?) ORDER BY ts DESC LIMIT 2000")
      .all(since, q.jid ?? null, q.jid ?? null, q.jid ?? null, q.kind ?? null, q.kind ?? null) as Row[];
    const words = q.words?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const out: FoundFile[] = [];
    for (const r of rows) {
      const f = this.view(r);
      const haystack = `${f.name} ${f.caption ?? ""}`.toLowerCase();
      if (words.every((w) => haystack.includes(w))) out.push(f);
      if (out.length >= (q.limit ?? 20)) break;
    }
    return out;
  }

  /** Downloads one file into the encrypted media store. */
  async fetch(id: string): Promise<{ media: StoredMedia; data: Buffer }> {
    const r = this.d.db.prepare("SELECT * FROM incoming_files WHERE id = ?").get(id) as Row | undefined;
    if (!r) throw new Error("no file with that id");
    if (r.size > this.d.mediaStore.maxBytes) throw new Error("that file is larger than this server accepts");
    if (!this.d.transport.downloadFile) throw new Error("downloading is not available");
    const c = this.content(r);
    const data = await this.d.transport.downloadFile(r.chat_jid, r.msg_id, Buffer.from(c.raw, "base64"));
    return { media: await this.d.mediaStore.save(data, c.name, "upload"), data };
  }

  purge(olderThan: number): void {
    this.d.db.prepare("DELETE FROM incoming_files WHERE ts < ?").run(olderThan);
  }

  clear(): void {
    this.d.db.prepare("DELETE FROM incoming_files").run();
  }
}
