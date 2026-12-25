import { isOpusOgg, type VoiceConverter, type WaveformMaker } from "../media/voice.js";
import { randomUUID } from "node:crypto";
import type { Db } from "../database/db.js";
import type { AuditLog } from "../database/audit.js";
import type { SettingsRepo } from "../database/settings.js";
import type { MediaResolver } from "../media/types.js";
import { sha256Hex } from "../security/crypto.js";
import { normalizePoll, type PollDef, type PollInput } from "../polls/poll.js";
import type { Previewer } from "../media/link-preview.js";
import type { SentStore } from "../whatsapp/sent-store.js";
import type { HistoryStore } from "../whatsapp/history.js";
import { NotConnectedError, type ConnectionManager } from "../whatsapp/connection.js";
import type { Candidate, ContactsDirectory } from "../whatsapp/contacts.js";
import type { IncomingMessage, MessageKey, SendOptions, TransportEvent } from "../whatsapp/transport.js";

export type DraftStatus =
  | "DRAFT" | "AWAITING_APPROVAL" | "APPROVED" | "SUBMITTING" | "SUBMITTED"
  | "DELIVERED" | "READ" | "FAILED" | "UNKNOWN" | "EXPIRED" | "REJECTED";

export interface DraftRow {
  id: string;
  recipient_jid: string;
  recipient_name: string;
  message_type: "text" | "image" | "document";
  text: string | null;
  caption: string | null;
  poll: string | null;
  target: string | null;
  attachment_ids: string;
  attachment_hashes: string;
  send_as_document: number;
  send_kind: SendKind | null;
  quoted_message_id: string | null;
  content_hash: string;
  status: DraftStatus;
  created_at: number;
  expires_at: number;
}

export type MediaKind = "audio" | "video" | "voice_note";
export type SendKind = MediaKind | "poll" | "reaction" | "unsend" | "status";

export interface StatusTarget { media?: "image" | "video" | "voice_note"; background?: string; only?: string[]; revoke?: string }
export interface StatusInput { background?: string; only?: string[] }
export type MessageType = "text" | "image" | "document" | SendKind;
export type SendAs = "auto" | "image" | "document" | "video" | "audio" | "voice_note";

/** What an attachment is delivered as, or why the request cannot be honoured. */
function deliveryType(mime: string, sendAs: SendAs): MessageType | { error: string } {
  if (sendAs === "document") return "document";
  const natural: MessageType = mime.startsWith("image/") ? "image" : /^audio\/(ogg|mpeg|mp4|aac)$/.test(mime) ? "audio" : /^video\/(mp4|quicktime)$/.test(mime) ? "video" : "document";
  if (sendAs === "auto") return natural;
  if (sendAs === "voice_note") return mime.startsWith("audio/") ? "voice_note" : { error: "only audio files can be sent as a voice note" };
  return sendAs === natural ? natural : { error: `this ${mime} file cannot be sent as ${sendAs}` };
}

export interface PrepareInput {
  recipientJid?: string;
  recipient?: string;
  text?: string;
  caption?: string;
  attachmentIds?: string[];
  sendAsDocument?: boolean;
  sendAs?: SendAs;
  quotedMessageId?: string;
  /** Group text messages only: people to notify, each written as "@Name" in the text. */
  mentions?: string[];
  /** Post to the owner's status instead of sending to a chat. */
  status?: StatusInput;
  /** A poll instead of text or an attachment. */
  poll?: PollInput;
  /** React to, or delete, a message instead of sending content. */
  action?: { kind: "react"; messageId: string; emoji: string; fromMe?: boolean; participant?: string } | { kind: "unsend"; messageId: string };
}

export type ComposeError =
  | { status: "ambiguous"; candidates: Candidate[] }
  | { status: "not_found" }
  | { status: "invalid"; error: string };

export type Composed =
  | { status: "ok"; jid: string; name: string; type: MessageType; text: string | null; caption: string | null; attachmentIds: string[]; attachmentHashes: string[]; sendAs: SendAs; poll: string | null; target: string | null; quoted: string | null }
  | ComposeError;

export type PrepareResult =
  | { status: "prepared"; draft: DraftView }
  | { status: "ambiguous"; candidates: Candidate[] }
  | { status: "not_found" }
  | { status: "invalid"; error: string };

export interface DraftView {
  draftId: string;
  recipient: { jid: string; name: string; isGroup: boolean };
  messageType: MessageType;
  text: string | null;
  caption: string | null;
  attachments: { id: string; name: string; mime: string; size: number; sha256: string }[];
  poll: PollDef | null;
  sendAsDocument: boolean;
  status: DraftStatus;
  expiresAt: number;
  preview: string;
  approvalUrl: string;
}

export type SendResult =
  | { status: "SUBMITTED" | "DELIVERED" | "READ"; draftId: string; waMessageId: string; submittedAt: number; replay: boolean }
  | { status: "UNKNOWN"; draftId: string; note: string }
  | { status: "FAILED"; draftId: string; error: string }
  | { status: "NOT_APPROVED" | "EXPIRED" | "BLOCKED" | "NOT_CONNECTED" | "SENDING"; draftId: string; reason: string; approvalUrl?: string };

const isSendKind = (t: MessageType): t is SendKind => t === "audio" || t === "video" || t === "voice_note" || t === "poll" || t === "reaction" || t === "unsend" || t === "status";
const STATUS_JID = "status@broadcast";
const MAX_STATUS_PER_DAY = 10;
const STATUS_TIMEOUT_MS = 5 * 60_000; // many viewers take a while
const DEFAULT_BACKGROUND = "#0b7a57";
const UNSEND_WINDOW_MS = 48 * 3_600_000;
const DRAFT_TTL_MS = 15 * 60_000;
const APPROVAL_TTL_MS = 10 * 60_000;
const SEND_TIMEOUT_MS = 30_000;
/** WhatsApp takes long text messages; captions under media stay short. */
export const MAX_TEXT = 16_000;
const MAX_CAPTION = 4096;
const RANK: Record<string, number> = { SUBMITTED: 1, DELIVERED: 2, READ: 3 };

export interface MessagingDeps {
  db: Db;
  audit: AuditLog;
  settings: SettingsRepo;
  directory: ContactsDirectory;
  connection: ConnectionManager;
  media: MediaResolver;
  publicBaseUrl: string;
  sendTimeoutMs?: number;
  /** Absent when ffmpeg is not installed; only OGG/Opus files can then be voice notes. */
  toVoiceNote?: VoiceConverter;
  waveform?: WaveformMaker;
  /** Builds the card shown under a message with a link. */
  preview?: Previewer;
  /** Keeps a copy of what was sent, and records polls so their votes can be read. */
  sent?: SentStore;
  /** Lets a quote or reaction find who sent a message and what it said. */
  history?: HistoryStore;
  /** Everyone who sees a status by default. */
  statusViewers?: () => string[];
  polls?: { register(p: { id: string; chatJid: string; draftId?: string; poll: PollDef }): void };
}

/** The only code path that can transmit a message. Used by both MCP tools and dashboard routes. */
export class MessagingService {
  constructor(private readonly d: MessagingDeps) {}

  static contentHash(f: { recipientJid: string; type: string; text: string | null; caption: string | null; attachmentHashes: string[]; sendAsDocument: boolean; quoted: string | null; poll?: string | null; target?: string | null }): string {
    const { poll, target, ...rest } = f;
    // Only polls and actions add a field, so the hash of every other message is unchanged.
    return sha256Hex(JSON.stringify({ v: 1, ...rest, ...(poll ? { poll } : {}), ...(target ? { target } : {}) }));
  }

  private hashOf(r: DraftRow): string {
    return MessagingService.contentHash({
      recipientJid: r.recipient_jid, type: r.send_kind ?? r.message_type, text: r.text, caption: r.caption,
      attachmentHashes: JSON.parse(r.attachment_hashes), sendAsDocument: r.send_as_document === 1, quoted: r.quoted_message_id, poll: r.poll, target: r.target,
    });
  }

  /** Who sent a message and what it said, as far as saved history knows, so a quote or reaction points at the right one. */
  private quoteFor(chatJid: string, messageId: string | undefined): string | null {
    if (!messageId) return null;
    const m = this.d.history?.find(chatJid, messageId);
    return m ? JSON.stringify({ id: m.id, fromMe: m.fromMe, ...(m.senderJid ? { participant: m.senderJid } : {}), ...(m.text ? { text: m.text.slice(0, 200) } : {}) }) : messageId;
  }

  private targetFor(chatJid: string, id: string, fromMe: boolean | undefined, participant: string | undefined): { id: string; fromMe: boolean; participant?: string } | { error: string } {
    const known = this.d.history?.find(chatJid, id);
    const mine = known?.fromMe ?? fromMe ?? false;
    const who = participant ?? known?.senderJid ?? undefined;
    if (chatJid.endsWith("@g.us") && !mine && !who) return { error: "in a group I need to know who sent that message; turn on message history so it can be looked up" };
    return { id, fromMe: mine, ...(who && !mine ? { participant: who } : {}) };
  }

  /** Resolves the recipient and validates the content. Stores and sends nothing. */
  compose(input: PrepareInput): Composed {
    if (input.status) return this.composeStatus(input);
    let jid = input.recipientJid;
    let name: string | undefined;
    if (!jid) {
      if (!input.recipient?.trim()) return { status: "invalid", error: "recipient or recipient_jid is required" };
      const r = this.d.directory.resolve(input.recipient);
      if (r.status === "none") return { status: "not_found" };
      if (r.status === "ambiguous") return { status: "ambiguous", candidates: r.candidates };
      jid = r.recipient.jid;
      name = r.recipient.name;
    } else {
      if (!/^[\w.:-]+@(s\.whatsapp\.net|g\.us|lid)$/.test(jid)) return { status: "invalid", error: "malformed recipient_jid" };
      const known = this.d.directory.search(jid.split("@")[0]!, { limit: 5 }).find((c) => c.jid === jid);
      name = known?.name ?? jid;
    }

    const quoted = this.quoteFor(jid, input.quotedMessageId);
    if (input.action) {
      if (input.text?.trim() || input.caption?.trim() || input.attachmentIds?.length || input.poll) return { status: "invalid", error: "a reaction or delete cannot be combined with other content" };
      const a = input.action;
      if (a.kind === "react") {
        const emoji = a.emoji.trim();
        if (emoji.length > 8) return { status: "invalid", error: "react with a single emoji, or an empty one to remove a reaction" };
        const target = this.targetFor(jid, a.messageId, a.fromMe, a.participant);
        if ("error" in target) return { status: "invalid", error: target.error };
        return { status: "ok", jid, name: name ?? jid, type: "reaction", text: emoji || null, caption: null, attachmentIds: [], attachmentHashes: [], sendAs: "auto", poll: null, target: JSON.stringify(target), quoted: null };
      }
      const own = this.d.db
        .prepare("SELECT o.submitted_at, d.recipient_jid FROM outgoing_messages o JOIN drafts d ON d.id = o.draft_id WHERE o.wa_message_id = ? AND o.status IN ('SUBMITTED','DELIVERED','READ')")
        .get(a.messageId) as { submitted_at: number | null; recipient_jid: string } | undefined;
      if (!own || own.recipient_jid !== jid) return { status: "invalid", error: "only a message this agent sent to this chat can be deleted" };
      if (Date.now() - (own.submitted_at ?? 0) > UNSEND_WINDOW_MS) return { status: "invalid", error: "WhatsApp only deletes for everyone within about two days of sending" };
      return { status: "ok", jid, name: name ?? jid, type: "unsend", text: null, caption: null, attachmentIds: [], attachmentHashes: [], sendAs: "auto", poll: null, target: JSON.stringify({ id: a.messageId, fromMe: true }), quoted: null };
    }
    if (input.poll) {
      if (input.text?.trim() || input.caption?.trim() || input.attachmentIds?.length) return { status: "invalid", error: "a poll cannot be combined with text or an attachment" };
      const p = normalizePoll(input.poll);
      if ("error" in p) return { status: "invalid", error: p.error };
      return { status: "ok", jid, name: name ?? jid, type: "poll", text: null, caption: null, attachmentIds: [], attachmentHashes: [], sendAs: "auto", poll: JSON.stringify(p), target: null, quoted };
    }
    const ids = input.attachmentIds ?? [];
    if (ids.length > 1) return { status: "invalid", error: "only one attachment per message is supported" };
    const text = input.text?.trim() || null;
    const caption = input.caption?.trim() || null;
    if ((text?.length ?? 0) > MAX_TEXT) return { status: "invalid", error: `text exceeds ${MAX_TEXT} characters` };
    if ((caption?.length ?? 0) > MAX_CAPTION) return { status: "invalid", error: `caption exceeds ${MAX_CAPTION} characters` };
    let type: MessageType = "text";
    const attachmentHashes: string[] = [];
    if (ids.length === 0) {
      if (!text) return { status: "invalid", error: "text is required when there is no attachment" };
    } else {
      const m = this.d.media.get(ids[0]!);
      if (!m || m.expiresAt < Date.now()) return { status: "invalid", error: "attachment not found or expired" };
      attachmentHashes.push(m.sha256);
      const picked = deliveryType(m.mime, input.sendAsDocument ? "document" : (input.sendAs ?? "auto"));
      if (typeof picked !== "string") return { status: "invalid", error: picked.error };
      if (picked === "voice_note" && !this.d.toVoiceNote && m.mime !== "audio/ogg") {
        return { status: "invalid", error: "voice notes from this format need ffmpeg, which is not installed; send it as audio instead" };
      }
      if ((picked === "voice_note" || picked === "audio") && (caption || text)) {
        return { status: "invalid", error: "audio and voice notes cannot carry text; send the text as a separate message" };
      }
      type = picked;
    }
    let mentionTarget: string | null = null;
    if (input.mentions?.length) {
      if (!jid.endsWith("@g.us") || type !== "text") return { status: "invalid", error: "mentions work in text messages to a group" };
      const mentions: { jid: string; name: string }[] = [];
      for (const name of input.mentions) {
        const r = this.d.directory.resolve(name);
        if (r.status !== "resolved" || r.recipient.isGroup) return { status: "invalid", error: `"${name}" does not match exactly one contact` };
        if (!text!.toLowerCase().includes(`@${name.toLowerCase()}`)) return { status: "invalid", error: `write "@${name}" in the text where the mention should appear` };
        mentions.push({ jid: this.d.directory.canonicalJid(r.recipient.jid), name });
      }
      mentionTarget = JSON.stringify({ mentions });
    }
    const finalCaption = ids.length ? (caption ?? text) : null;
    const finalText = ids.length ? null : text;
    const sendAs: SendAs = input.sendAsDocument ? "document" : (input.sendAs ?? "auto");
    return { status: "ok", jid, name: name ?? jid, type, text: finalText, caption: finalCaption, attachmentIds: ids, attachmentHashes, sendAs, poll: null, target: mentionTarget, quoted };
  }

  private composeStatus(input: PrepareInput): Composed {
    const bad = (error: string): Composed => ({ status: "invalid", error });
    const base = { status: "ok" as const, jid: STATUS_JID, name: "My status", type: "status" as const, sendAs: "auto" as SendAs, poll: null, quoted: null };
    if (input.poll || input.quotedMessageId || input.sendAsDocument || input.action?.kind === "react") return bad("a status can only be text, a photo, a video or a voice note");
    const s = input.status!;
    const only: string[] = [];
    for (const q of s.only ?? []) {
      const r = q.includes("@") ? undefined : this.d.directory.resolve(q);
      const jid = r ? (r.status === "resolved" && !r.recipient.isGroup ? this.d.directory.canonicalJid(r.recipient.jid) : undefined) : q;
      if (!jid || !this.d.directory.isKnown(jid) || jid.endsWith("@g.us")) return bad(`"${q}" does not match exactly one contact`);
      only.push(jid);
    }
    if (input.action?.kind === "unsend") {
      const own = this.d.db
        .prepare("SELECT o.submitted_at, d.target FROM outgoing_messages o JOIN drafts d ON d.id = o.draft_id WHERE o.wa_message_id = ? AND d.recipient_jid = ? AND o.status IN ('SUBMITTED','DELIVERED','READ')")
        .get(input.action.messageId, STATUS_JID) as { submitted_at: number; target: string } | undefined;
      if (!own || Date.now() - own.submitted_at > 24 * 3_600_000) return bad("only a status this agent posted in the last day can be deleted");
      const target: StatusTarget = { revoke: input.action.messageId, only: (JSON.parse(own.target) as StatusTarget).only };
      return { ...base, text: null, caption: null, attachmentIds: [], attachmentHashes: [], target: JSON.stringify(target) };
    }
    const ids = input.attachmentIds ?? [];
    if (ids.length > 1) return bad("only one attachment per status");
    const text = input.text?.trim() || null;
    const caption = input.caption?.trim() || null;
    if ((text?.length ?? 0) > 700 || (caption?.length ?? 0) > 700) return bad("status text can be at most 700 characters");
    if (s.background && !/^#[0-9a-f]{6}$/i.test(s.background)) return bad("background must be a colour like #0b7a57");
    const target: StatusTarget = { only: only.length ? [...new Set(only)] : undefined };
    const attachmentHashes: string[] = [];
    if (ids.length) {
      const m = this.d.media.get(ids[0]!);
      if (!m || m.expiresAt < Date.now()) return bad("attachment not found or expired");
      const picked = deliveryType(m.mime, input.sendAs ?? "auto");
      if (typeof picked !== "string") return bad(picked.error);
      if (picked !== "image" && picked !== "video" && picked !== "voice_note" && picked !== "audio") return bad("a status can only be text, a photo, a video or a voice note");
      target.media = picked === "audio" ? "voice_note" : picked;
      if (target.media === "voice_note" && !this.d.toVoiceNote && m.mime !== "audio/ogg") return bad("voice notes from this format need ffmpeg");
      if (target.media === "voice_note" && (text || caption)) return bad("a voice status cannot carry text");
      attachmentHashes.push(m.sha256);
    } else {
      if (!text) return bad("a status needs text or an attachment");
      target.background = s.background ?? DEFAULT_BACKGROUND;
    }
    if (!(target.only?.length ?? this.d.statusViewers?.().length)) return bad("nobody would see it: there are no saved contacts to show it to");
    return { ...base, text: ids.length ? null : text, caption: ids.length ? (caption ?? text) : null, attachmentIds: ids, attachmentHashes, target: JSON.stringify(target) };
  }

  private statusLines(r: DraftRow): string[] {
    const t = JSON.parse(r.target!) as StatusTarget;
    const viewers = t.only?.length ?? this.d.statusViewers?.().length ?? 0;
    if (t.revoke) return [`Delete status: ${this.describeTarget(STATUS_JID, JSON.stringify({ id: t.revoke }))}`];
    return [`Post to my status, visible to ${viewers} ${viewers === 1 ? "contact" : "contacts"}`, ...(t.media ? (r.caption ? [`Caption: ${r.caption}`] : []) : [`Text: ${r.text}`])];
  }

  prepare(input: PrepareInput, actor: string): PrepareResult {
    const c = this.compose(input);
    if (c.status !== "ok") return c;
    const { jid, name, type, text: finalText, caption: finalCaption, attachmentIds: ids, attachmentHashes, poll, target, quoted } = c;
    const now = Date.now();
    const id = randomUUID();
    const hash = MessagingService.contentHash({
      recipientJid: jid, type, text: finalText, caption: finalCaption, attachmentHashes,
      sendAsDocument: !!input.sendAsDocument, quoted, poll, target,
    });
    this.d.db
      .prepare(
        `INSERT INTO drafts (id, recipient_jid, recipient_name, message_type, text, caption, attachment_ids, attachment_hashes, send_as_document, quoted_message_id, content_hash, send_kind, poll, target, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AWAITING_APPROVAL', ?, ?)`,
      )
      .run(id, jid, name, isSendKind(type) ? "document" : type, finalText, finalCaption, JSON.stringify(ids), JSON.stringify(attachmentHashes), input.sendAsDocument ? 1 : 0, quoted, hash, isSendKind(type) ? type : null, poll, target, now, now + DRAFT_TTL_MS);
    this.d.audit.record(actor, "draft.prepare", id, { recipient: jid, type, attachments: ids.length });
    // Owner opted out of per-message approval: record an approval bound to this exact content right away.
    // Everything else (hash check, single use, kill switch, rate limit, audit) still applies at send time.
    if (!this.d.settings.get("requireApproval")) this.approve(id, "auto-approval (owner disabled per-message approval)");
    return { status: "prepared", draft: this.view(id)! };
  }

  private row(id: string): DraftRow | undefined {
    const r = this.d.db.prepare("SELECT * FROM drafts WHERE id = ?").get(id) as DraftRow | undefined;
    if (r && r.expires_at < Date.now() && (r.status === "AWAITING_APPROVAL" || r.status === "APPROVED" || r.status === "DRAFT")) {
      this.d.db.prepare("UPDATE drafts SET status = 'EXPIRED' WHERE id = ? AND status IN ('DRAFT','AWAITING_APPROVAL','APPROVED')").run(id);
      r.status = "EXPIRED";
    }
    return r;
  }

  view(id: string): DraftView | undefined {
    const r = this.row(id);
    if (!r) return undefined;
    const ids: string[] = JSON.parse(r.attachment_ids);
    const attachments = ids.flatMap((i) => {
      const m = this.d.media.get(i);
      return m ? [{ id: m.id, name: m.originalName, mime: m.mime, size: m.size, sha256: m.sha256 }] : [];
    });
    const isGroup = r.recipient_jid.endsWith("@g.us");
    const poll: PollDef | null = r.poll ? (JSON.parse(r.poll) as PollDef) : null;
    const lines = [
      `To: ${r.recipient_name}${isGroup ? " (group)" : ""} <${r.recipient_jid}>`,
      ...(r.send_kind === "status"
        ? this.statusLines(r)
        : r.send_kind === "reaction"
        ? [`React ${r.text ? r.text : "(remove my reaction)"} to: ${this.describeTarget(r.recipient_jid, r.target)}`]
        : r.send_kind === "unsend"
          ? [`Delete for everyone: ${this.describeTarget(r.recipient_jid, r.target)}`]
          : []),
      ...(r.send_kind === "reaction" || r.send_kind === "unsend" || r.send_kind === "status" ? [] : poll ? [`Poll: ${poll.question}`, ...poll.options.map((o) => `  - ${o}`), poll.multiple ? "People can choose several options" : "People choose one option"] : [r.message_type === "text" ? `Message: ${r.text}` : `Caption: ${r.caption ?? "(none)"}`]),
      ...(!r.send_kind && r.target ? [`Notifies: ${(JSON.parse(r.target) as { mentions: { name: string }[] }).mentions.map((x) => x.name).join(", ")}`] : []),
      ...(r.quoted_message_id ? [`Replying to: ${this.describeQuote(r.quoted_message_id)}`] : []),
      ...attachments.map((a) => `Attachment: ${a.name} (${a.mime}, ${a.size} bytes) sent as ${(r.send_kind ?? r.message_type).replace("_", " ")}`),
      `Status: ${r.status}; expires ${new Date(r.expires_at).toISOString()}`,
    ];
    return {
      draftId: r.id, recipient: { jid: r.recipient_jid, name: r.recipient_name, isGroup }, messageType: r.send_kind ?? r.message_type,
      text: r.text, caption: r.caption, attachments, poll, sendAsDocument: r.send_as_document === 1, status: r.status,
      expiresAt: r.expires_at, preview: lines.join("\n"), approvalUrl: `${this.d.publicBaseUrl}/approve/${r.id}`,
    };
  }

  private describeQuote(q: string): string {
    if (!q.startsWith("{")) return `message ${q}`;
    const m = JSON.parse(q) as { id: string; text?: string };
    return m.text ? `"${m.text.slice(0, 80)}"` : `message ${m.id}`;
  }

  /** What the owner would recognise: the words of the message, from our own record of it. */
  private describeTarget(chatJid: string, target: string | null): string {
    const t = target ? (JSON.parse(target) as { id: string }) : undefined;
    if (!t) return "(unknown message)";
    const sentByUs = this.d.db
      .prepare("SELECT COALESCE(d.text, d.caption, json_extract(d.poll, '$.question')) AS body FROM outgoing_messages o JOIN drafts d ON d.id = o.draft_id WHERE o.wa_message_id = ?")
      .get(t.id) as { body: string | null } | undefined;
    const body = sentByUs?.body ?? this.d.history?.find(chatJid, t.id)?.text;
    return body ? `"${body.slice(0, 80)}"` : `message ${t.id}`;
  }

  listPendingApprovals(): DraftView[] {
    const rows = this.d.db.prepare("SELECT id FROM drafts WHERE status = 'AWAITING_APPROVAL' AND expires_at > ? ORDER BY created_at DESC").all(Date.now()) as { id: string }[];
    return rows.map((r) => this.view(r.id)!);
  }

  /** Owner-only: callers must have authenticated the owner (session + step-up). Never reachable from MCP. */
  approve(draftId: string, actor: string): { ok: true } | { ok: false; reason: string } {
    const r = this.row(draftId);
    if (!r) return { ok: false, reason: "draft not found" };
    if (r.status !== "AWAITING_APPROVAL") return { ok: false, reason: `draft is ${r.status}` };
    const hash = this.hashOf(r);
    if (hash !== r.content_hash) return { ok: false, reason: "draft content integrity check failed" };
    const now = Date.now();
    this.d.db.transaction(() => {
      this.d.db.prepare("INSERT INTO approvals (id, draft_id, content_hash, approved_by, approved_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)").run(randomUUID(), draftId, hash, actor, now, Math.min(now + APPROVAL_TTL_MS, r.expires_at));
      this.d.db.prepare("UPDATE drafts SET status = 'APPROVED' WHERE id = ? AND status = 'AWAITING_APPROVAL'").run(draftId);
    })();
    this.d.audit.record(actor, "draft.approve", draftId);
    return { ok: true };
  }

  reject(draftId: string, actor: string): boolean {
    const ok = this.d.db.prepare("UPDATE drafts SET status = 'REJECTED' WHERE id = ? AND status IN ('AWAITING_APPROVAL','APPROVED')").run(draftId).changes > 0;
    if (ok) this.d.audit.record(actor, "draft.reject", draftId);
    return ok;
  }

  async send(draftId: string, actor: string, idempotencyKey?: string): Promise<SendResult> {
    const db = this.d.db;
    const r0 = this.row(draftId);
    if (!r0) return { status: "FAILED", draftId, error: "draft not found" };
    const approvalUrl = `${this.d.publicBaseUrl}/approve/${draftId}`;

    if (idempotencyKey) {
      const prior = db.prepare("SELECT draft_id FROM idempotency_keys WHERE key = ?").get(idempotencyKey) as { draft_id: string } | undefined;
      if (prior && prior.draft_id !== draftId) return { status: "BLOCKED", draftId, reason: "idempotency key already used for a different draft" };
      if (!prior) db.prepare("INSERT OR IGNORE INTO idempotency_keys (key, draft_id, created_at) VALUES (?, ?, ?)").run(idempotencyKey, draftId, Date.now());
    }

    // Replay / in-flight states never resend.
    const existing = this.outcome(draftId, r0.status);
    if (existing) return existing;

    if (this.d.settings.get("sendingDisabled")) return { status: "BLOCKED", draftId, reason: "sending is disabled by the owner (kill switch)" };
    if (r0.status === "EXPIRED") return { status: "EXPIRED", draftId, reason: "draft expired; prepare a new one" };
    if (r0.status !== "APPROVED") return { status: "NOT_APPROVED", draftId, reason: `draft is ${r0.status}; the owner must approve it first`, approvalUrl };
    const hourAgo = Date.now() - 3_600_000;
    const sent = (db.prepare("SELECT count(*) n FROM outgoing_messages WHERE submitted_at > ?").get(hourAgo) as { n: number }).n;
    if (sent >= this.d.settings.get("maxSendsPerHour")) return { status: "BLOCKED", draftId, reason: "hourly send limit reached" };
    if (this.d.connection.status().state !== "CONNECTED") return { status: "NOT_CONNECTED", draftId, reason: `WhatsApp is ${this.d.connection.status().state}` };

    const status = r0.send_kind === "status" ? (JSON.parse(r0.target!) as StatusTarget) : undefined;
    if (status && !status.revoke) {
      const posted = (db.prepare("SELECT count(*) n FROM outgoing_messages o JOIN drafts d ON d.id = o.draft_id WHERE d.send_kind = 'status' AND o.submitted_at > ? AND json_extract(d.target, '$.revoke') IS NULL").get(Date.now() - 86_400_000) as { n: number }).n;
      if (posted >= MAX_STATUS_PER_DAY) return { status: "BLOCKED", draftId, reason: `at most ${MAX_STATUS_PER_DAY} status posts a day` };
    }

    // Verify attachment integrity before claiming the approval.
    const ids: string[] = JSON.parse(r0.attachment_ids);
    let media: Buffer | undefined;
    let mediaInfo = ids[0] ? this.d.media.get(ids[0]) : undefined;
    if (ids[0]) {
      try {
        media = await this.d.media.read(ids[0]);
      } catch {
        return { status: "FAILED", draftId, error: "attachment unavailable or expired" };
      }
      mediaInfo = this.d.media.get(ids[0]);
      const expected: string[] = JSON.parse(r0.attachment_hashes);
      if (!mediaInfo || sha256Hex(media) !== expected[0]) return { status: "BLOCKED", draftId, reason: "attachment changed since approval" };
    }

    // Convert before claiming the approval, so a failed conversion transmits and consumes nothing.
    const voice = r0.send_kind === "voice_note" || status?.media === "voice_note";
    if (voice && media && !isOpusOgg(media)) {
      try {
        if (!this.d.toVoiceNote) throw new Error("ffmpeg is not installed");
        media = await this.d.toVoiceNote(media);
      } catch (err) {
        return { status: "FAILED", draftId, error: err instanceof Error ? err.message : String(err) };
      }
    }

    // Cosmetic: the bars WhatsApp draws. Never blocks a send.
    const waveform = voice && media ? await this.d.waveform?.(media).catch(() => undefined) : undefined;

    // Cosmetic too: a link preview. Fetched before the claim so a slow page holds nothing up.
    const link = !r0.send_kind && r0.message_type === "text" ? await this.d.preview?.(r0.text!).catch(() => undefined) : undefined;

    // Check group membership before the claim, so a wrong name sends nothing and uses up nothing.
    let body = r0.text;
    let mentionIds: string[] | undefined;
    if (!r0.send_kind && r0.message_type === "text" && r0.target) {
      const { mentions } = JSON.parse(r0.target) as { mentions: { jid: string; name: string }[] };
      let ids: (string | null)[];
      try {
        ids = await this.d.connection.resolveMentions(r0.recipient_jid, mentions.map((x) => ({ jid: x.jid, lid: this.d.directory.lidFor(x.jid) })));
      } catch {
        return { status: "FAILED", draftId, error: "could not check the group's members; nothing was sent" };
      }
      const missing = mentions.filter((_, i) => !ids[i]).map((x) => x.name);
      if (missing.length) return { status: "FAILED", draftId, error: `not in that group: ${missing.join(", ")}. Nothing was sent.` };
      mentionIds = ids as string[];
      // WhatsApp shows the name when the text holds "@<id number>". Longest names first, so one is not cut by another.
      const order = mentions.map((x, i) => ({ name: x.name, id: mentionIds![i]! })).sort((a, b) => b.name.length - a.name.length);
      for (const { name, id } of order) body = body!.replace(new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi"), `@${id.split(/[@:]/)[0]}`);
    }

    // Atomically: consume exactly one valid approval bound to the current content hash, claim the draft.
    const claimed = db.transaction((): boolean => {
      const r = db.prepare("SELECT * FROM drafts WHERE id = ?").get(draftId) as DraftRow;
      if (r.status !== "APPROVED" || r.expires_at < Date.now()) return false;
      const hash = this.hashOf(r);
      if (hash !== r.content_hash) return false;
      const ap = db.prepare("SELECT id FROM approvals WHERE draft_id = ? AND content_hash = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY approved_at DESC LIMIT 1").get(draftId, hash, Date.now()) as { id: string } | undefined;
      if (!ap) return false;
      if (db.prepare("UPDATE approvals SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL").run(Date.now(), ap.id).changes !== 1) return false;
      db.prepare("UPDATE drafts SET status = 'SUBMITTING' WHERE id = ?").run(draftId);
      db.prepare("INSERT INTO outgoing_messages (id, draft_id, status, updated_at) VALUES (?, ?, 'SUBMITTING', ?)").run(randomUUID(), draftId, Date.now());
      return true;
    }).immediate();
    if (!claimed) {
      const again = this.outcome(draftId, this.row(draftId)?.status ?? "FAILED");
      return again ?? { status: "NOT_APPROVED", draftId, reason: "no valid approval for the current draft content", approvalUrl };
    }
    this.d.audit.record(actor, "message.send.begin", draftId, { recipient: r0.recipient_jid, type: r0.send_kind ?? r0.message_type });

    try {
      const q = r0.quoted_message_id;
      const opts = q ? (q.startsWith("{") ? { quoted: JSON.parse(q) as NonNullable<SendOptions["quoted"]> } : { quotedMessageId: q }) : undefined;
      const call = status
        ? this.d.connection.sendStatus(
            status.revoke
              ? { revoke: status.revoke }
              : status.media
                ? { media: { kind: status.media, data: media!, mime: mediaInfo!.mime, fileName: mediaInfo!.originalName, caption: r0.caption ?? undefined, waveform } }
                : { text: r0.text!, background: status.background },
            status.only ?? this.d.statusViewers?.() ?? [],
          )
        : r0.send_kind === "reaction"
          ? this.d.connection.react(r0.recipient_jid, JSON.parse(r0.target!) as MessageKey, r0.text ?? "")
          : r0.send_kind === "unsend"
          ? this.d.connection.revoke(r0.recipient_jid, JSON.parse(r0.target!) as MessageKey)
          : r0.send_kind === "poll"
          ? this.d.connection.sendPoll(r0.recipient_jid, JSON.parse(r0.poll!) as PollDef, opts)
          : r0.message_type === "text"
          ? this.d.connection.sendText(r0.recipient_jid, body!, link || mentionIds ? { ...opts, ...(link ? { linkPreview: link } : {}), ...(mentionIds ? { mentions: mentionIds } : {}) } : opts)
          : this.d.connection.sendMedia(r0.recipient_jid, { kind: (r0.send_kind as MediaKind | null) ?? (r0.message_type as "image" | "document"), data: media!, mime: mediaInfo!.mime, fileName: mediaInfo!.originalName, caption: r0.caption ?? undefined, waveform }, opts);
      const res = await this.withTimeout(call, status ? STATUS_TIMEOUT_MS : undefined);
      const now = Date.now();
      db.transaction(() => {
        db.prepare("UPDATE outgoing_messages SET status = 'SUBMITTED', wa_message_id = ?, submitted_at = ?, updated_at = ? WHERE draft_id = ? AND status = 'SUBMITTING'").run(res.waMessageId, res.timestamp || now, now, draftId);
        db.prepare("UPDATE drafts SET status = 'SUBMITTED' WHERE id = ? AND status = 'SUBMITTING'").run(draftId);
      })();
      this.d.audit.record(actor, "message.send.submitted", draftId, { waMessageId: res.waMessageId });
      // Bookkeeping must never turn a delivered message into an "unknown" one.
      try {
        if (res.raw) this.d.sent?.save(res.waMessageId, r0.recipient_jid, res.raw);
        if (r0.send_kind === "poll") this.d.polls?.register({ id: res.waMessageId, chatJid: r0.recipient_jid, draftId, poll: JSON.parse(r0.poll!) as PollDef });
      } catch (e) {
        this.d.audit.record("system", "message.sent_copy_failed", draftId, { error: e instanceof Error ? e.message.slice(0, 100) : "error" });
      }
      return { status: "SUBMITTED", draftId, waMessageId: res.waMessageId, submittedAt: res.timestamp || now, replay: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const now = Date.now();
      if (err instanceof NotConnectedError) {
        // Nothing was transmitted: release the claim so the owner can re-approve.
        db.transaction(() => {
          db.prepare("DELETE FROM outgoing_messages WHERE draft_id = ? AND status = 'SUBMITTING'").run(draftId);
          db.prepare("UPDATE drafts SET status = 'AWAITING_APPROVAL' WHERE id = ?").run(draftId);
        })();
        this.d.audit.record(actor, "message.send.not_connected", draftId);
        return { status: "NOT_CONNECTED", draftId, reason: msg };
      }
      // Outcome indeterminate (timeout / transport error mid-send): never auto-resend.
      db.transaction(() => {
        db.prepare("UPDATE outgoing_messages SET status = 'UNKNOWN', error = ?, submitted_at = ?, updated_at = ? WHERE draft_id = ? AND status = 'SUBMITTING'").run(msg.slice(0, 300), now, now, draftId);
        db.prepare("UPDATE drafts SET status = 'UNKNOWN' WHERE id = ? AND status = 'SUBMITTING'").run(draftId);
      })();
      this.d.audit.record(actor, "message.send.unknown", draftId, { error: msg.slice(0, 200) });
      return { status: "UNKNOWN", draftId, note: "The send outcome could not be confirmed. It was NOT retried. Check the chat in WhatsApp before preparing a new message." };
    }
  }

  private withTimeout<T>(p: Promise<T>, atLeast = 0): Promise<T> {
    const ms = Math.max(this.d.sendTimeoutMs ?? SEND_TIMEOUT_MS, atLeast);
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`send timed out after ${ms}ms`)), ms);
      p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
  }

  private outcome(draftId: string, status: DraftStatus): SendResult | null {
    if (status === "SUBMITTING") return { status: "SENDING", draftId, reason: "a send for this draft is already in progress" };
    if (status === "UNKNOWN") return { status: "UNKNOWN", draftId, note: "Earlier send outcome is unknown; it was not retried." };
    if (status === "SUBMITTED" || status === "DELIVERED" || status === "READ") {
      const o = this.d.db.prepare("SELECT wa_message_id, submitted_at FROM outgoing_messages WHERE draft_id = ?").get(draftId) as { wa_message_id: string; submitted_at: number };
      return { status, draftId, waMessageId: o.wa_message_id, submittedAt: o.submitted_at, replay: true };
    }
    if (status === "REJECTED") return { status: "BLOCKED", draftId, reason: "draft was rejected by the owner" };
    return null;
  }

  /** Honest status: only reports DELIVERED/READ when an acknowledgement was actually received. */
  getStatus(draftId: string) {
    const r = this.row(draftId);
    if (!r) return undefined;
    const o = this.d.db.prepare("SELECT wa_message_id, status, error, submitted_at, delivered_at, read_at FROM outgoing_messages WHERE draft_id = ?").get(draftId) as
      | { wa_message_id: string | null; status: string; error: string | null; submitted_at: number | null; delivered_at: number | null; read_at: number | null }
      | undefined;
    return { draftId, status: o?.status ?? r.status, waMessageId: o?.wa_message_id ?? null, submittedAt: o?.submitted_at ?? null, deliveredAt: o?.delivered_at ?? null, readAt: o?.read_at ?? null, error: o?.error ?? null };
  }

  history(limit = 20, offset = 0) {
    const rows = this.d.db.prepare(
      `SELECT d.id draft_id, d.recipient_name, d.recipient_jid, d.message_type, substr(COALESCE(d.text, d.caption, json_extract(d.poll, '$.question'), ''), 1, 200) preview, o.status, o.wa_message_id, o.submitted_at, d.created_at
       FROM drafts d LEFT JOIN outgoing_messages o ON o.draft_id = d.id ORDER BY d.created_at DESC LIMIT ? OFFSET ?`,
    ).all(Math.min(limit, 100), offset) as Record<string, unknown>[];
    return rows.map((r) => ({
      draftId: r.draft_id, recipientName: r.recipient_name, recipientJid: r.recipient_jid, type: r.message_type, preview: r.preview,
      status: r.status ?? (this.row(r.draft_id as string)?.status ?? "UNKNOWN"), waMessageId: r.wa_message_id ?? null, submittedAt: r.submitted_at ?? null, createdAt: r.created_at,
    }));
  }

  /** Applies delivery/read acknowledgements. Status only moves forward. */
  handleAck(e: Extract<TransportEvent, { type: "ack" }>): void {
    const db = this.d.db;
    const o = db.prepare("SELECT draft_id, status FROM outgoing_messages WHERE wa_message_id = ?").get(e.waMessageId) as { draft_id: string; status: string } | undefined;
    if (!o) return;
    const now = Date.now();
    if (e.status === "failed" && o.status === "SUBMITTED") {
      db.prepare("UPDATE outgoing_messages SET status='FAILED', error='WhatsApp reported a failure', updated_at=? WHERE draft_id=?").run(now, o.draft_id);
      db.prepare("UPDATE drafts SET status='FAILED' WHERE id=?").run(o.draft_id);
      return;
    }
    const next = e.status === "delivered" ? "DELIVERED" : e.status === "read" ? "READ" : null;
    if (!next || (RANK[next] ?? 0) <= (RANK[o.status] ?? 0)) return;
    db.prepare(`UPDATE outgoing_messages SET status=?, ${next === "DELIVERED" ? "delivered_at" : "read_at"}=?, updated_at=? WHERE draft_id=?`).run(next, now, now, o.draft_id);
    db.prepare("UPDATE drafts SET status=? WHERE id=?").run(next, o.draft_id);
  }

  /** If a send's outcome was UNKNOWN, an own-message echo from WhatsApp that matches it resolves it. */
  reconcile(messages: IncomingMessage[]): void {
    const db = this.d.db;
    const unknown = db.prepare(
      `SELECT o.draft_id, o.submitted_at, d.recipient_jid, d.text, d.caption FROM outgoing_messages o JOIN drafts d ON d.id = o.draft_id WHERE o.status = 'UNKNOWN'`,
    ).all() as { draft_id: string; submitted_at: number | null; recipient_jid: string; text: string | null; caption: string | null }[];
    for (const u of unknown) {
      const m = messages.find((x) => x.fromMe && x.chatJid === u.recipient_jid && (x.text ?? null) === (u.text ?? u.caption) && x.ts >= (u.submitted_at ?? 0) - 10_000);
      if (!m) continue;
      const now = Date.now();
      db.prepare("UPDATE outgoing_messages SET status='SUBMITTED', wa_message_id=?, error=NULL, updated_at=? WHERE draft_id=? AND status='UNKNOWN'").run(m.id, now, u.draft_id);
      db.prepare("UPDATE drafts SET status='SUBMITTED' WHERE id=? AND status='UNKNOWN'").run(u.draft_id);
      this.d.audit.record("system", "message.reconciled", u.draft_id, { waMessageId: m.id });
    }
  }
}
