import { describe, expect, it } from "vitest";
import { call, getToken, ownerLogin } from "./flow.js";
import { makeTestApp } from "./helpers.js";

const ADA = "2348000000002@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";
const BOLA = "2348000000003@s.whatsapp.net";

async function setup() {
  const t = makeTestApp();
  const s = t.services;
  s.settings.set("requireApproval", false);
  s.settings.set("historySyncEnabled", true);
  s.directory.upsertContacts([{ jid: ADA, phoneJid: ADA, name: "Ada" }]);
  s.directory.upsertChats([{ jid: GROUP, name: "Choir" }]);
  await s.connection.start();
  t.transport.emit({ type: "open" });
  const { agent } = await ownerLogin(t);
  const token = await getToken(t, agent, "whatsapp:read whatsapp:send");
  const send = async (args: object) => {
    const d = await call(t, token, "prepare_message", args);
    if (d.structuredContent.status !== "prepared") return d;
    return call(t, token, "send_approved_message", { draft_id: d.structuredContent.draft_id });
  };
  return { t, s, token, send, prepare: (args: object) => call(t, token, "prepare_message", args) };
}

describe("quotes, reactions and deleting", () => {
  it("quotes the real message, with its text and sender", async () => {
    const a = await setup();
    a.t.transport.emit({ type: "messages", history: false, messages: [{ id: "M1", chatJid: GROUP, fromMe: false, senderJid: BOLA, ts: Date.now(), type: "conversation", text: "Who has the keys?" }] });
    expect((await a.send({ recipient: "Choir", text: "I do", quoted_message_id: "M1" })).structuredContent.status).toBe("SUBMITTED");
    expect(a.t.transport.sent.at(-1)?.opts).toMatchObject({ quoted: { id: "M1", fromMe: false, participant: BOLA, text: "Who has the keys?" } });
    // Unknown messages still quote by id.
    await a.send({ recipient: "Ada", text: "ok", quoted_message_id: "UNKNOWN" });
    expect(a.t.transport.sent.at(-1)?.opts).toEqual({ quotedMessageId: "UNKNOWN" });
  });

  it("reacts, finding the sender in a group, and refuses when it cannot", async () => {
    const a = await setup();
    a.t.transport.emit({ type: "messages", history: false, messages: [{ id: "M1", chatJid: GROUP, fromMe: false, senderJid: BOLA, ts: Date.now(), type: "conversation", text: "Rehearsal at 5" }] });
    const prepared = await a.prepare({ recipient: "Choir", reaction: { message_id: "M1", emoji: "👍" } });
    expect(prepared.structuredContent.preview).toContain("React 👍 to: \"Rehearsal at 5\"");
    await call(a.t, a.token, "send_approved_message", { draft_id: prepared.structuredContent.draft_id });
    expect(a.t.transport.sent.at(-1)).toMatchObject({ jid: GROUP, reaction: { emoji: "👍", key: { id: "M1", fromMe: false, participant: BOLA } } });
    expect((await a.prepare({ recipient: "Choir", reaction: { message_id: "NOPE", emoji: "👍" } })).structuredContent.status).toBe("invalid");
    expect((await a.prepare({ recipient: "Ada", reaction: { message_id: "X", emoji: "👍👍👍👍👍👍" } })).structuredContent.status).toBe("invalid");
    expect((await a.prepare({ recipient: "Ada", text: "hi", reaction: { message_id: "X", emoji: "👍" } })).structuredContent.status).toBe("invalid");
  });

  it("deletes only this agent's own recent messages, in the right chat", async () => {
    const a = await setup();
    const first = await a.send({ recipient: "Ada", text: "Meeting at 4" });
    const sentId = first.structuredContent.waMessageId as string;
    expect((await a.prepare({ recipient: "Choir", unsend_message_id: sentId })).structuredContent.status).toBe("invalid");
    expect((await a.prepare({ recipient: "Ada", unsend_message_id: "SOMEONE-ELSES" })).structuredContent.status).toBe("invalid");
    const d = await a.prepare({ recipient: "Ada", unsend_message_id: sentId });
    expect(d.structuredContent.preview).toContain('Delete for everyone: "Meeting at 4"');
    await call(a.t, a.token, "send_approved_message", { draft_id: d.structuredContent.draft_id });
    expect(a.t.transport.sent.at(-1)).toMatchObject({ jid: ADA, revoke: { id: sentId, fromMe: true } });

    a.s.db.prepare("UPDATE outgoing_messages SET submitted_at = ? WHERE wa_message_id = ?").run(Date.now() - 3 * 86_400_000, sentId);
    expect((await a.prepare({ recipient: "Ada", unsend_message_id: sentId })).structuredContent.status).toBe("invalid");
  });
});
