import { join } from "node:path";
import type Provider from "oidc-provider";
import type { Logger } from "pino";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/express";
import { MessagingService } from "./approvals/messaging.js";
import { createOidcProvider } from "./auth/oidc.js";
import { OwnerAuth } from "./auth/owner.js";
import { createTokenVerifier } from "./auth/verifier.js";
import type { Env } from "./config/env.js";
import { AuditLog } from "./database/audit.js";
import { openDb, type Db } from "./database/db.js";
import { migrate } from "./database/migrate.js";
import { SettingsRepo } from "./database/settings.js";
import type { MediaResolver } from "./media/types.js";
import { Cipher } from "./security/crypto.js";
import { createSqliteAuthState } from "./whatsapp/auth-store.js";
import { BaileysTransport } from "./whatsapp/baileys-transport.js";
import { ConnectionManager } from "./whatsapp/connection.js";
import { ContactsDirectory } from "./whatsapp/contacts.js";
import { bindEvents } from "./whatsapp/events.js";
import { HistoryStore } from "./whatsapp/history.js";
import type { WaTransport } from "./whatsapp/transport.js";

export interface Services {
  env: Env;
  db: Db;
  cipher: Cipher;
  settings: SettingsRepo;
  audit: AuditLog;
  directory: ContactsDirectory;
  history: HistoryStore;
  transport: WaTransport;
  connection: ConnectionManager;
  media: MediaResolver;
  messaging: MessagingService;
  owner: OwnerAuth;
  provider: Provider;
  verifier: OAuthTokenVerifier;
  mcpUrl: string;
}

const noMedia: MediaResolver = {
  get: () => undefined,
  read: async () => {
    throw new Error("media store not available");
  },
};

/** Composition root. `transport`/`media` may be injected so tests never touch the network or disk. */
export function createServices(env: Env, logger: Logger, overrides: { db?: Db; transport?: WaTransport; media?: MediaResolver } = {}): Services {
  const db = overrides.db ?? openDb(join(env.DATA_DIR, "app.db"));
  migrate(db);
  const cipher = new Cipher(env.DATA_ENCRYPTION_KEY);
  const settings = new SettingsRepo(db);
  const audit = new AuditLog(db);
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
  const media = overrides.media ?? noMedia;
  const messaging = new MessagingService({ db, audit, settings, directory, connection, media, publicBaseUrl: env.PUBLIC_BASE_URL });
  bindEvents(connection, {
    directory, history, settings, logger,
    onAck: (e) => messaging.handleAck(e),
    onMessages: (m) => messaging.reconcile(m),
  });
  const mcpUrl = `${env.PUBLIC_BASE_URL}/mcp`;
  const owner = new OwnerAuth(db, cipher, audit, { publicBaseUrl: env.PUBLIC_BASE_URL, setupToken: env.OWNER_SETUP_TOKEN, masterKeyB64: env.DATA_ENCRYPTION_KEY });
  const provider = createOidcProvider({ issuer: env.PUBLIC_BASE_URL, mcpUrl, cimdAllowedHosts: env.CIMD_ALLOWED_HOSTS, masterKeyB64: env.DATA_ENCRYPTION_KEY, db, cipher });
  const verifier = createTokenVerifier(provider, mcpUrl);
  return { env, db, cipher, settings, audit, directory, history, transport, connection, media, messaging, owner, provider, verifier, mcpUrl };
}
