import { homedir } from "node:os";
import { join, resolve } from "node:path";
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
import { MediaStore, UploadSessions } from "./media/store.js";
import type { MediaResolver } from "./media/types.js";
import { Cipher } from "./security/crypto.js";
import { createSqliteAuthState } from "./whatsapp/auth-store.js";
import { ffmpegVoiceConverter, ffmpegWaveform } from "./media/voice.js";
import { linkPreviewer } from "./media/link-preview.js";
import { piperSynthesizer, type Synthesizer } from "./media/tts.js";
import { AssistantService } from "./assistant/followups.js";
import { SavedItems } from "./assistant/saved.js";
import { InboxService } from "./assistant/inbox.js";
import { StatusAudience } from "./assistant/status.js";
import { FilesService } from "./assistant/files.js";
import { PollService } from "./polls/service.js";
import { EventsService } from "./assistant/events.js";
import { OccasionService } from "./assistant/occasions.js";
import { SentStore } from "./whatsapp/sent-store.js";
import { Outbox } from "./media/outbox.js";
import { whisperTranscriber, type Transcriber } from "./media/transcribe.js";
import { Scheduler } from "./jobs/scheduler.js";
import { BatchService } from "./batches/service.js";
import { ConversationService } from "./conversations/service.js";
import { BaileysTransport } from "./whatsapp/baileys-transport.js";
import { ConnectionManager } from "./whatsapp/connection.js";
import { ContactsDirectory } from "./whatsapp/contacts.js";
import { bindEvents } from "./whatsapp/events.js";
import { HistoryStore } from "./whatsapp/history.js";
import { DevTransport } from "./whatsapp/dev-transport.js";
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
  mediaStore: MediaStore;
  uploads: UploadSessions;
  outbox: Outbox;
  inbox: InboxService;
  assistant: AssistantService;
  polls: PollService;
  events: EventsService;
  files: FilesService;
  statusAudience: StatusAudience;
  occasions: OccasionService;
  speak?: Synthesizer;
  sentStore: SentStore;
  saved: SavedItems;
  messaging: MessagingService;
  scheduler: Scheduler;
  batches: BatchService;
  conversations: ConversationService;
  owner: OwnerAuth;
  provider: Provider;
  verifier: OAuthTokenVerifier;
  mcpUrl: string;
}

/** Composition root. `transport`/`media` may be injected so tests never touch the network or disk. */
export function createServices(env: Env, logger: Logger, overrides: { db?: Db; transport?: WaTransport; media?: MediaResolver } = {}): Services {
  const db = overrides.db ?? openDb(join(env.DATA_DIR, "app.db"));
  migrate(db);
  const cipher = new Cipher(env.DATA_ENCRYPTION_KEY);
  const settings = new SettingsRepo(db);
  const audit = new AuditLog(db);
  const directory = new ContactsDirectory(db, () => settings.get("defaultRegion") as "NG");
  const history = new HistoryStore(db, cipher);
  const sentStore = new SentStore(db, cipher);
  const transport =
    overrides.transport ??
    (env.DEV_MOCK_WHATSAPP === "1" ? new DevTransport() : new BaileysTransport({
      loadAuth: () => createSqliteAuthState(db, cipher),
      logger,
      syncHistory: () => settings.get("historySyncEnabled"),
      needsContactNames: () => !directory.hasSavedNames(),
      getSent: (id) => sentStore.get(id),
    }));
  const connection = new ConnectionManager(transport, logger);
  const mediaStore = new MediaStore(db, cipher, env.DATA_DIR, { maxBytes: env.MAX_UPLOAD_MB * 1_048_576, ttlMs: () => settings.get("mediaRetentionHours") * 3_600_000 });
  const uploads = new UploadSessions(db, env.PUBLIC_BASE_URL);
  const outbox = new Outbox(resolve(env.OUTBOX_DIR ?? join(homedir(), "Documents", "WhatsApp Outbox")), env.MAX_UPLOAD_MB * 1_048_576);
  const media: MediaResolver = overrides.media ?? mediaStore;
  const toVoiceNote = ffmpegVoiceConverter(env.FFMPEG_PATH, env.DATA_DIR);
  const polls = new PollService({ db, audit, sent: sentStore, directory, transport, onError: (err) => logger.warn({ err }, "poll vote failed") });
  const waveform = toVoiceNote ? ffmpegWaveform(env.FFMPEG_PATH, env.DATA_DIR) : undefined;
  const statusAudience = new StatusAudience({ settings, directory });
  const messaging = new MessagingService({ statusViewers: () => statusAudience.viewers(), db, audit, settings, directory, connection, media, toVoiceNote, waveform, preview: linkPreviewer({ ffmpeg: env.FFMPEG_PATH, workDir: env.DATA_DIR }), publicBaseUrl: env.PUBLIC_BASE_URL, sent: sentStore, history, polls });
  const scheduler = new Scheduler({ db, audit, settings, messaging, mediaStore, connection, polls });
  const assistant = new AssistantService({ db, cipher, audit, directory, messaging, scheduler });
  const saved = new SavedItems({ db, directory });
  const files = new FilesService({ db, cipher, settings, directory, mediaStore, transport });
  const events = new EventsService({ messaging, scheduler });
  const occasions = new OccasionService({ db, directory, messaging });
  const batches = new BatchService({ db, audit, settings, directory, messaging, mediaStore, connection, publicBaseUrl: env.PUBLIC_BASE_URL });
  const transcribe = whisperTranscriber({
    ffmpeg: env.FFMPEG_PATH, whisper: env.WHISPER_PATH, model: env.WHISPER_MODEL || join(env.DATA_DIR, "whisper", "ggml-base.bin"), language: env.WHISPER_LANGUAGE, workDir: env.DATA_DIR, minFreeBytes: env.WHISPER_MIN_FREE_MB * 1_048_576,
  });
  const speak = piperSynthesizer({ piper: env.PIPER_PATH, model: env.PIPER_MODEL || join(env.DATA_DIR, "tts", "voice.onnx"), workDir: env.DATA_DIR, toVoiceNote });
  logger.info({ voiceTranscription: transcribe !== undefined, textToSpeech: speak !== undefined }, "voice features");
  // The owner can switch transcription off in Settings; the work is then skipped rather than queued.
  const transcribeIfOn: Transcriber | undefined = transcribe && ((audio) => (settings.get("voiceTranscription") ? transcribe(audio) : Promise.resolve("")));
  const conversations = new ConversationService({ db, audit, settings, directory, messaging, connection, cipher, transcribe: transcribeIfOn, speak, mediaStore });
  const inbox = new InboxService({ history, directory, settings, transcribe: transcribeIfOn, onError: (err) => logger.warn({ err }, "voice note transcription failed") });
  bindEvents(connection, {
    directory, history, settings, logger,
    onAck: (e) => messaging.handleAck(e),
    onMessages: (m) => {
      messaging.reconcile(m);
      batches.handleIncoming(m);
      conversations.handleIncoming(m);
      inbox.handleIncoming(m);
      polls.handleIncoming(m);
      files.record(m);
    },
  });
  const mcpUrl = `${env.PUBLIC_BASE_URL}/mcp`;
  const owner = new OwnerAuth(db, cipher, audit, { publicBaseUrl: env.PUBLIC_BASE_URL, setupToken: env.OWNER_SETUP_TOKEN, masterKeyB64: env.DATA_ENCRYPTION_KEY });
  const provider = createOidcProvider({ issuer: env.PUBLIC_BASE_URL, mcpUrl, cimdAllowedHosts: env.CIMD_ALLOWED_HOSTS, masterKeyB64: env.DATA_ENCRYPTION_KEY, db, cipher });
  const verifier = createTokenVerifier(provider, mcpUrl);
  return { env, db, cipher, settings, audit, directory, history, transport, connection, media, mediaStore, uploads, outbox, inbox, assistant, saved, polls, events, files, statusAudience, occasions, speak, sentStore, messaging, scheduler, batches, conversations, owner, provider, verifier, mcpUrl };
}
