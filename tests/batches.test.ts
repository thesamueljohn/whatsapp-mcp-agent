import { describe, expect, it } from "vitest";
import { BatchService } from "../src/batches/service.js";
import { call, getToken, ownerLogin } from "./flow.js";
import { makeTestApp } from "./helpers.js";

const pn = (n: string) => `23480000000${n}@s.whatsapp.net`;

async function setup() {
  const t = makeTestApp();
  const s = t.services;
  s.settings.set("requireApproval", false);
  s.directory.upsertContacts(["Ada Obi", "Bola Ade", "Chi Eze"].map((name, i) => ({ jid: pn(`0${i + 1}`), phoneJid: pn(`0${i + 1}`), name })));
  await s.connection.start();
  t.transport.emit({ type: "open" });
  let now = Date.now();
  const batches = new BatchService({ db: s.db, audit: s.audit, settings: s.settings, directory: s.directory, messaging: s.messaging, mediaStore: s.mediaStore, connection: s.connection, publicBaseUrl: "http://localhost:3000", now: () => now });
  const prepare = (recipients = ["Ada Obi", "Bola Ade", "Chi Eze"], text = "Hi {first_name}") => batches.prepare({ recipients, text }, "test");
  const id = () => batches.list()[0]!.batchId;
  const drain = async (n = 6) => {
    for (let i = 0; i < n; i++) {
      await batches.tick();
      now += 400_000;
    }
  };
  return { t, s, batches, prepare, id, drain, tick: (ms = 0) => ((now += ms), batches.tick()), sent: () => t.transport.sent };
}

describe("bulk messages", () => {
  it("sends nothing until the owner confirms the exact count, then paces and personalises", async () => {
    const a = await setup();
    expect(a.prepare()).toMatchObject({ status: "prepared", batch: { total: 3, status: "PENDING_CONFIRM" } });
    await a.drain(2);
    expect(a.sent()).toHaveLength(0);
    expect(a.batches.confirm(a.id(), 2, "owner").ok).toBe(false);
    expect(a.batches.confirm(a.id(), 3, "owner").ok).toBe(true);
    await a.tick();
    await a.tick(1000); // inside the minimum gap
    expect(a.sent()).toHaveLength(1);
    await a.tick(400_000);
    await a.drain();
    expect(a.sent().map((m) => m.text)).toEqual(["Hi Ada", "Hi Bola", "Hi Chi"]);
    expect(a.batches.list()[0]).toMatchObject({ status: "DONE", counts: { SENT: 3 } });
  });

  it("creates nothing for unknown, ambiguous or oversized lists", async () => {
    const a = await setup();
    expect(a.prepare(["Ada Obi", "+2348099999999"])).toMatchObject({ status: "unresolved" });
    expect(a.prepare(["Nobody"])).toMatchObject({ status: "unresolved" });
    a.s.settings.set("maxBatchSize", 2);
    expect(a.prepare()).toMatchObject({ status: "invalid" });
    expect(a.batches.list()).toHaveLength(0);
  });

  it("skips people who replied stop, pauses on the kill switch and detects tampering", async () => {
    const a = await setup();
    a.prepare();
    a.batches.confirm(a.id(), 3, "owner");
    await a.tick();
    a.batches.handleIncoming([{ id: "x", chatJid: pn("02"), fromMe: false, ts: Date.now(), type: "conversation", text: "STOP" }]);
    a.s.settings.set("sendingDisabled", true);
    await a.tick(400_000);
    expect(a.batches.list()[0]?.status).toBe("PAUSED");
    a.s.settings.set("sendingDisabled", false);
    a.batches.resume(a.id(), "owner");
    await a.drain();
    expect(a.sent().map((m) => m.jid)).toEqual([pn("01"), pn("03")]);

    const b = await setup();
    b.prepare();
    b.s.db.prepare("UPDATE batch_items SET body = 'changed'").run();
    expect(b.batches.confirm(b.id(), 3, "owner").ok).toBe(false);
  });

  it("waits at the hourly limit and never repeats an interrupted send", async () => {
    const a = await setup();
    a.s.settings.set("maxSendsPerHour", 1);
    a.prepare();
    a.batches.confirm(a.id(), 3, "owner");
    await a.drain(3);
    expect(a.sent()).toHaveLength(1);
    expect(a.batches.list()[0]).toMatchObject({ status: "RUNNING", counts: { SENT: 1, PENDING: 2 } });
    a.s.db.prepare("UPDATE batch_items SET status = 'SENDING' WHERE position = 1").run();
    a.batches.recover();
    expect(a.batches.list()[0]?.counts).toMatchObject({ UNKNOWN: 1, PENDING: 1 });
  });

  it("gives the assistant no way to confirm", async () => {
    const t = makeTestApp();
    t.services.directory.upsertContacts([{ jid: pn("01"), phoneJid: pn("01"), name: "Ada Obi" }]);
    const { agent } = await ownerLogin(t);
    const token = await getToken(t, agent, "whatsapp:read whatsapp:send");
    const r = await call(t, token, "prepare_bulk_message", { recipients: ["Ada Obi"], text: "hi", confirmed: true });
    expect(r.structuredContent).toMatchObject({ status: "prepared", total: 1 });
    expect((await call(t, token, "get_batch_status", { batch_id: r.structuredContent.batch_id })).structuredContent.status).toBe("PENDING_CONFIRM");
  });
});
