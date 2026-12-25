import { EventEmitter } from "node:events";
import type { Logger } from "pino";
import type { Mentionable, MediaPayload, MessageKey, PollPayload, SendOptions, SendResult, StatusPost, TransportEvent, WaTransport } from "./transport.js";

export type ConnectionState =
  | "DISCONNECTED"
  | "CONNECTING"
  | "PAIRING_REQUIRED"
  | "CONNECTED"
  | "RECONNECTING"
  | "LOGGED_OUT"
  | "ERROR";

export interface ConnectionStatus {
  state: ConnectionState;
  lastConnectedAt: number | null;
  reconnectAttempt: number;
  lastError: string | null;
  /** True when the owner must scan a QR / enter a pairing code. */
  pairingRequired: boolean;
  hasQr: boolean;
  selfJid: string | null;
}

export interface ConnectionOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Give up (-> DISCONNECTED) after this many consecutive unpaired QR cycles, to avoid hammering WhatsApp. */
  maxPairingCycles?: number;
  random?: () => number;
}

export class NotConnectedError extends Error {
  constructor(state: ConnectionState) {
    super(`WhatsApp is not connected (state: ${state})`);
    this.name = "NotConnectedError";
  }
}

/**
 * Owns the single WhatsApp socket. Guarantees: one socket at a time (serialised operations +
 * generation counter), exponential backoff with jitter, no retry after logout or session replacement.
 */
export class ConnectionManager extends EventEmitter {
  private state: ConnectionState = "DISCONNECTED";
  private lastConnectedAt: number | null = null;
  private attempt = 0;
  private pairingCycles = 0;
  private lastError: string | null = null;
  private qr: string | undefined;
  private selfJid: string | null = null;
  private generation = 0;
  private wanted = false;
  private timer?: NodeJS.Timeout;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly base: number;
  private readonly max: number;
  private readonly maxPairingCycles: number;
  private readonly random: () => number;

  constructor(
    private readonly transport: WaTransport,
    private readonly logger: Logger,
    opts: ConnectionOptions = {},
  ) {
    super();
    this.base = opts.baseDelayMs ?? 1000;
    this.max = opts.maxDelayMs ?? 60_000;
    this.maxPairingCycles = opts.maxPairingCycles ?? 10;
    this.random = opts.random ?? Math.random;
  }

  status(): ConnectionStatus {
    return {
      state: this.state,
      lastConnectedAt: this.lastConnectedAt,
      reconnectAttempt: this.attempt,
      lastError: this.lastError,
      pairingRequired: this.state === "PAIRING_REQUIRED" || this.state === "LOGGED_OUT",
      hasQr: this.qr !== undefined,
      selfJid: this.selfJid,
    };
  }

  /** Current QR payload; held in memory only and never logged. */
  getQr(): string | undefined {
    return this.state === "PAIRING_REQUIRED" ? this.qr : undefined;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.logger.info({ from: this.state, to: state }, "whatsapp state");
    this.state = state;
    this.emit("status", this.status());
  }

  /** Starts (or restarts after a stop) the connection. After LOGGED_OUT this re-pairs from scratch. */
  start(): Promise<void> {
    return this.serial(async () => {
      this.wanted = true;
      if (this.state === "LOGGED_OUT") await this.transport.clearSession();
      this.attempt = 0;
      this.pairingCycles = 0;
      // Never leave a previous socket running (e.g. start while already connected).
      if (this.state !== "DISCONNECTED" && this.state !== "LOGGED_OUT" && this.state !== "ERROR") await this.closeSocket();
      await this.openSocket("CONNECTING");
    });
  }

  /** Stops the socket and disables auto-reconnect. Session credentials are kept. */
  disconnect(): Promise<void> {
    return this.serial(async () => {
      this.wanted = false;
      await this.closeSocket();
      this.qr = undefined;
      this.setState("DISCONNECTED");
    });
  }

  /** Manual reconnect with a clean backoff state. */
  reconnect(): Promise<void> {
    return this.serial(async () => {
      this.wanted = true;
      this.attempt = 0;
      this.pairingCycles = 0;
      await this.closeSocket();
      await this.openSocket("CONNECTING");
    });
  }

  /** Deletes the stored session and begins fresh pairing. */
  resetSession(): Promise<void> {
    return this.serial(async () => {
      this.wanted = true;
      await this.closeSocket();
      await this.transport.clearSession();
      this.attempt = 0;
      this.pairingCycles = 0;
      this.lastConnectedAt = null;
      await this.openSocket("CONNECTING");
    });
  }

  async requestPairingCode(phoneDigits: string): Promise<string> {
    if (this.state !== "PAIRING_REQUIRED" && this.state !== "CONNECTING") {
      throw new Error(`Pairing code unavailable in state ${this.state}`);
    }
    return this.transport.requestPairingCode(phoneDigits);
  }

  shutdown(): Promise<void> {
    return this.serial(async () => {
      this.wanted = false;
      await this.closeSocket();
      this.setState("DISCONNECTED");
    });
  }

  private requireConnected(): void {
    if (this.state !== "CONNECTED") throw new NotConnectedError(this.state);
  }

  async sendText(jid: string, text: string, opts?: SendOptions): Promise<SendResult> {
    this.requireConnected();
    return this.transport.sendText(jid, text, opts);
  }

  /** Best effort: shows or clears the "typing..." indicator. */
  async setTyping(jid: string, on: boolean, mode?: "composing" | "recording"): Promise<void> {
    if (this.state === "CONNECTED") await this.transport.setTyping?.(jid, on, mode).catch(() => undefined);
  }

  async sendPoll(jid: string, poll: PollPayload, opts?: SendOptions): Promise<SendResult> {
    this.requireConnected();
    return this.transport.sendPoll(jid, poll, opts);
  }

  async react(jid: string, key: MessageKey, emoji: string): Promise<SendResult> {
    this.requireConnected();
    return this.transport.react(jid, key, emoji);
  }

  async revoke(jid: string, key: MessageKey): Promise<SendResult> {
    this.requireConnected();
    return this.transport.revoke(jid, key);
  }

  async resolveMentions(groupJid: string, people: Mentionable[]): Promise<(string | null)[]> {
    this.requireConnected();
    return this.transport.resolveMentions(groupJid, people);
  }

  async sendStatus(post: StatusPost, viewers: string[]): Promise<SendResult> {
    this.requireConnected();
    return this.transport.sendStatus(post, viewers);
  }

  async sendMedia(jid: string, media: MediaPayload, opts?: SendOptions): Promise<SendResult> {
    this.requireConnected();
    return this.transport.sendMedia(jid, media, opts);
  }

  // ---- internals ----

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async closeSocket(): Promise<void> {
    this.clearTimer();
    this.generation++;
    await this.transport.stop();
  }

  private async openSocket(next: ConnectionState): Promise<void> {
    this.clearTimer();
    const gen = ++this.generation;
    this.qr = undefined;
    this.setState(next);
    try {
      await this.transport.start((e) => this.onEvent(gen, e));
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.logger.error({ err }, "failed to start socket");
      this.scheduleReconnect();
    }
  }

  private onEvent(gen: number, e: TransportEvent): void {
    if (gen !== this.generation) return; // stale socket
    switch (e.type) {
      case "qr":
        this.qr = e.qr;
        this.setState("PAIRING_REQUIRED");
        this.emit("status", this.status());
        return;
      case "open":
        this.attempt = 0;
        this.pairingCycles = 0;
        this.qr = undefined;
        this.lastError = null;
        this.lastConnectedAt = Date.now();
        this.selfJid = e.selfJid ?? this.selfJid;
        this.setState("CONNECTED");
        return;
      case "close":
        this.onClose(e.reason, e.code);
        return;
      default:
        this.emit("event", e);
    }
  }

  private onClose(reason: string, code?: number): void {
    const wasPairing = this.state === "PAIRING_REQUIRED";
    this.qr = undefined;
    if (reason === "logged_out") {
      // Revoked from the phone: never retry; owner must re-pair.
      this.wanted = false;
      this.lastError = "Logged out from WhatsApp; re-pairing required";
      this.generation++;
      void this.transport.stop();
      this.setState("LOGGED_OUT");
      return;
    }
    if (reason === "replaced") {
      this.wanted = false;
      this.lastError = "Session replaced by another connection";
      this.generation++;
      void this.transport.stop();
      this.setState("ERROR");
      return;
    }
    this.lastError = `Connection closed (${reason}${code ? ` ${code}` : ""})`;
    if (!this.wanted) return;
    if (reason === "restart_required") {
      void this.serial(() => this.restartNow());
      return;
    }
    if (wasPairing) {
      this.pairingCycles++;
      if (this.pairingCycles >= this.maxPairingCycles) {
        this.wanted = false;
        this.lastError = "Pairing timed out; start again to get a new QR code";
        void this.transport.stop();
        this.setState("DISCONNECTED");
        return;
      }
    }
    this.scheduleReconnect();
  }

  private async restartNow(): Promise<void> {
    if (!this.wanted) return;
    await this.closeSocket();
    await this.openSocket("CONNECTING");
  }

  private scheduleReconnect(): void {
    if (!this.wanted) return;
    const delay = Math.min(this.max, this.base * 2 ** this.attempt) * (0.5 + this.random() * 0.5);
    this.attempt++;
    this.setState("RECONNECTING");
    this.clearTimer();
    const gen = this.generation;
    this.timer = setTimeout(() => {
      void this.serial(async () => {
        if (!this.wanted || gen !== this.generation) return;
        await this.transport.stop();
        await this.openSocket("RECONNECTING");
      });
    }, delay);
  }
}
