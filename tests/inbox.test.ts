import { describe, expect, it } from "vitest";
import { InboxService } from "../src/assistant/inbox.js";
import { makeTestApp } from "./helpers.js";

const TOLU = "2348000000001@s.whatsapp.net";
const ADA = "2348000000002@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";

describe("inbox", () => {
  it("lists people waiting for an answer, with voice notes as text, and counts group messages", async () => {
    const t = makeTestApp();
    const s = t.services;
    s.settings.set("historySyncEnabled", true);
    s.directory.upsertContacts([{ jid: TOLU, phoneJid: TOLU, name: "Tolu" }, { jid: ADA, phoneJid: ADA, name: "Ada" }]);
    s.directory.upsertChats([{ jid: GROUP, name: "Choir" }]);
    await s.connection.start();
    t.transport.emit({ type: "open" });

    const now = Date.now();
    const m = (id: string, chatJid: string, text: string | undefined, ago: number, extra: object = {}) => ({ id, chatJid, fromMe: false, ts: now - ago, type: "conversation", text, ...extra });
    t.transport.emit({
      type: "messages",
      history: true,
      messages: [
        m("1", TOLU, "old question", 9000),
        m("2", TOLU, "mine", 8000, { fromMe: true }),
        m("3", TOLU, "are you coming?", 7000),
        m("4", TOLU, undefined, 6000, { type: "audioMessage" }),
        m("5", TOLU, "👍", 5000, { type: "reactionMessage" }),
        m("6", ADA, "thanks", 4000),
        m("7", ADA, "welcome", 3000, { fromMe: true }),
        m("8", GROUP, "rehearsal at 5", 2000),
      ],
    });

    const inbox = new InboxService({ history: s.history, directory: s.directory, settings: s.settings, transcribe: async () => "please call me" });
    inbox.handleIncoming([m("4", TOLU, undefined, 6000, { type: "audioMessage", media: { kind: "audio", size: 3, load: async () => Buffer.from("ogg") } })]);
    await new Promise((r) => setImmediate(r));

    const r = inbox.get(now - 3_600_000);
    expect(r.waiting).toHaveLength(1);
    expect(r.waiting[0]).toMatchObject({ name: "Tolu", messages: [{ text: "are you coming?" }, { text: expect.stringContaining("please call me") }] });
    expect(r.groups).toEqual([{ name: "Choir", jid: GROUP, newMessages: 1 }]);
  });
});
