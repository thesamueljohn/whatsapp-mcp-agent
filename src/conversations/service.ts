import { randomUUID } from "node:crypto";
import type { MessagingService } from "../approvals/messaging.js";
import type { AuditLog } from "../database/audit.js";
import type { Db } from "../database/db.js";
import type { MediaStore } from "../media/store.js";
import type { Transcriber } from "../media/transcribe.js";
import { MAX_SPOKEN_CHARS, type Synthesizer } from "../media/tts.js";
import type { SettingsRepo } from "../database/settings.js";
import type { Cipher } from "../security/crypto.js";
import type { ConnectionManager } from "../whatsapp/connection.js";
import type { ContactsDirectory } from "../whatsapp/contacts.js";
import type { IncomingMessage } from "../whatsapp/transport.js";

type Status = "PENDING_APPROVAL" | "ACTIVE" | "ENDED";

interface Row {
  id: string; jid: string; name: string; goal: string; opening: string | null; status: Status; end_reason: string | null; summary: string | null;
  max_turns: number; turns: number; minutes: number; seen_seq: number; created_by: string; approved_by: string | null; created_at: number; expires_at: number;
}

export interface ConversationView {
  conversationId: string;
  contact: { jid: string; name: string };
  goal: string;
  openingMessage: string | null;
  status: Status;
  endReason: string | null;
  summary: string | null;
  turnsUsed: number;
  maxTurns: number;
  expiresAt: number;
}

export interface Line { from: "them" | "me"; text: string; at: number; image?: { data: string; mime: string } }

export type StartResult =
  | { status: "started"; conversation: ConversationView }
  | { status: "ambiguous"; candidates: { jid: string; name: string }[] }
  | { status: "not_found" }
  | { status: "invalid"; error: string };

export type WaitResult =
  | { status: "new_messages"; messages: Line[]; turnsLeft: number }
  | { status: "no_reply_yet"; turnsLeft: number }
  | { status: "awaiting_approval" }
  | { status: "ended"; reason: string; messages: Line[] }
  | { status: "not_found" };

export interface ConversationDeps {
  db: Db;
  audit: AuditLog;
  settings: SettingsRepo;
  directory: ContactsDirectory;
  messaging: MessagingService;
  connection: ConnectionManager;
  cipher: Cipher;
  /** Absent when no local speech model is installed. */
  transcribe?: Transcriber;
  /** Absent when no voice is installed; voice replies are then refused. */
  speak?: Synthesizer;
  mediaStore?: MediaStore;
  now?: () => number;
  /** Injected by tests; production waits like a person typing. */
  sleep?: (ms: number) => Promise<void>;
}

const SETTLE_MS = 6_000; // let a burst of messages finish before answering
const POLL_MS = 1_000;
const MAX_ACTIVE = 5;
const ECHO_WINDOW_MS = 2 * 60_000;
const MAX_BYTES = { audio: 2 * 1_048_576, image: 5 * 1_048_576 };
const MAX_HELD_IMAGES = 10;

const imageMime = (b: Buffer): string | undefined => {
  if (b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (b.subarray(0, 4).toString("latin1") === "\x89PNG") return "image/png";
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return undefined;
};

/**
 * Goal-driven back-and-forth with ONE person, driven by an MCP client (the server has no language model).
 * The limits live here: one chat, a turn cap, a time limit, one reply per incoming message, and an immediate
 * stop when the owner types in the chat themselves.
 */
export class ConversationService {
  /** Voice notes/images still being fetched, per conversation: replies wait for them. */
  private readonly pending = new Map<string, number>();
  /** Received pictures, in memory only, until the assistant reads them. */
  private readonly images = new Map<string, NonNullable<Line["image"]>>();

  constructor(private readonly d: ConversationDeps) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  private sleep(ms: number) {
    return this.d.sleep ? this.d.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms));
  }

  async start(
    input: { recipient?: string; recipientJid?: string; goal: string; openingMessage?: string; maxTurns?: number; minutes?: number },
    actor: string,
  ): Promise<StartResult> {
    const goal = input.goal.trim();
    if (!goal) return { status: "invalid", error: "goal is required" };
    const opening = input.openingMessage?.trim() || null;
    const c = this.d.messaging.compose({ recipient: input.recipient, recipientJid: input.recipientJid, text: opening ?? "x" });
    if (c.status === "ambiguous") return { status: "ambiguous", candidates: c.candidates.map(({ jid, name }) => ({ jid, name })) };
    if (c.status === "not_found") return { status: "not_found" };
    if (c.status === "invalid") return { status: "invalid", error: c.error };
    const jid = this.d.directory.canonicalJid(c.jid);
    if (jid.endsWith("@g.us")) return { status: "invalid", error: "automated conversations are not available in groups" };
    if (!this.d.directory.isKnown(jid)) return { status: "invalid", error: "this is not one of your contacts or chats" };
    this.expire();
    if (this.openFor(jid)) return { status: "invalid", error: "there is already a conversation with this person" };
    const open = (this.d.db.prepare("SELECT count(*) n FROM conversations WHERE status != 'ENDED'").get() as { n: number }).n;
    if (open >= MAX_ACTIVE) return { status: "invalid", error: `at most ${MAX_ACTIVE} conversations at a time` };

    const now = this.now();
    const needsApproval = this.d.settings.get("requireApproval");
    const minutes = Math.min(Math.max(input.minutes ?? 60, 5), 24 * 60);
    const row = {
      id: randomUUID(), jid, name: c.name, goal, opening, status: needsApproval ? "PENDING_APPROVAL" : "ACTIVE",
      max_turns: Math.min(Math.max(input.maxTurns ?? 10, 1), 30), minutes, created_by: actor,
      approved_by: needsApproval ? null : "auto-approval (owner disabled per-message approval)", created_at: now, expires_at: now + minutes * 60_000,
    };
    this.d.db
      .prepare(
        `INSERT INTO conversations (id, jid, name, goal, opening, status, max_turns, minutes, created_by, approved_by, created_at, expires_at)
         VALUES (@id, @jid, @name, @goal, @opening, @status, @max_turns, @minutes, @created_by, @approved_by, @created_at, @expires_at)`,
      )
      .run(row);
    this.d.audit.record(actor, "conversation.start", row.id, { recipient: jid });
    if (!needsApproval && opening) {
      const sent = await this.deliver(row.id, opening);
      if (sent !== "sent") {
        this.finish(row.id, `opening message not sent: ${sent}`);
        return { status: "invalid", error: `opening message not sent: ${sent}` };
      }
    }
    return { status: "started", conversation: this.view(row.id)! };
  }

  /** Owner-only (authenticated dashboard). The time limit starts now. */
  async approve(id: string, actor: string): Promise<boolean> {
    const r = this.row(id);
    if (!r || r.status !== "PENDING_APPROVAL") return false;
    this.d.db.prepare("UPDATE conversations SET status = 'ACTIVE', approved_by = ?, expires_at = ? WHERE id = ?").run(actor, this.now() + r.minutes * 60_000, id);
    this.d.audit.record(actor, "conversation.approve", id);
    if (r.opening) {
      const sent = await this.deliver(id, r.opening);
      if (sent !== "sent") this.finish(id, `opening message not sent: ${sent}`);
    }
    return true;
  }

  /** Blocks (briefly) until the other person has written something new and stopped typing for a moment. */
  async wait(id: string, timeoutMs: number): Promise<WaitResult> {
    const deadline = this.now() + timeoutMs;
    for (;;) {
      this.expire();
      const r = this.row(id);
      if (!r) return { status: "not_found" };
      if (r.status === "PENDING_APPROVAL") return { status: "awaiting_approval" };
      const unseen = this.d.db
        .prepare("SELECT seq, from_me, body_enc, wa_id, ts FROM conversation_messages WHERE conversation_id = ? AND seq > ? AND from_me = 0 ORDER BY seq")
        .all(id, r.seen_seq) as { seq: number; from_me: number; body_enc: string; wa_id: string; ts: number }[];
      const last = unseen.at(-1);
      const settled = last !== undefined && !this.pending.get(id) && (this.now() - last.ts >= SETTLE_MS || this.now() >= deadline);
      if (r.status === "ENDED" || settled) {
        if (last) this.d.db.prepare("UPDATE conversations SET seen_seq = ? WHERE id = ?").run(last.seq, id);
        const messages = unseen.map((m) => {
          const key = `${id}:${m.wa_id}`;
          const image = this.images.get(key);
          this.images.delete(key);
          return image ? { ...this.line(id, m), image } : this.line(id, m);
        });
        return r.status === "ENDED" ? { status: "ended", reason: r.end_reason ?? "ended", messages } : { status: "new_messages", messages, turnsLeft: r.max_turns - r.turns };
      }
      if (this.now() >= deadline) return { status: "no_reply_yet", turnsLeft: r.max_turns - r.turns };
      await this.sleep(POLL_MS);
    }
  }

  /** Sends one reply, only to this conversation's contact. */
  async reply(id: string, text: string, voice = false): Promise<{ status: "sent"; turnsLeft: number } | { status: "not_sent"; reason: string }> {
    this.expire();
    const body = text.trim();
    const r = this.row(id);
    if (!r) return { status: "not_sent", reason: "conversation not found" };
    if (r.status !== "ACTIVE") return { status: "not_sent", reason: r.end_reason ?? "conversation is not active" };
    if (!body) return { status: "not_sent", reason: "text is required" };
    if (voice && (!this.d.speak || !this.d.mediaStore)) return { status: "not_sent", reason: "text to voice is not set up on this server; reply in text" };
    if (voice && body.length > MAX_SPOKEN_CHARS) return { status: "not_sent", reason: `a voice reply can be at most ${MAX_SPOKEN_CHARS} characters` };
    // The conversation stays open at the cap so their last answer can still be read.
    if (r.turns >= r.max_turns) return { status: "not_sent", reason: "message limit reached; read any last reply, then end the conversation" };
    const lastMessage = this.d.db.prepare("SELECT from_me, seq FROM conversation_messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1").get(id) as
      | { from_me: number; seq: number }
      | undefined;
    if (lastMessage?.from_me) return { status: "not_sent", reason: "wait for their reply before writing again" };
    if (lastMessage && lastMessage.seq > r.seen_seq) return { status: "not_sent", reason: "they wrote something new; call wait_for_reply first" };

    await this.d.connection.setTyping(r.jid, true, voice ? "recording" : "composing");
    await this.sleep(voice ? Math.min(3_000 + body.length * 60, 15_000) : Math.min(2_000 + body.length * 40, 12_000));
    await this.d.connection.setTyping(r.jid, false);
    // Re-check: the owner may have taken over, or they may have written, while we were "typing".
    const current = this.row(id)!;
    if (current.status !== "ACTIVE") return { status: "not_sent", reason: current.end_reason ?? "conversation is not active" };
    const sent = await this.deliver(id, body, voice);
    if (sent !== "sent") return { status: "not_sent", reason: sent };
    const after = this.row(id)!;
    return { status: "sent", turnsLeft: after.max_turns - after.turns };
  }

  end(id: string, actor: string, summary?: string): boolean {
    const ok = this.finish(id, "ended", summary?.trim().slice(0, 2000));
    if (ok) this.d.audit.record(actor, "conversation.end", id);
    return ok;
  }

  view(id: string): ConversationView | undefined {
    const r = this.row(id);
    if (!r) return undefined;
    return {
      conversationId: r.id, contact: { jid: r.jid, name: r.name }, goal: r.goal, openingMessage: r.opening, status: r.status,
      endReason: r.end_reason, summary: r.summary, turnsUsed: r.turns, maxTurns: r.max_turns, expiresAt: r.expires_at,
    };
  }

  list(limit = 20): ConversationView[] {
    this.expire();
    return (this.d.db.prepare("SELECT id FROM conversations ORDER BY created_at DESC LIMIT ?").all(limit) as { id: string }[]).map((r) => this.view(r.id)!);
  }

  transcript(id: string): Line[] {
    return (this.d.db.prepare("SELECT from_me, body_enc, wa_id, ts FROM conversation_messages WHERE conversation_id = ? ORDER BY seq LIMIT 200").all(id) as {
      from_me: number; body_enc: string; wa_id: string; ts: number;
    }[]).map((m) => this.line(id, m));
  }

  /** Records messages in open conversations. A message typed by the owner ends the conversation. */
  handleIncoming(messages: IncomingMessage[]): void {
    for (const m of messages) {
      if (m.chatJid.endsWith("@g.us")) continue;
      const r = this.openFor(this.d.directory.canonicalJid(m.chatJid));
      if (!r || r.status !== "ACTIVE") continue;
      if (m.fromMe) {
        if (!this.isOurs(r, m)) this.finish(r.id, "you replied yourself");
        continue;
      }
      if (m.media) this.receiveMedia(r.id, m, m.media);
      else this.store(r.id, m.id, false, m.text ?? `[${m.type.replace(/Message$/, "")} - not text]`, this.now());
    }
  }

  /** Stores a placeholder at once, then fills in the transcript or picture when it is ready. */
  private receiveMedia(id: string, m: IncomingMessage, media: NonNullable<IncomingMessage["media"]>): void {
    const isAudio = media.kind === "audio";
    const label = isAudio ? "[voice note]" : `[image]${m.text ? ` ${m.text}` : ""}`;
    const failed = `${label} (could not be read here - ask the user to check the phone)`;
    if (!this.store(id, m.id, false, failed, this.now())) return;
    if ((isAudio && !this.d.transcribe) || media.size > MAX_BYTES[media.kind]) return;

    this.pending.set(id, (this.pending.get(id) ?? 0) + 1);
    void (async () => {
      const data = await media.load();
      if (data.length > MAX_BYTES[media.kind]) return;
      if (isAudio) {
        const text = await this.d.transcribe!(data);
        if (text) this.rewrite(id, m.id, `[voice note, auto-transcribed, may contain mistakes] ${text}`);
        return;
      }
      const mime = imageMime(data);
      if (!mime) return;
      this.images.set(`${id}:${m.id}`, { data: data.toString("base64"), mime });
      if (this.images.size > MAX_HELD_IMAGES) this.images.delete(this.images.keys().next().value!);
      this.rewrite(id, m.id, label);
    })()
      .catch(() => this.d.audit.record("system", "conversation.media_failed", id, { kind: media.kind }))
      .finally(() => this.pending.set(id, this.pending.get(id)! - 1));
  }

  private rewrite(id: string, waId: string, text: string): void {
    this.d.db
      .prepare("UPDATE conversation_messages SET body_enc = ? WHERE conversation_id = ? AND wa_id = ?")
      .run(this.d.cipher.encrypt(text.slice(0, 4096), `conversation:${id}:${waId}`), id, waId);
  }

  purge(olderThan: number): void {
    this.d.db.prepare("DELETE FROM conversations WHERE status = 'ENDED' AND created_at < ?").run(olderThan);
  }

  /** The echo of our own send can arrive before its id is saved, so match on recent text too. */
  private isOurs(r: Row, m: IncomingMessage): boolean {
    if (this.d.db.prepare("SELECT 1 FROM outgoing_messages WHERE wa_message_id = ?").get(m.id)) return true;
    return (
      this.d.db
        .prepare("SELECT 1 FROM drafts WHERE recipient_jid = ? AND status IN ('SUBMITTING','SUBMITTED','DELIVERED','READ','UNKNOWN') AND created_at > ? AND COALESCE(text, caption, '') = ?")
        .get(r.jid, this.now() - ECHO_WINDOW_MS, m.text ?? "") !== undefined
    );
  }

  private async deliver(id: string, text: string, voice = false): Promise<"sent" | string> {
    const r = this.row(id)!;
    const actor = `conversation:${id}`;
    let attachmentId: string | undefined;
    if (voice) {
      try {
        attachmentId = (await this.d.mediaStore!.save(await this.d.speak!(text), "voice-note.ogg", "upload")).id;
      } catch {
        return "could not make the voice note; reply in text";
      }
    }
    const p = this.d.messaging.prepare(attachmentId ? { recipientJid: r.jid, attachmentIds: [attachmentId], sendAs: "voice_note" } : { recipientJid: r.jid, text }, actor);
    if (p.status !== "prepared") return p.status === "invalid" ? p.error : p.status;
    if (p.draft.status === "AWAITING_APPROVAL") this.d.messaging.approve(p.draft.draftId, `${r.approved_by ?? "owner"} via ${actor}`);
    const res = await this.d.messaging.send(p.draft.draftId, actor, `${actor}:${r.turns + 1}:${p.draft.draftId}`);
    if (res.status === "SUBMITTED" || res.status === "DELIVERED" || res.status === "READ") {
      this.store(id, res.waMessageId, true, voice ? `[voice note] ${text}` : text, this.now());
      this.d.db.prepare("UPDATE conversations SET turns = turns + 1 WHERE id = ?").run(id);
      return "sent";
    }
    if (res.status === "UNKNOWN") {
      this.finish(id, "a send had an unknown outcome - check the chat");
      return "outcome unknown; not retried";
    }
    return "error" in res ? res.error : "reason" in res ? res.reason : res.status;
  }

  /** False when this message was already recorded. */
  private store(id: string, waId: string, fromMe: boolean, text: string, ts: number): boolean {
    return this.d.db
      .prepare("INSERT OR IGNORE INTO conversation_messages (conversation_id, wa_id, from_me, body_enc, ts) VALUES (?, ?, ?, ?, ?)")
      .run(id, waId, fromMe ? 1 : 0, this.d.cipher.encrypt(text.slice(0, 4096), `conversation:${id}:${waId}`), ts).changes === 1;
  }

  private line(id: string, m: { from_me: number; body_enc: string; wa_id: string; ts: number }): Line {
    return { from: m.from_me ? "me" : "them", text: this.d.cipher.decrypt(m.body_enc, `conversation:${id}:${m.wa_id}`).toString("utf8"), at: m.ts };
  }

  private finish(id: string, reason: string, summary?: string): boolean {
    return (
      this.d.db
        .prepare("UPDATE conversations SET status = 'ENDED', end_reason = CASE WHEN status = 'ENDED' THEN end_reason ELSE ? END, summary = COALESCE(?, summary) WHERE id = ? AND (status != 'ENDED' OR ? IS NOT NULL)")
        .run(reason, summary ?? null, id, summary ?? null).changes === 1
    );
  }

  private expire(): void {
    this.d.db.prepare("UPDATE conversations SET status = 'ENDED', end_reason = 'time limit reached' WHERE status != 'ENDED' AND expires_at < ?").run(this.now());
  }

  private openFor(jid: string): Row | undefined {
    this.expire();
    return this.d.db.prepare("SELECT * FROM conversations WHERE jid = ? AND status != 'ENDED'").get(jid) as Row | undefined;
  }

  private row(id: string): Row | undefined {
    return this.d.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as Row | undefined;
  }
}
