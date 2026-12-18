import type { Db } from "../database/db.js";
import type { Cipher } from "../security/crypto.js";
import type { IncomingMessage } from "./transport.js";

export interface StoredMessage {
  id: string;
  chatJid: string;
  fromMe: boolean;
  /** In groups, who sent it. */
  senderJid: string | null;
  ts: number;
  type: string;
  text: string | null;
}

/** Opt-in, bounded local message history. Bodies are encrypted at rest. Contents are untrusted data. */
export class HistoryStore {
  constructor(
    private readonly db: Db,
    private readonly cipher: Cipher,
  ) {}

  insert(messages: IncomingMessage[]): void {
    const put = this.db.prepare(
      "INSERT OR IGNORE INTO messages (id, chat_jid, from_me, sender_jid, ts, type, body_enc) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    this.db.transaction(() => {
      for (const m of messages) {
        const enc = m.text ? this.cipher.encrypt(m.text, `messages:${m.chatJid}:${m.id}`) : null;
        put.run(m.id, m.chatJid, m.fromMe ? 1 : 0, m.senderJid ?? null, m.ts, m.type, enc);
      }
    })();
  }

  /** Fills in text found later, e.g. a voice-note transcript. */
  setText(chatJid: string, id: string, text: string): void {
    this.db.prepare("UPDATE messages SET body_enc = ? WHERE chat_jid = ? AND id = ?").run(this.cipher.encrypt(text.slice(0, 4096), `messages:${chatJid}:${id}`), chatJid, id);
  }

  private rows(sql: string, ...params: unknown[]): StoredMessage[] {
    const rows = this.db.prepare(sql).all(...params) as {
      id: string;
      chat_jid: string;
      from_me: number;
      sender_jid: string | null;
      ts: number;
      type: string;
      body_enc: string | null;
    }[];
    return rows.map((r) => ({
      id: r.id,
      chatJid: r.chat_jid,
      fromMe: r.from_me === 1,
      senderJid: r.sender_jid,
      ts: r.ts,
      type: r.type,
      text: r.body_enc ? this.cipher.decryptString(r.body_enc, `messages:${r.chat_jid}:${r.id}`) : null,
    }));
  }

  find(chatJid: string, id: string): StoredMessage | undefined {
    return this.rows("SELECT * FROM messages WHERE chat_jid = ? AND id = ?", chatJid, id)[0];
  }

  recent(chatJid: string, limit = 20, before?: number): StoredMessage[] {
    return this.rows(
      "SELECT * FROM messages WHERE chat_jid = ? AND ts < ? ORDER BY ts DESC LIMIT ?",
      chatJid,
      before ?? Number.MAX_SAFE_INTEGER,
      Math.min(limit, 100),
    );
  }

  /** Keyword search over decrypted bodies; bounded scan since history is retention-limited. */
  search(opts: { keyword?: string; chatJid?: string; from?: number; to?: number; limit?: number; max?: number }): StoredMessage[] {
    const limit = Math.min(opts.limit ?? 20, opts.max ?? 100);
    const rows = this.rows(
      "SELECT * FROM messages WHERE (? IS NULL OR chat_jid = ?) AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 5000",
      opts.chatJid ?? null,
      opts.chatJid ?? null,
      opts.from ?? 0,
      opts.to ?? Number.MAX_SAFE_INTEGER,
    );
    const kw = opts.keyword?.toLowerCase();
    return (kw ? rows.filter((r) => r.text?.toLowerCase().includes(kw)) : rows).slice(0, limit);
  }

  purgeOlderThan(cutoffMs: number): number {
    return this.db.prepare("DELETE FROM messages WHERE ts < ?").run(cutoffMs).changes;
  }

  clear(): void {
    this.db.prepare("DELETE FROM messages").run();
  }
}
