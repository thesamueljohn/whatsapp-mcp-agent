/** Boundary between business logic and the WhatsApp library. Baileys implements it; tests use a mock. */

export interface ContactRecord {
  jid: string; // preferred id (PN jid if known, else LID jid)
  lid?: string;
  phoneJid?: string;
  name?: string;
  pushName?: string;
}

export interface ChatRecord {
  jid: string;
  name?: string;
  lastMessageAt?: number; // ms epoch
  unreadCount?: number;
}

export interface IncomingMessage {
  id: string;
  chatJid: string;
  fromMe: boolean;
  senderJid?: string;
  ts: number; // ms epoch
  type: string;
  text?: string;
  /** A vote on one of our polls, still encrypted. Only live messages carry it. */
  pollVote?: { pollId: string; enc: { encPayload: Uint8Array; encIv: Uint8Array }; creatorJids: string[]; voterJids: string[] };
  /** Present on live documents, photos, videos and audio: what is needed to fetch the file later. */
  file?: { kind: "document" | "image" | "video" | "audio"; name: string; mime: string; size: number; raw: Uint8Array };
  /** Present on live voice notes/audio and images. Nothing is downloaded unless `load` is called. */
  media?: { kind: "audio" | "image"; size: number; load: () => Promise<Buffer> };
}

export type CloseReason = "logged_out" | "restart_required" | "replaced" | "connection_lost" | "other";

export type TransportEvent =
  | { type: "qr"; qr: string }
  | { type: "open"; selfJid?: string }
  | { type: "close"; reason: CloseReason; code?: number }
  | { type: "contacts"; contacts: ContactRecord[] }
  | { type: "lid-mapping"; lid: string; pn: string }
  | { type: "chats"; chats: ChatRecord[] }
  | { type: "messages"; messages: IncomingMessage[]; history: boolean }
  | { type: "ack"; waMessageId: string; status: "server" | "delivered" | "read" | "failed" };

export type TransportListener = (event: TransportEvent) => void;

export interface SendResult {
  waMessageId: string;
  timestamp: number; // ms epoch
  /** The message as sent (encoded), kept so it can be re-sent on request and poll votes can be read. */
  raw?: Uint8Array;
}

export interface PollPayload { question: string; options: string[]; multiple: boolean }

export interface MediaPayload {
  kind: "image" | "document" | "audio" | "video" | "voice_note";
  data: Buffer;
  mime: string;
  fileName: string;
  caption?: string;
  /** Voice notes only: the loudness bars WhatsApp draws. */
  waveform?: Uint8Array;
}

/** A message in a chat, as WhatsApp identifies it. In groups, `participant` is the sender. */
export interface MessageKey { id: string; fromMe: boolean; participant?: string }

/** A status (story) post, or with `revoke` the removal of one. */
export interface StatusPost { text?: string; background?: string; media?: MediaPayload; revoke?: string }

export interface Mentionable { jid: string; lid?: string }

export interface SendOptions {
  /** Ids to notify, in the form returned by resolveMentions. The text carries the matching "@..." tags. */
  mentions?: string[];
  quotedMessageId?: string;
  /** A message to quote, with its text so the quote shows what is being answered. */
  quoted?: MessageKey & { text?: string };
  /** Preview card for a link in a text message. */
  linkPreview?: { url: string; title: string; description?: string; thumbnail?: Uint8Array };
}

export interface WaTransport {
  /** Opens one socket. Must not be called again until `stop` resolves. Events flow to `listener`. */
  start(listener: TransportListener): Promise<void>;
  stop(): Promise<void>;
  requestPairingCode(phoneE164Digits: string): Promise<string>;
  sendText(jid: string, text: string, opts?: SendOptions): Promise<SendResult>;
  sendMedia(jid: string, media: MediaPayload, opts?: SendOptions): Promise<SendResult>;
  sendPoll(jid: string, poll: PollPayload, opts?: SendOptions): Promise<SendResult>;
  /** An empty emoji removes the reaction. */
  react(jid: string, key: MessageKey, emoji: string): Promise<SendResult>;
  sendStatus(post: StatusPost, viewers: string[]): Promise<SendResult>;
  /** Downloads a file that was recorded earlier. */
  downloadFile?(chatJid: string, messageId: string, raw: Uint8Array): Promise<Buffer>;
  /** For each person, the id to mention them by in this group, or null if they are not in it. Members are not kept. */
  resolveMentions(groupJid: string, people: Mentionable[]): Promise<(string | null)[]>;
  /** Deletes one of our own messages for everyone. */
  revoke(jid: string, key: MessageKey): Promise<SendResult>;
  setTyping?(jid: string, on: boolean, mode?: "composing" | "recording"): Promise<void>;
  /** Reads a vote on a poll we sent. Returns the voter and the chosen options (hex SHA-256 of each option text). */
  decryptPollVote?(a: { creation: Uint8Array; pollId: string; creatorJids: string[]; voterJids: string[]; enc: { encPayload: Uint8Array; encIv: Uint8Array } }): { voter: string; selected: string[] } | undefined;
  /** Deletes all stored credentials/keys. Only valid while stopped. */
  clearSession(): Promise<void>;
  hasSession(): boolean;
}
