import type { Db } from "../database/db.js";
import type { Cipher } from "../security/crypto.js";

/**
 * Encrypted copy of what this server sent. WhatsApp asks for a message again when a recipient could not
 * decrypt it, and poll votes can only be read with the secret inside the poll we sent.
 */
export class SentStore {
  constructor(
    private readonly db: Db,
    private readonly cipher: Cipher,
  ) {}

  save(waMessageId: string, chatJid: string, raw: Uint8Array): void {
    this.db
      .prepare("INSERT OR REPLACE INTO sent_messages (wa_message_id, chat_jid, content_enc, created_at) VALUES (?, ?, ?, ?)")
      .run(waMessageId, chatJid, this.cipher.encrypt(Buffer.from(raw), `sent:${waMessageId}`), Date.now());
  }

  get(waMessageId: string): Uint8Array | undefined {
    const r = this.db.prepare("SELECT content_enc FROM sent_messages WHERE wa_message_id = ?").get(waMessageId) as { content_enc: string } | undefined;
    return r ? this.cipher.decrypt(r.content_enc, `sent:${waMessageId}`) : undefined;
  }

  purgeOlderThan(cutoffMs: number): void {
    this.db.prepare("DELETE FROM sent_messages WHERE created_at < ?").run(cutoffMs);
  }
}
