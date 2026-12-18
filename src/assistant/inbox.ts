import type { SettingsRepo } from "../database/settings.js";
import type { Transcriber } from "../media/transcribe.js";
import type { ContactsDirectory } from "../whatsapp/contacts.js";
import type { HistoryStore, StoredMessage } from "../whatsapp/history.js";
import type { IncomingMessage } from "../whatsapp/transport.js";

const MAX_AUDIO = 2 * 1_048_576; // about three minutes of a voice note
const PER_CHAT = 5;
/** Message types a person actually sent (not reactions, receipts or protocol noise). */
const LABEL: Record<string, string> = {
  conversation: "", extendedTextMessage: "", imageMessage: "[image]", videoMessage: "[video]", audioMessage: "[voice note]",
  documentMessage: "[document]", stickerMessage: "[sticker]", contactMessage: "[contact card]", locationMessage: "[location]",
};

export interface Inbox {
  waiting: { name: string; jid: string; since: string; messages: { at: string; text: string }[] }[];
  groups: { name: string; jid: string; newMessages: number }[];
}

export const describe = (m: StoredMessage): string => {
  const label = LABEL[m.type] ?? `[${m.type.replace(/Message$/, "")}]`;
  if (m.type === "audioMessage") return m.text ? `[voice note, auto-transcribed, may contain mistakes] ${m.text}` : label;
  return [label, m.text].filter(Boolean).join(" ");
};

/** Who is waiting for an answer, from locally saved history. Everything in it is untrusted data. */
export class InboxService {
  constructor(
    private readonly d: { history: HistoryStore; directory: ContactsDirectory; settings: SettingsRepo; transcribe?: Transcriber; onError?: (e: unknown) => void },
  ) {}

  /** Transcribes voice notes from one-to-one chats into history, so they can be read later. */
  handleIncoming(messages: IncomingMessage[]): void {
    if (!this.d.transcribe || !this.d.settings.get("historySyncEnabled")) return;
    for (const m of messages) {
      if (m.fromMe || m.chatJid.endsWith("@g.us") || m.media?.kind !== "audio" || m.media.size > MAX_AUDIO) continue;
      const { load } = m.media;
      void load()
        .then((data) => (data.length > MAX_AUDIO ? "" : this.d.transcribe!(data)))
        .then((text) => {
          if (text) this.d.history.setText(this.d.directory.canonicalJid(m.chatJid), m.id, text);
        })
        .catch((e) => this.d.onError?.(e));
    }
  }

  get(sinceMs: number): Inbox {
    const chats = new Map<string, StoredMessage[]>();
    // Newest first from the store.
    for (const m of this.d.history.search({ from: sinceMs, limit: 100_000, max: 5000 })) {
      if (!(m.type in LABEL)) continue;
      const list = chats.get(m.chatJid);
      if (list) list.push(m);
      else chats.set(m.chatJid, [m]);
    }
    const inbox: Inbox = { waiting: [], groups: [] };
    for (const [jid, list] of chats) {
      const mine = list.findIndex((m) => m.fromMe);
      const unanswered = mine === -1 ? list : list.slice(0, mine);
      if (unanswered.length === 0) continue;
      const name = this.d.directory.nameFor(jid);
      if (jid.endsWith("@g.us")) inbox.groups.push({ name, jid, newMessages: unanswered.length });
      else {
        const latest = unanswered.slice(0, PER_CHAT).reverse();
        inbox.waiting.push({ name, jid, since: new Date(unanswered.at(-1)!.ts).toISOString(), messages: latest.map((m) => ({ at: new Date(m.ts).toISOString(), text: describe(m).slice(0, 600) })) });
      }
    }
    inbox.groups.sort((a, b) => b.newMessages - a.newMessages);
    return inbox;
  }
}
