import { randomBytes } from "node:crypto";
import { pino } from "pino";
import { openDb } from "../src/database/db.js";
import { migrate } from "../src/database/migrate.js";
import { Cipher } from "../src/security/crypto.js";
import type {
  MediaPayload,
  MessageKey,
  PollPayload,
  SendOptions,
  SendResult,
  StatusPost,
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
  sent: { jid: string; text?: string; media?: MediaPayload; poll?: PollPayload; reaction?: { key: MessageKey; emoji: string }; revoke?: MessageKey; opts?: SendOptions; status?: StatusPost; viewers?: string[] }[] = [];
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
  /** Ids of people who are "in" every group, for mention tests. */
  groupMembers: string[] = [];
  downloadFile?: (chatJid: string, messageId: string, raw: Uint8Array) => Promise<Buffer>;
  async resolveMentions(_g: string, people: { jid: string }[]): Promise<(string | null)[]> {
    return people.map((p) => (this.groupMembers.includes(p.jid) ? p.jid : null));
  }
  async sendStatus(status: StatusPost, viewers: string[]): Promise<SendResult> {
    if (this.failSend) throw this.failSend;
    this.sent.push({ jid: "status@broadcast", status, viewers });
    return { waMessageId: `wa${this.sent.length}`, timestamp: Date.now() };
  }
  async react(jid: string, key: MessageKey, emoji: string): Promise<SendResult> {
    if (this.failSend) throw this.failSend;
    this.sent.push({ jid, reaction: { key, emoji } });
    return { waMessageId: `wa${this.sent.length}`, timestamp: Date.now() };
  }
  async revoke(jid: string, key: MessageKey): Promise<SendResult> {
    if (this.failSend) throw this.failSend;
    this.sent.push({ jid, revoke: key });
    return { waMessageId: `wa${this.sent.length}`, timestamp: Date.now() };
  }
  async sendText(jid: string, text: string, o?: SendOptions): Promise<SendResult> {
    if (this.failSend) throw this.failSend;
    this.sent.push({ jid, text, opts: o });
    return { waMessageId: `wa${this.sent.length}`, timestamp: Date.now() };
  }
  async sendPoll(jid: string, poll: PollPayload): Promise<SendResult> {
    if (this.failSend) throw this.failSend;
    this.sent.push({ jid, poll });
    return { waMessageId: `wa${this.sent.length}`, timestamp: Date.now(), raw: new TextEncoder().encode(JSON.stringify(poll)) };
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

import { randomBytes as rb } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { createServices } from "../src/services.js";
import type { MediaResolver } from "../src/media/types.js";

export const SETUP_TOKEN = "setup-token-for-tests-0123456789";

export function makeTestApp(opts: { media?: MediaResolver } = {}) {
  const env = loadEnv({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://localhost:3000",
    DATA_DIR: mkdtempSync(join(tmpdir(), "wa-test-")),
    DATA_ENCRYPTION_KEY: rb(32).toString("base64"),
    OWNER_SETUP_TOKEN: SETUP_TOKEN,
    LOG_LEVEL: "silent",
  });
  const transport = new MockTransport();
  const services = createServices(env, silent, { db: newDb(), transport, media: opts.media });
  const app = createApp({ logger: silent, services });
  return { app, services, transport, env };
}
