import { randomBytes } from "node:crypto";
import { pino } from "pino";
import { openDb } from "../src/database/db.js";
import { migrate } from "../src/database/migrate.js";
import { Cipher } from "../src/security/crypto.js";
import type {
  MediaPayload,
  SendOptions,
  SendResult,
  TransportEvent,
  TransportListener,
  WaTransport,
} from "../src/whatsapp/transport.js";

export const silent = pino({ level: "silent" });
export const newCipher = () => new Cipher(randomBytes(32).toString("base64"));
export function newDb() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

export class MockTransport implements WaTransport {
  listener?: TransportListener;
  starts = 0;
  stops = 0;
  cleared = 0;
  sent: { jid: string; text?: string; media?: MediaPayload }[] = [];
  session = true;
  failSend?: Error;
  startError?: Error;

  async start(l: TransportListener) {
    if (this.startError) throw this.startError;
    this.starts++;
    this.listener = l;
  }
  async stop() {
    this.stops++;
    this.listener = undefined;
  }
  async requestPairingCode() {
    return "ABCD-1234";
  }
  async sendText(jid: string, text: string, _o?: SendOptions): Promise<SendResult> {
    if (this.failSend) throw this.failSend;
    this.sent.push({ jid, text });
    return { waMessageId: `wa${this.sent.length}`, timestamp: Date.now() };
  }
  async sendMedia(jid: string, media: MediaPayload): Promise<SendResult> {
    if (this.failSend) throw this.failSend;
    this.sent.push({ jid, media });
    return { waMessageId: `wa${this.sent.length}`, timestamp: Date.now() };
  }
  async clearSession() {
    this.cleared++;
    this.session = false;
  }
  hasSession() {
    return this.session;
  }
  emit(e: TransportEvent) {
    this.listener?.(e);
  }
}
