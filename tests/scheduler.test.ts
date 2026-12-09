import { describe, expect, it } from "vitest";
import { GRACE_MS, Scheduler } from "../src/jobs/scheduler.js";
import { JOHN, call, getToken, ownerLogin } from "./flow.js";
import { makeTestApp } from "./helpers.js";

const HOUR = 3_600_000;

async function setup(requireApproval = false) {
  const t = makeTestApp();
  const s = t.services;
  s.settings.set("requireApproval", requireApproval);
  s.directory.upsertChats([{ jid: "120363000000000001@g.us", name: "Choir" }]);
  await s.connection.start();
  t.transport.emit({ type: "open" });
  let now = Date.now();
  const scheduler = new Scheduler({ db: s.db, audit: s.audit, settings: s.settings, messaging: s.messaging, mediaStore: s.mediaStore, connection: s.connection, now: () => now });
  const create = (extra: object = {}) => scheduler.create({ recipient: "Choir", text: "Rehearsal at 5", sendAt: now + HOUR, ...extra }, "test");
  return { t, s, scheduler, create, advance: (ms: number) => (now += ms), sent: () => t.transport.sent };
}

describe("scheduled messages", () => {
  it("sends to a group at the due time, exactly once", async () => {
    const { scheduler, create, advance, sent } = await setup();
    expect(create()).toMatchObject({ status: "scheduled", schedule: { status: "SCHEDULED", recipient: { name: "Choir", isGroup: true } } });
    await scheduler.tick();
    expect(sent()).toHaveLength(0);
    advance(HOUR + 1000);
    await scheduler.tick();
    await scheduler.tick();
    expect(sent()).toEqual([{ jid: "120363000000000001@g.us", text: "Rehearsal at 5" }]);
    expect(scheduler.list()[0]).toMatchObject({ status: "DONE", lastResult: "sent" });
  });

  it("repeats daily and moves to the next slot", async () => {
    const { scheduler, create, advance, sent } = await setup();
    create({ repeat: "daily" });
    advance(HOUR + 1000);
    await scheduler.tick();
    advance(24 * HOUR);
    await scheduler.tick();
    expect(sent()).toHaveLength(2);
    expect(scheduler.list()[0]?.status).toBe("SCHEDULED");
  });

  it("does not send late: past the grace window it is missed", async () => {
    const { scheduler, create, advance, sent } = await setup();
    create();
    advance(HOUR + GRACE_MS + 1000);
    await scheduler.tick();
    expect(sent()).toHaveLength(0);
    expect(scheduler.list()[0]?.status).toBe("MISSED");
  });

  it("honours approval, cancel, kill switch and tampering", async () => {
    const a = await setup(true);
    const r = a.create();
    expect(r).toMatchObject({ schedule: { status: "PENDING_APPROVAL" } });
    a.advance(HOUR + 1000);
    await a.scheduler.tick();
    expect(a.sent()).toHaveLength(0);
    expect(a.scheduler.approve(a.scheduler.list()[0]!.id, "owner")).toBe(true);
    await a.scheduler.tick();
    expect(a.sent()).toHaveLength(1);

    const b = await setup();
    b.create();
    expect(b.scheduler.cancel(b.scheduler.list()[0]!.id, "owner")).toBe(true);
    b.create();
    b.s.settings.set("sendingDisabled", true);
    b.advance(HOUR + 1000);
    await b.scheduler.tick();
    b.s.settings.set("sendingDisabled", false);
    await b.scheduler.tick();
    expect(b.sent()).toHaveLength(0);

    const c = await setup();
    c.create();
    c.s.db.prepare("UPDATE scheduled_sends SET text = 'changed'").run();
    c.advance(HOUR + 1000);
    await c.scheduler.tick();
    expect(c.sent()).toHaveLength(0);
    expect(c.scheduler.list()[0]?.status).toBe("FAILED");
  });

  it("never repeats a run interrupted by a restart", async () => {
    const { s, scheduler, create, advance, sent } = await setup();
    create();
    s.db.prepare("UPDATE scheduled_sends SET status = 'RUNNING'").run();
    scheduler.recover();
    advance(HOUR + 1000);
    await scheduler.tick();
    expect(sent()).toHaveLength(0);
    expect(scheduler.list()[0]?.status).toBe("UNKNOWN");
  });

  it("is available to the assistant over MCP, requiring a timezone", async () => {
    const t = makeTestApp();
    t.services.directory.upsertContacts([{ jid: JOHN, phoneJid: JOHN, name: "John Okafor" }]);
    const { agent } = await ownerLogin(t);
    const token = await getToken(t, agent, "whatsapp:read whatsapp:send");
    const ok = await call(t, token, "schedule_message", { recipient_jid: JOHN, text: "hi", send_at: new Date(Date.now() + HOUR).toISOString() });
    expect(ok.structuredContent).toMatchObject({ status: "scheduled", needs_owner_approval: true });
    const bad = await call(t, token, "schedule_message", { recipient_jid: JOHN, text: "hi", send_at: "2027-01-01T07:00:00" });
    expect(bad?.structuredContent?.status).not.toBe("scheduled");
    expect((await call(t, token, "list_scheduled_messages", {})).structuredContent.items).toHaveLength(1);
  });
});
