import { describe, expect, it } from "vitest";
import { ConversationService } from "../src/conversations/service.js";
import { makeTestApp } from "./helpers.js";

const TOLU = "2348000000001@s.whatsapp.net";

async function setup(requireApproval = false, transcribe?: (audio: Buffer) => Promise<string>) {
  const t = makeTestApp();
  const s = t.services;
  s.settings.set("requireApproval", requireApproval);
  s.directory.upsertContacts([{ jid: TOLU, phoneJid: TOLU, name: "Tolu" }]);
  s.directory.upsertChats([{ jid: "120363000000000001@g.us", name: "Choir" }]);
  await s.connection.start();
  t.transport.emit({ type: "open" });
  let now = Date.now();
  const chats = new ConversationService({
    db: s.db, audit: s.audit, settings: s.settings, directory: s.directory, messaging: s.messaging, connection: s.connection, cipher: s.cipher, transcribe,
    now: () => now,
    sleep: async (ms) => void (now += ms),
  });
  let n = 0;
  const incoming = (text: string, fromMe = false, id = `in${++n}`) => chats.handleIncoming([{ id, chatJid: TOLU, fromMe, ts: now, type: "conversation", text }]);
  const start = async (extra: object = {}) => {
    const r = await chats.start({ recipient: "Tolu", goal: "when she arrives", openingMessage: "When are you coming?", ...extra }, "test");
    return r.status === "started" ? r.conversation.conversationId : "";
  };
  const media = (kind: "audio" | "image", data: Buffer, text?: string) =>
    chats.handleIncoming([{ id: `m${++n}`, chatJid: TOLU, fromMe: false, ts: now, type: `${kind}Message`, text, media: { kind, size: data.length, load: async () => data } }]);
  return { t, s, chats, incoming, media, start, advance: (ms: number) => (now += ms), sent: () => t.transport.sent.map((m) => m.text) };
}

describe("automated conversations", () => {
  it("sends the opening, waits for their reply, answers once per burst", async () => {
    const a = await setup();
    const id = await a.start();
    expect(a.sent()).toEqual(["When are you coming?"]);
    expect(await a.chats.reply(id, "hello?")).toMatchObject({ status: "not_sent" });
    expect(await a.chats.wait(id, 3_000)).toMatchObject({ status: "no_reply_yet" });
    a.incoming("Maybe 6");
    a.incoming("or 7");
    expect(await a.chats.wait(id, 20_000)).toMatchObject({ status: "new_messages", messages: [{ text: "Maybe 6" }, { text: "or 7" }] });
    expect(await a.chats.reply(id, "Cool, see you")).toMatchObject({ status: "sent" });
    expect(a.sent()).toHaveLength(2);
    expect(a.chats.transcript(id).map((l) => l.from)).toEqual(["me", "them", "them", "me"]);
    const stored = a.s.db.prepare("SELECT body_enc FROM conversation_messages").all() as { body_enc: string }[];
    expect(JSON.stringify(stored)).not.toContain("Maybe 6");
  });

  it("will not answer messages the assistant has not read", async () => {
    const a = await setup();
    const id = await a.start();
    a.incoming("wait, who is this?");
    expect(await a.chats.reply(id, "answer")).toMatchObject({ status: "not_sent" });
  });

  it("stops when the owner types, ignores the echo of its own message", async () => {
    const a = await setup();
    const id = await a.start();
    const own = a.s.db.prepare("SELECT wa_message_id w FROM outgoing_messages").get() as { w: string };
    a.incoming("When are you coming?", true, own.w);
    expect(a.chats.view(id)?.status).toBe("ACTIVE");
    a.incoming("never mind, I'll call her", true);
    expect(a.chats.view(id)).toMatchObject({ status: "ENDED", endReason: "you replied yourself" });
    expect(await a.chats.reply(id, "x")).toMatchObject({ status: "not_sent" });
  });

  it("enforces turn and time limits and the kill switch", async () => {
    const a = await setup();
    const id = await a.start({ maxTurns: 2 });
    expect(a.chats.view(id)?.turnsUsed).toBe(1);
    a.incoming("ok");
    await a.chats.wait(id, 20_000);
    expect(await a.chats.reply(id, "more")).toMatchObject({ status: "sent", turnsLeft: 0 });
    a.incoming("bye");
    expect(await a.chats.wait(id, 20_000)).toMatchObject({ status: "new_messages", turnsLeft: 0 });
    expect(await a.chats.reply(id, "one more")).toMatchObject({ status: "not_sent" });
    expect(a.sent()).toHaveLength(2);

    const b = await setup();
    const id2 = await b.start({ minutes: 5 });
    b.advance(6 * 60_000);
    expect(await b.chats.wait(id2, 1_000)).toMatchObject({ status: "ended", reason: "time limit reached" });

    const c = await setup();
    const id3 = await c.start();
    c.incoming("hi");
    await c.chats.wait(id3, 20_000);
    c.s.settings.set("sendingDisabled", true);
    expect(await c.chats.reply(id3, "yo")).toMatchObject({ status: "not_sent" });
    expect(c.sent()).toHaveLength(1);
  });

  it("hands over voice notes as transcripts and pictures as attachments", async () => {
    let finish!: (text: string) => void;
    const a = await setup(false, () => new Promise<string>((r) => (finish = r)));
    const id = await a.start();
    a.media("audio", Buffer.from("OggS-voice"));
    // Not handed over while the transcript is still being made.
    expect(await a.chats.wait(id, 10_000)).toMatchObject({ status: "no_reply_yet" });
    expect(await a.chats.reply(id, "hm?")).toMatchObject({ status: "not_sent" });
    finish("Matric is on Saturday");
    expect(await a.chats.wait(id, 20_000)).toMatchObject({ status: "new_messages", messages: [{ text: expect.stringContaining("Matric is on Saturday") }] });

    const png = Buffer.concat([Buffer.from([0x89]), Buffer.from("PNG....")]);
    a.media("image", png, "see the list");
    const r = await a.chats.wait(id, 20_000);
    expect(r).toMatchObject({ status: "new_messages", messages: [{ text: "[image] see the list", image: { mime: "image/png", data: png.toString("base64") } }] });
    expect(JSON.stringify(a.chats.transcript(id))).not.toContain(png.toString("base64"));
  });

  it("says so when a voice note cannot be transcribed", async () => {
    const a = await setup();
    const id = await a.start();
    a.media("audio", Buffer.from("OggS-voice"));
    expect(await a.chats.wait(id, 20_000)).toMatchObject({ messages: [{ text: expect.stringContaining("could not be read here") }] });
  });

  it("refuses groups and strangers, and needs approval when the owner requires it", async () => {
    const a = await setup(true);
    expect(await a.chats.start({ recipient: "Choir", goal: "gossip" }, "test")).toMatchObject({ status: "invalid" });
    expect(await a.chats.start({ recipient: "+2348099999999", goal: "gossip" }, "test")).toMatchObject({ status: "invalid" });
    const id = await a.start();
    expect(a.sent()).toHaveLength(0);
    expect(await a.chats.wait(id, 1_000)).toMatchObject({ status: "awaiting_approval" });
    expect(await a.chats.reply(id, "x")).toMatchObject({ status: "not_sent" });
    expect(await a.chats.approve(id, "owner")).toBe(true);
    expect(a.sent()).toEqual(["When are you coming?"]);
  });
});
