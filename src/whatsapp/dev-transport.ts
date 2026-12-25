import type { MediaPayload, MessageKey, PollPayload, SendResult, StatusPost, TransportListener, WaTransport } from "./transport.js";

/**
 * FOR LOCAL UI DEVELOPMENT ONLY (DEV_MOCK_WHATSAPP=1, refused in production). Pretends to pair and sends nothing.
 * It never contacts WhatsApp.
 */
export class DevTransport implements WaTransport {
  private timer?: NodeJS.Timeout;
  private paired = false;

  hasSession(): boolean {
    return this.paired;
  }

  async start(listener: TransportListener): Promise<void> {
    if (this.paired) {
      setTimeout(() => listener({ type: "open", selfJid: "2340000000000@s.whatsapp.net" }), 100);
      return;
    }
    listener({ type: "qr", qr: `2@dev-mock-${Date.now()},fake,fake,fake` });
    this.timer = setInterval(() => listener({ type: "qr", qr: `2@dev-mock-${Date.now()},fake,fake,fake` }), 20_000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
  }

  async requestPairingCode(): Promise<string> {
    return "DEV1-MOCK";
  }

  async sendText(): Promise<SendResult> {
    return { waMessageId: `DEV${Date.now()}`, timestamp: Date.now() };
  }

  async sendPoll(_jid: string, _p: PollPayload): Promise<SendResult> {
    return { waMessageId: `DEV${Date.now()}`, timestamp: Date.now() };
  }

  async react(_jid: string, _k: MessageKey, _emoji: string): Promise<SendResult> {
    return { waMessageId: `DEV${Date.now()}`, timestamp: Date.now() };
  }

  async revoke(_jid: string, _k: MessageKey): Promise<SendResult> {
    return { waMessageId: `DEV${Date.now()}`, timestamp: Date.now() };
  }

  async resolveMentions(_g: string, people: { jid: string }[]): Promise<(string | null)[]> {
    return people.map((p) => p.jid);
  }

  async sendStatus(_p: StatusPost, _v: string[]): Promise<SendResult> {
    return { waMessageId: `DEV${Date.now()}`, timestamp: Date.now() };
  }

  async sendMedia(_jid: string, _m: MediaPayload): Promise<SendResult> {
    return { waMessageId: `DEV${Date.now()}`, timestamp: Date.now() };
  }

  async clearSession(): Promise<void> {
    this.paired = false;
  }
}
