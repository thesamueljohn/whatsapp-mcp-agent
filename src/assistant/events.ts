import type { MessagingService, SendResult } from "../approvals/messaging.js";
import type { Scheduler, ScheduleView } from "../jobs/scheduler.js";

export interface EventInput {
  recipient?: string;
  recipientJid?: string;
  title: string;
  startsAt: number;
  place?: string;
  details?: string;
  timezone?: string;
  /** Reminders this many minutes before the start. */
  remindBeforeMinutes?: number[];
  /** Post the head count this many minutes before the start; 0 turns it off. */
  resultsBeforeMinutes?: number;
}

type Step = { draftId: string; status: string; note?: string };
export type EventResult =
  | { status: "created"; invite: Step; poll: Step; reminders: ScheduleView[]; results: ScheduleView | null; skipped: string[] }
  | { status: "ambiguous"; candidates: { jid: string; name: string }[] }
  | { status: "not_found" }
  | { status: "invalid"; error: string }
  | { status: "stopped"; error: string; invite?: Step };

const sent = (r: SendResult): boolean => r.status === "SUBMITTED" || r.status === "DELIVERED" || r.status === "READ";

/**
 * An invitation for one chat in a single request: the details, a Yes/No/Maybe poll, reminders and a head count.
 * It only ever uses the ordinary send and schedule paths, so every limit and approval rule still applies.
 */
export class EventsService {
  constructor(private readonly d: { messaging: MessagingService; scheduler: Scheduler; now?: () => number }) {}

  async create(input: EventInput, actor: string): Promise<EventResult> {
    const now = this.d.now?.() ?? Date.now();
    const title = input.title.trim();
    if (!title || title.length > 120) return { status: "invalid", error: "give the event a title of up to 120 characters" };
    if (!Number.isFinite(input.startsAt) || input.startsAt <= now) return { status: "invalid", error: "the event must start in the future" };
    const c = this.d.messaging.compose({ recipient: input.recipient, recipientJid: input.recipientJid, text: "x" });
    if (c.status === "ambiguous") return { status: "ambiguous", candidates: c.candidates.map(({ jid, name }) => ({ jid, name })) };
    if (c.status === "not_found") return { status: "not_found" };
    if (c.status === "invalid") return { status: "invalid", error: c.error };

    const when = new Intl.DateTimeFormat("en-GB", { timeZone: input.timezone ?? "Africa/Lagos", dateStyle: "full", timeStyle: "short" }).format(input.startsAt);
    const invite = [`${title}`, `When: ${when}`, ...(input.place ? [`Where: ${input.place.trim()}`] : []), ...(input.details ? ["", input.details.trim()] : [])].join("\n");

    const send = async (p: ReturnType<MessagingService["prepare"]>): Promise<Step | { error: string }> => {
      if (p.status !== "prepared") return { error: p.status === "invalid" ? p.error : p.status };
      const step = { draftId: p.draft.draftId, status: p.draft.status };
      if (p.draft.status !== "APPROVED") return { ...step, note: `waiting for the owner to approve it at ${p.draft.approvalUrl}` };
      const r = await this.d.messaging.send(p.draft.draftId, actor, `event:${p.draft.draftId}`);
      return sent(r) ? { ...step, status: r.status } : { error: "error" in r ? r.error : "reason" in r ? r.reason : r.status };
    };

    const first = await send(this.d.messaging.prepare({ recipientJid: c.jid, text: invite }, actor));
    if ("error" in first) return { status: "stopped", error: `the invitation was not sent: ${first.error}` };
    const second = await send(this.d.messaging.prepare({ recipientJid: c.jid, poll: { question: `Are you coming to ${title}?`, options: ["Yes", "No", "Maybe"] } }, actor));
    if ("error" in second) return { status: "stopped", error: `the invitation went out but the poll did not: ${second.error}`, invite: first };

    const skipped: string[] = [];
    const reminders: ScheduleView[] = [];
    for (const m of [...new Set(input.remindBeforeMinutes ?? [1440, 60])].filter((n) => n > 0).slice(0, 3).sort((a, b) => b - a)) {
      const at = input.startsAt - m * 60_000;
      if (at <= now) { skipped.push(`reminder ${m} minutes before (already past)`); continue; }
      const r = this.d.scheduler.create({ recipientJid: c.jid, text: `Reminder: ${title} is ${when}.${input.place ? ` ${input.place.trim()}.` : ""} If you have not answered the poll yet, please do.`, sendAt: at }, actor);
      if (r.status === "scheduled") reminders.push(r.schedule);
      else skipped.push(`reminder ${m} minutes before (${"error" in r ? r.error : r.status})`);
    }

    let results: ScheduleView | null = null;
    const before = input.resultsBeforeMinutes ?? 120;
    if (before > 0) {
      const at = input.startsAt - before * 60_000;
      if (at <= now) skipped.push("head count (already past)");
      else {
        const r = this.d.scheduler.createPollResults({ pollId: second.draftId, sendAt: at }, actor);
        if (r.status === "scheduled") results = r.schedule;
        else skipped.push(`head count (${r.error})`);
      }
    }
    return { status: "created", invite: first, poll: second, reminders, results, skipped };
  }
}
