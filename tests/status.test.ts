import { describe, expect, it } from "vitest";
import { Scheduler } from "../src/jobs/scheduler.js";
import { call, getToken, ownerLogin } from "./flow.js";
import { makeTestApp } from "./helpers.js";

const pn = (n: number) => `23480000000${n}@s.whatsapp.net`;

async function setup() {
  const t = makeTestApp();
  const s = t.services;
  s.settings.set("requireApproval", false);
  s.directory.upsertContacts([{ jid: pn(1), phoneJid: pn(1), name: "Ada" }, { jid: pn(2), phoneJid: pn(2), name: "Bola" }, { jid: pn(3), phoneJid: pn(3), pushName: "Stranger" }]);
  await s.connection.start();
  t.transport.emit({ type: "open" });
  const { agent } = await ownerLogin(t);
  const token = await getToken(t, agent, "whatsapp:read whatsapp:send");
  const post = async (args: object) => {
    const d = await call(t, token, "prepare_message", args);
    if (d.structuredContent.status !== "prepared") return d;
    return call(t, token, "send_approved_message", { draft_id: d.structuredContent.draft_id });
  };
  return { t, s, token, post };
}

describe("status posts", () => {
  it("shows a status to saved contacts only, minus exclusions, or to the chosen few", async () => {
    const a = await setup();
    expect((await a.post({ text: "Service at 8", status: {} })).structuredContent.status).toBe("SUBMITTED");
    expect(a.t.transport.sent.at(-1)).toMatchObject({ status: { text: "Service at 8", background: "#0b7a57" }, viewers: [pn(1), pn(2)] });

    expect((await call(a.t, a.token, "status_audience", { add: ["Bola"] })).structuredContent).toMatchObject({ viewers: 1, excluded: [{ name: "Bola" }] });
    await a.post({ text: "Again", status: {} });
    expect(a.t.transport.sent.at(-1)?.viewers).toEqual([pn(1)]);
    await a.post({ text: "Just Bola", status: { only: ["Bola"] } });
    expect(a.t.transport.sent.at(-1)?.viewers).toEqual([pn(2)]);
    expect((await a.post({ text: "x", status: { only: ["Nobody"] } })).structuredContent.status).toBe("invalid");
    expect((await a.post({ status: {} })).structuredContent.status).toBe("invalid");
    expect((await a.post({ text: "x", status: {}, poll: { question: "Q", options: ["a", "b"] } })).structuredContent.status).toBe("invalid");
  });

  it("deletes a posted status for the same viewers, and stops at ten a day", async () => {
    const a = await setup();
    const first = await a.post({ text: "Oops", status: { only: ["Ada"] } });
    const id = first.structuredContent.waMessageId as string;
    expect((await a.post({ status: {}, unsend_message_id: id })).structuredContent.status).toBe("SUBMITTED");
    expect(a.t.transport.sent.at(-1)).toMatchObject({ status: { revoke: id }, viewers: [pn(1)] });
    expect((await a.post({ status: {}, unsend_message_id: "SOMETHING" })).structuredContent.status).toBe("invalid");

    for (let i = 1; i < 10; i++) await a.post({ text: `post ${i}`, status: {} });
    expect((await a.post({ text: "eleventh", status: {} })).structuredContent).toMatchObject({ status: "BLOCKED" });
  });

  it("can be scheduled", async () => {
    const a = await setup();
    let now = Date.now();
    const s = a.s;
    const scheduler = new Scheduler({ db: s.db, audit: s.audit, settings: s.settings, messaging: s.messaging, mediaStore: s.mediaStore, connection: s.connection, now: () => now });
    expect(scheduler.create({ text: "Good morning", status: { only: ["Ada"] }, sendAt: now + 60_000 }, "test").status).toBe("scheduled");
    now += 61_000;
    await scheduler.tick();
    expect(a.t.transport.sent.at(-1)).toMatchObject({ status: { text: "Good morning" }, viewers: [pn(1)] });
  });
});
