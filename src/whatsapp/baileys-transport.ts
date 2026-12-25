import makeWASocket, {
  ALL_WA_PATCH_NAMES,
  Browsers,
  DisconnectReason,
  decryptPollVote,
  downloadMediaMessage,
  jidNormalizedUser,
  getContentType,
  normalizeMessageContent,
  makeCacheableSignalKeyStore,
  proto,
  type WAMessage,
  type WASocket,
} from "baileys";
import type { Logger } from "pino";
import type { SqliteAuthState } from "./auth-store.js";
import type {
  CloseReason,
  IncomingMessage,
  Mentionable,
  MediaPayload,
  MessageKey,
  PollPayload,
  SendOptions,
  SendResult,
  StatusPost,
  TransportListener,
  WaTransport,
} from "./transport.js";

const STATUS = proto.WebMessageInfo.Status;

function toIncoming(m: WAMessage): IncomingMessage | null {
  const id = m.key.id;
  const chatJid = m.key.remoteJid;
  if (!id || !chatJid || chatJid === "status@broadcast") return null;
  // Unwraps disappearing-message and similar envelopes.
  const msg = normalizeMessageContent(m.message);
  const text = msg?.conversation ?? msg?.extendedTextMessage?.text ?? msg?.imageMessage?.caption ?? msg?.documentMessage?.caption ?? undefined;
  const type = (msg && getContentType(msg)) ?? "unknown";
  const ts = Number(m.messageTimestamp ?? 0) * 1000;
  return { id, chatJid, fromMe: !!m.key.fromMe, senderJid: m.key.participant ?? undefined, ts, type, text: text ?? undefined };
}

/** View-once media is deliberately left alone: the sender meant it to be seen only on the phone. */
function incomingMedia(m: WAMessage, download: () => Promise<Buffer>): IncomingMessage["media"] {
  const msg = normalizeMessageContent(m.message);
  const kind = msg?.audioMessage ? ("audio" as const) : msg?.imageMessage ? ("image" as const) : undefined;
  const part = msg?.audioMessage ?? msg?.imageMessage;
  if (!kind || !part || part.viewOnce || m.message?.viewOnceMessage || m.message?.viewOnceMessageV2 || m.message?.viewOnceMessageV2Extension) return undefined;
  return { kind, size: Number(part.fileLength ?? 0), load: download };
}

function fileOf(m: WAMessage): IncomingMessage["file"] {
  const msg = normalizeMessageContent(m.message);
  if (!msg || m.message?.viewOnceMessage || m.message?.viewOnceMessageV2 || m.message?.viewOnceMessageV2Extension) return undefined;
  const found = (
    [
      ["document", msg.documentMessage],
      ["image", msg.imageMessage],
      ["video", msg.videoMessage],
      ["audio", msg.audioMessage],
    ] as const
  ).find(([, part]) => part);
  if (!found) return undefined;
  const [kind, part] = found;
  if (!part || (part as { viewOnce?: boolean | null }).viewOnce) return undefined;
  const mime = part.mimetype ?? "application/octet-stream";
  const ext = mime.split(";")[0]!.split("/")[1] ?? "bin";
  const name = (kind === "document" ? msg.documentMessage?.fileName : undefined) ?? `${kind}.${ext === "jpeg" ? "jpg" : ext}`;
  return { kind, name, mime, size: Number(part.fileLength ?? 0), raw: proto.Message.encode(msg).finish() };
}

/** The pieces needed to read a vote. WhatsApp may name people by phone number or by LID, so every form is offered. */
function pollVoteOf(m: WAMessage, me: { id?: string; lid?: string } | undefined): IncomingMessage["pollVote"] {
  const update = normalizeMessageContent(m.message)?.pollUpdateMessage;
  const vote = update?.vote;
  const pollId = update?.pollCreationMessageKey?.id;
  if (!vote?.encPayload || !vote.encIv || !pollId) return undefined;
  const forms = (...ids: (string | null | undefined)[]) => [...new Set(ids.filter((x): x is string => !!x).map((x) => jidNormalizedUser(x)))];
  const mine = forms(me?.id, me?.lid);
  const voterJids = m.key.fromMe ? mine : forms(m.key.participant, m.key.participantAlt, m.key.remoteJid, m.key.remoteJidAlt);
  return { pollId, enc: { encPayload: vote.encPayload, encIv: vote.encIv }, creatorJids: mine, voterJids };
}

function mapClose(code: number | undefined): CloseReason {
  switch (code) {
    case DisconnectReason.loggedOut:
      return "logged_out";
    case DisconnectReason.restartRequired:
      return "restart_required";
    case DisconnectReason.connectionReplaced:
      return "replaced";
    case DisconnectReason.connectionClosed:
    case DisconnectReason.connectionLost:
    case DisconnectReason.unavailableService:
      return "connection_lost";
    default:
      return "other";
  }
}

export interface BaileysTransportOptions {
  /** Called to (re)load the auth state, so each socket starts from persisted credentials. */
  loadAuth: () => SqliteAuthState;
  logger: Logger;
  syncHistory: () => boolean;
  /** True while no address-book (saved) contact names are known yet; triggers a one-off app-state resync. */
  needsContactNames?: () => boolean;
  /** Returns a message we sent earlier (encoded), when WhatsApp asks for it again. */
  getSent?: (waMessageId: string) => Uint8Array | undefined;
}

export class BaileysTransport implements WaTransport {
  private sock?: WASocket;
  private auth?: SqliteAuthState;

  constructor(private readonly opts: BaileysTransportOptions) {}

  hasSession(): boolean {
    return (this.auth ?? this.opts.loadAuth()).hasCreds();
  }

  async start(listener: TransportListener): Promise<void> {
    const auth = (this.auth = this.opts.loadAuth());
    const log = this.opts.logger.child({ component: "baileys" });
    const sock = makeWASocket({
      auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, log) },
      logger: log,
      browser: Browsers.appropriate("WhatsApp Agent"),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async (key) => {
        const raw = key.id ? this.opts.getSent?.(key.id) : undefined;
        return raw ? proto.Message.decode(raw) : undefined;
      },
      // History sync is what delivers LID mappings and the address-book app state (saved contact names).
      // Message bodies from it are still discarded unless the owner enabled history storage (see events.ts).
      shouldSyncHistoryMessage: ({ syncType }) => syncType !== proto.HistorySync.HistorySyncType.FULL || this.opts.syncHistory(),
    });
    this.sock = sock;

    sock.ev.on("creds.update", () => void auth.saveCreds());
    sock.ev.on("connection.update", (u) => {
      if (u.qr) listener({ type: "qr", qr: u.qr });
      if (u.connection === "open") {
        listener({ type: "open", selfJid: sock.user?.id });
        // Fetch every group's subject (names/search/send-by-name depend on it). Participant lists are not stored.
        setTimeout(() => {
          sock.groupFetchAllParticipating().then((all) => { const list = Object.values(all); log.info({ groups: list.length, named: list.filter((g) => g.subject).length }, "group names fetched"); groups(list); }, (err: unknown) => log.warn({ err }, "group name fetch failed"));
        }, 5_000).unref();
        if (this.opts.needsContactNames?.()) {
          // Sessions paired without app-state sync never received saved contact names; fetch them once.
          setTimeout(() => {
            sock.resyncAppState(ALL_WA_PATCH_NAMES, true).catch((err: unknown) => log.warn({ err }, "contact name resync failed"));
          }, 10_000).unref();
        }
      }
      if (u.connection === "close") {
        const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        listener({ type: "close", reason: mapClose(code), code });
      }
    });
    const contacts = (list: { id: string; lid?: string; phoneNumber?: string; name?: string; notify?: string }[]) =>
      listener({
        type: "contacts",
        contacts: list.map((c) => ({
          jid: c.phoneNumber ?? c.id,
          lid: c.lid ?? (c.id.endsWith("@lid") ? c.id : undefined),
          phoneJid: c.phoneNumber ?? (c.id.endsWith("@s.whatsapp.net") ? c.id : undefined),
          name: c.name,
          pushName: c.notify,
        })),
      });
    sock.ev.on("contacts.upsert", contacts);
    sock.ev.on("contacts.update", (u) => contacts(u.filter((c): c is typeof c & { id: string } => !!c.id)));
    sock.ev.on("lid-mapping.update", (m) => listener({ type: "lid-mapping", lid: m.lid, pn: m.pn }));
    const chats = (list: { id?: string | null; name?: string | null; conversationTimestamp?: unknown; unreadCount?: number | null }[]) =>
      listener({
        type: "chats",
        chats: list.flatMap((c) =>
          c.id
            ? [{ jid: c.id, name: c.name ?? undefined, lastMessageAt: c.conversationTimestamp ? Number(c.conversationTimestamp) * 1000 : undefined, unreadCount: c.unreadCount ?? undefined }]
            : [],
        ),
      });
    // Group names are not part of chat sync; they come from group metadata. Map subjects onto chat names.
    const groups = (list: { id?: string | null; subject?: string | null }[]) =>
      chats(list.filter((g) => g.id && g.subject).map((g) => ({ id: g.id, name: g.subject })));
    sock.ev.on("groups.upsert", groups);
    sock.ev.on("groups.update", groups);
    sock.ev.on("chats.upsert", chats);
    sock.ev.on("chats.update", chats);
    sock.ev.on("messaging-history.set", (h) => {
      for (const m of h.lidPnMappings ?? []) listener({ type: "lid-mapping", lid: m.lid, pn: m.pn });
      contacts(h.contacts);
      chats(h.chats);
      const msgs = h.messages.map(toIncoming).filter((m): m is IncomingMessage => m !== null);
      if (msgs.length) listener({ type: "messages", messages: msgs, history: true });
    });
    sock.ev.on("messages.upsert", ({ messages }) => {
      const msgs = messages.flatMap((raw) => {
        const m = toIncoming(raw);
        if (!m) return [];
        const media = incomingMedia(raw, () => downloadMediaMessage(raw, "buffer", {}, { logger: log, reuploadRequest: sock.updateMediaMessage }));
        return [{ ...m, media, file: fileOf(raw), pollVote: pollVoteOf(raw, sock.user) }];
      });
      if (msgs.length) listener({ type: "messages", messages: msgs, history: false });
    });
    sock.ev.on("messages.update", (updates) => {
      for (const u of updates) {
        const id = u.key.id;
        const status = u.update.status;
        if (!id || !u.key.fromMe || status === undefined || status === null) continue;
        if (status === STATUS.ERROR) listener({ type: "ack", waMessageId: id, status: "failed" });
        else if (status === STATUS.SERVER_ACK) listener({ type: "ack", waMessageId: id, status: "server" });
        else if (status === STATUS.DELIVERY_ACK) listener({ type: "ack", waMessageId: id, status: "delivered" });
        else if (status === STATUS.READ || status === STATUS.PLAYED) listener({ type: "ack", waMessageId: id, status: "read" });
      }
    });
  }

  async stop(): Promise<void> {
    const sock = this.sock;
    this.sock = undefined;
    if (!sock) return;
    sock.ev.removeAllListeners("connection.update");
    try {
      sock.end(undefined);
    } catch {
      /* already closed */
    }
  }

  async requestPairingCode(phoneDigits: string): Promise<string> {
    if (!this.sock) throw new Error("Socket not started");
    return this.sock.requestPairingCode(phoneDigits);
  }

  private async send(jid: string, content: Parameters<WASocket["sendMessage"]>[1], opts?: SendOptions, extra?: Parameters<WASocket["sendMessage"]>[2]): Promise<SendResult> {
    if (!this.sock) throw new Error("Socket not started");
    const q = opts?.quoted;
    const quoted = q
      ? { quoted: { key: { remoteJid: jid, id: q.id, fromMe: q.fromMe, participant: q.participant }, message: q.text ? { conversation: q.text } : {} } as WAMessage }
      : opts?.quotedMessageId
        ? { quoted: { key: { remoteJid: jid, id: opts.quotedMessageId }, message: {} } as WAMessage }
        : undefined;
    const res = await this.sock.sendMessage(jid, content, extra ?? quoted);
    if (!res?.key.id) throw new Error("WhatsApp returned no message id");
    return {
      waMessageId: res.key.id,
      timestamp: Number(res.messageTimestamp ?? Date.now() / 1000) * 1000,
      raw: res.message ? proto.Message.encode(res.message).finish() : undefined,
    };
  }

  async setTyping(jid: string, on: boolean, mode: "composing" | "recording" = "composing"): Promise<void> {
    await this.sock?.sendPresenceUpdate(on ? mode : "paused", jid);
  }

  sendText(jid: string, text: string, opts?: SendOptions): Promise<SendResult> {
    const p = opts?.linkPreview;
    // null (not undefined) stops the library from fetching the link itself.
    const linkPreview = p
      ? { "canonical-url": p.url, "matched-text": p.url, title: p.title, description: p.description, jpegThumbnail: p.thumbnail ? Buffer.from(p.thumbnail) : undefined }
      : null;
    return this.send(jid, { text, linkPreview, ...(opts?.mentions ? { mentions: opts.mentions } : {}) }, opts);
  }

  sendPoll(jid: string, p: PollPayload, opts?: SendOptions): Promise<SendResult> {
    return this.send(jid, { poll: { name: p.question, values: p.options, selectableCount: p.multiple ? p.options.length : 1 } }, opts);
  }

  react(jid: string, k: MessageKey, emoji: string): Promise<SendResult> {
    return this.send(jid, { react: { text: emoji, key: { remoteJid: jid, id: k.id, fromMe: k.fromMe, participant: k.participant } } });
  }

  revoke(jid: string, k: MessageKey): Promise<SendResult> {
    return this.send(jid, { delete: { remoteJid: jid, id: k.id, fromMe: k.fromMe, participant: k.participant } });
  }

  decryptPollVote(a: { creation: Uint8Array; pollId: string; creatorJids: string[]; voterJids: string[]; enc: { encPayload: Uint8Array; encIv: Uint8Array } }) {
    const secret = proto.Message.decode(a.creation).messageContextInfo?.messageSecret;
    if (!secret) return undefined;
    for (const creator of a.creatorJids) {
      for (const voter of a.voterJids) {
        try {
          const v = decryptPollVote(a.enc, { pollCreatorJid: creator, pollMsgId: a.pollId, pollEncKey: secret, voterJid: voter });
          return { voter, selected: (v.selectedOptions ?? []).map((o) => Buffer.from(o).toString("hex")) };
        } catch {
          /* wrong combination of ids; try the next */
        }
      }
    }
    return undefined;
  }

  async downloadFile(chatJid: string, messageId: string, raw: Uint8Array): Promise<Buffer> {
    const sock = this.sock;
    if (!sock) throw new Error("WhatsApp is not connected");
    const message = { key: { remoteJid: chatJid, id: messageId, fromMe: false }, message: proto.Message.decode(raw) } as WAMessage;
    return downloadMediaMessage(message, "buffer", {}, { logger: this.opts.logger, reuploadRequest: sock.updateMediaMessage });
  }

  async resolveMentions(groupJid: string, people: Mentionable[]): Promise<(string | null)[]> {
    if (!this.sock) throw new Error("Socket not started");
    const { participants } = await this.sock.groupMetadata(groupJid);
    const members = participants.map((p) => ({ id: p.id, forms: [p.id, p.phoneNumber, p.lid].filter((x): x is string => !!x).map((x) => jidNormalizedUser(x)) }));
    return people.map((who) => {
      const wanted = [who.jid, who.lid].filter((x): x is string => !!x).map((x) => jidNormalizedUser(x));
      return members.find((m) => m.forms.some((f) => wanted.includes(f)))?.id ?? null;
    });
  }

  sendStatus(post: StatusPost, viewers: string[]): Promise<SendResult> {
    const extra = { statusJidList: viewers, ...(post.background && !post.media ? { backgroundColor: post.background, font: 0 } : {}) };
    const content = post.revoke
      ? { delete: { remoteJid: "status@broadcast", id: post.revoke, fromMe: true } }
      : post.media
        ? this.mediaContent(post.media)
        : { text: post.text!, linkPreview: null };
    return this.send("status@broadcast", content, undefined, extra);
  }

  private mediaContent(m: MediaPayload) {
    return {
      image: { image: m.data, caption: m.caption, mimetype: m.mime },
      video: { video: m.data, caption: m.caption, mimetype: m.mime },
      audio: { audio: m.data, mimetype: m.mime },
      voice_note: { audio: m.data, ptt: true, mimetype: "audio/ogg; codecs=opus", ...(m.waveform ? { waveform: m.waveform } : {}) },
      document: { document: m.data, fileName: m.fileName, mimetype: m.mime, caption: m.caption },
    }[m.kind];
  }

  sendMedia(jid: string, m: MediaPayload, opts?: SendOptions): Promise<SendResult> {
    return this.send(jid, this.mediaContent(m), opts);
  }

  async clearSession(): Promise<void> {
    (this.auth ?? this.opts.loadAuth()).clear();
    this.auth = undefined;
  }
}
