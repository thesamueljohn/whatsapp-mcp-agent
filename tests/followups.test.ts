import { describe, expect, it } from "vitest";
import { AssistantService } from "../src/assistant/followups.js";
import { Scheduler } from "../src/jobs/scheduler.js";
import { makeTestApp } from "./helpers.js";

const TOLU = "2348000000001@s.whatsapp.net";

async function setup() {
  const t = makeTestApp();
  const s = t.services;
  s.settings.set("requireApproval", false);
  s.directory.upsertContacts([{ jid: TOLU, phoneJid: TOLU, name: "Tolu" }]);
  await s.connection.start();
  t.transport.emit({ type: "open" });
  let now = Date.now();
  const scheduler = new Scheduler({ db: s.db, audit: s.audit, settings: s.settings, messaging: s.messaging, mediaStore: s.mediaStore, connection: s.connection, now: () => now });
  const assistant = new AssistantService({ db: s.db, cipher: s.cipher, audit: s.audit, directory: s.directory, messaging: s.messaging, scheduler, now: () => now });
  const theyWrite = () => t.transport.emit({ type: "messages", history: false, messages: [{ id: `in${now}`, chatJid: TOLU, fromMe: false, ts: now, type: "conversation", text: "here" }] });
  return { t, s, scheduler, assistant, theyWrite, advance: (ms: number) => (now += ms), now: () => now, sent: () => t.transport.sent.map((m) => m.text) };
}

describe("follow-ups", () => {
  it("nudges only if they have not replied", async () => {
    const a = await setup();
    a.assistant.followUp({ recipient: "Tolu", note: "the form", dueAt: a.now() + 60_000, nudge: "Any news?" }, "test");
    a.advance(61_000);
    await a.scheduler.tick();
    expect(a.sent()).toEqual(["Any news?"]);
    expect(a.assistant.followUps()[0]).toMatchObject({ state: "due" });

    const b = await setup();
    b.assistant.followUp({ recipient: "Tolu", note: "the form", dueAt: b.now() + 60_000, nudge: "Any news?" }, "test");
    b.advance(30_000);
    b.theyWrite();
    b.advance(31_000);
    await b.scheduler.tick();
    expect(b.sent()).toEqual([]);
    expect(b.assistant.followUps()[0]).toMatchObject({ state: "replied", nudge: { status: "CANCELLED" } });
  });
});

describe("reply drafts", () => {
  it("saves without sending, flags stale drafts, and sends once on the owner's click", async () => {
    const a = await setup();
    a.assistant.saveDraft({ recipient: "Tolu", text: "first" });
    a.assistant.saveDraft({ recipient: "Tolu", text: "second" });
    expect(a.sent()).toEqual([]);
    expect(a.assistant.drafts()).toMatchObject([{ text: "second", theyWroteSince: false }]);
    a.advance(1000);
    a.theyWrite();
    const [d] = a.assistant.drafts();
    expect(d?.theyWroteSince).toBe(true);
    const both = await Promise.all([a.assistant.sendDraft(d!.id, "edited"), a.assistant.sendDraft(d!.id, "edited")]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(a.sent()).toEqual(["edited"]);
    expect(a.assistant.drafts()).toEqual([]);
  });
});
