import type { Logger } from "pino";
import type { Db } from "../database/db.js";
import type { AssistantService } from "./followups.js";

const DOWN_AFTER_MS = 5 * 60_000;

/**
 * Push messages to the owner's phone through ntfy. They pass through an outside service,
 * so the wording is fixed: no names, numbers or message text ever goes in them.
 */
export class Alerts {
  private downSince?: number;
  private toldDown = false;
  private toldPairing = false;
  private lastAudit: number;
  private lastTick: number;

  constructor(
    private readonly d: {
      db: Db;
      connection: { status(): { state: string; pairingRequired: boolean } };
      assistant: Pick<AssistantService, "followUps">;
      post: (message: string) => Promise<void>;
      now?: () => number;
    },
  ) {
    this.lastAudit = (d.db.prepare("SELECT COALESCE(MAX(id), 0) n FROM audit_log").get() as { n: number }).n;
    this.lastTick = this.now();
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  async tick(): Promise<void> {
    const now = this.now();
    const out: string[] = [];
    const s = this.d.connection.status();

    if (s.pairingRequired) {
      if (!this.toldPairing) out.push("WhatsApp needs to be linked again. Open the dashboard.");
      this.toldPairing = true;
    } else this.toldPairing = false;

    if (s.state === "CONNECTED") {
      if (this.toldDown) out.push("WhatsApp is connected again.");
      this.downSince = undefined;
      this.toldDown = false;
    } else {
      this.downSince ??= now;
      if (!this.toldDown && !s.pairingRequired && now - this.downSince >= DOWN_AFTER_MS) {
        out.push("WhatsApp has been disconnected for over 5 minutes.");
        this.toldDown = true;
      }
    }

    const runs = this.d.db.prepare("SELECT id, detail FROM audit_log WHERE action = 'schedule.run' AND id > ? ORDER BY id").all(this.lastAudit) as { id: number; detail: string | null }[];
    if (runs.length) this.lastAudit = runs.at(-1)!.id;
    const failed = runs.filter((r) => /"outcome":"(FAILED|MISSED|UNKNOWN)"/.test(r.detail ?? "")).length;
    if (failed) out.push(`${failed} scheduled ${failed === 1 ? "message was" : "messages were"} not sent. Check the Scheduled tab.`);

    const due = this.d.assistant.followUps().filter((f) => f.state === "due" && Date.parse(f.dueAt) > this.lastTick).length;
    if (due) out.push(`${due} follow-up ${due === 1 ? "is" : "are"} due with no reply.`);
    this.lastTick = now;

    for (const message of out) await this.d.post(message);
  }

  start(logger: Logger, everyMs = 60_000): () => void {
    const t = setInterval(() => void this.tick().catch((err) => logger.warn({ err: err instanceof Error ? err.message : "error" }, "alert not delivered")), everyMs);
    t.unref();
    return () => clearInterval(t);
  }
}

/** Posts to an ntfy topic URL, e.g. https://ntfy.sh/<long-secret-topic>. The URL is a secret and is never logged. */
export function ntfyPoster(url: string, request: typeof fetch = fetch): (message: string) => Promise<void> {
  return async (message) => {
    const res = await request(url, { method: "POST", body: message, headers: { title: "WhatsApp Agent" }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`alert service responded ${res.status}`);
  };
}
