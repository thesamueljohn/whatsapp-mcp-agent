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
}

export interface MediaPayload {
  kind: "image" | "document" | "audio" | "video" | "voice_note";
  data: Buffer;
  mime: string;
  fileName: string;
  caption?: string;
}

export interface SendOptions {
  quotedMessageId?: string;
}

export interface WaTransport {
  /** Opens one socket. Must not be called again until `stop` resolves. Events flow to `listener`. */
  start(listener: TransportListener): Promise<void>;
  stop(): Promise<void>;
  requestPairingCode(phoneE164Digits: string): Promise<string>;
  sendText(jid: string, text: string, opts?: SendOptions): Promise<SendResult>;
  sendMedia(jid: string, media: MediaPayload, opts?: SendOptions): Promise<SendResult>;
  setTyping?(jid: string, on: boolean): Promise<void>;
  /** Deletes all stored credentials/keys. Only valid while stopped. */
  clearSession(): Promise<void>;
  hasSession(): boolean;
}
