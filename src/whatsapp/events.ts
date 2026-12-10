import type { Logger } from "pino";
import type { SettingsRepo } from "../database/settings.js";
import type { ConnectionManager } from "./connection.js";
import type { ContactsDirectory } from "./contacts.js";
import type { HistoryStore } from "./history.js";
import type { IncomingMessage, TransportEvent } from "./transport.js";

export interface EventSinks {
  directory: ContactsDirectory;
  history: HistoryStore;
  settings: SettingsRepo;
  /** Called for delivery acknowledgements so the sender can update outgoing status (Phase 3). */
  /** Called with live (non-history) messages, e.g. to reconcile sends of unknown outcome. */
  onMessages?: (m: IncomingMessage[]) => void;
  onAck?: (e: Extract<TransportEvent, { type: "ack" }>) => void;
  logger: Logger;
}

/** Routes transport events into the local directory. Message bodies are stored only if history is enabled. */
export function bindEvents(manager: ConnectionManager, sinks: EventSinks): void {
  manager.on("event", (e: TransportEvent) => {
    try {
      switch (e.type) {
        case "contacts":
          sinks.directory.upsertContacts(e.contacts);
          break;
        case "lid-mapping":
          sinks.directory.linkLid(e.lid, e.pn);
          break;
        case "chats":
          sinks.directory.upsertChats(e.chats);
          break;
        case "messages":
          for (const m of e.messages) {
            sinks.directory.touchChat(m.chatJid, m.ts);
            if (!m.fromMe && m.type !== "protocolMessage" && m.type !== "senderKeyDistributionMessage") sinks.directory.noteIncoming(sinks.directory.canonicalJid(m.chatJid), m.ts);
          }
          if (sinks.settings.get("historySyncEnabled")) sinks.history.insert(e.messages.map((m) => ({ ...m, chatJid: sinks.directory.canonicalJid(m.chatJid) })));
          if (!e.history) sinks.onMessages?.(e.messages);
          break;
        case "ack":
          sinks.onAck?.(e);
          break;
      }
    } catch (err) {
      sinks.logger.error({ err, event: e.type }, "failed to process whatsapp event");
    }
  });
}
