import { join } from "node:path";
import type { Logger } from "pino";
import type { Env } from "./config/env.js";
import { openDb, type Db } from "./database/db.js";
import { migrate } from "./database/migrate.js";
import { SettingsRepo } from "./database/settings.js";
import { Cipher } from "./security/crypto.js";
import { createSqliteAuthState } from "./whatsapp/auth-store.js";
import { BaileysTransport } from "./whatsapp/baileys-transport.js";
import { ConnectionManager } from "./whatsapp/connection.js";
import { ContactsDirectory } from "./whatsapp/contacts.js";
import { bindEvents } from "./whatsapp/events.js";
import { HistoryStore } from "./whatsapp/history.js";
import type { WaTransport } from "./whatsapp/transport.js";

export interface Services {
  db: Db;
  cipher: Cipher;
  settings: SettingsRepo;
  directory: ContactsDirectory;
  history: HistoryStore;
  transport: WaTransport;
  connection: ConnectionManager;
}

/** Composition root. `transport` may be injected so tests never touch the network. */
export function createServices(env: Env, logger: Logger, overrides: { db?: Db; transport?: WaTransport } = {}): Services {
  const db = overrides.db ?? openDb(join(env.DATA_DIR, "app.db"));
  migrate(db);
  const cipher = new Cipher(env.DATA_ENCRYPTION_KEY);
  const settings = new SettingsRepo(db);
  const directory = new ContactsDirectory(db, () => settings.get("defaultRegion") as "NG");
  const history = new HistoryStore(db, cipher);
  const transport =
    overrides.transport ??
    new BaileysTransport({
      loadAuth: () => createSqliteAuthState(db, cipher),
      logger,
      syncHistory: () => settings.get("historySyncEnabled"),
    });
  const connection = new ConnectionManager(transport, logger);
  bindEvents(connection, { directory, history, settings, logger });
  return { db, cipher, settings, directory, history, transport, connection };
}
