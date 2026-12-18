import { describe, expect, it } from "vitest";
import { call, getToken, ownerLogin } from "./flow.js";
import { makeTestApp } from "./helpers.js";
import { createHash } from "node:crypto";

const GROUP = "120363000000000001@g.us";
const ADA = "2348000000002@s.whatsapp.net";

describe("event invitations", () => {
  it("sends the details and a poll, schedules reminders and a head count that is written from the votes", async () => {
    const t = makeTestApp();
    const s = t.services;
    s.settings.set("requireApproval", false);
    s.directory.upsertContacts([{ jid: ADA, phoneJid: ADA, name: "Ada" }]);
    s.directory.upsertChats([{ jid: GROUP, name: "Choir" }]);
    await s.connection.start();
    t.transport.emit({ type: "open" });
    const { agent } = await ownerLogin(t);
    const token = await getToken(t, agent, "whatsapp:read whatsapp:send");

    const startsAt = new Date(Date.now() + 3 * 86_400_000);
    const r = await call(t, token, "create_event", { recipient: "Choir", title: "Harvest rehearsal", starts_at: startsAt.toISOString(), place: "Church hall", timezone: "Africa/Lagos" });
    expect(r.structuredContent.status).toBe("created");
    expect(t.transport.sent).toHaveLength(2);
    expect(t.transport.sent[0]?.text).toContain("Harvest rehearsal");
    expect(t.transport.sent[0]?.text).toContain("Where: Church hall");
    expect(t.transport.sent[1]?.poll).toMatchObject({ question: "Are you coming to Harvest rehearsal?", options: ["Yes", "No", "Maybe"] });
    expect(r.structuredContent.reminders).toHaveLength(2);
    expect(r.structuredContent.results).toMatchObject({ resultsOf: { question: "Are you coming to Harvest rehearsal?" } });

    // The head count is built from the votes when it runs, for a poll that was already sent.
    const pollId = s.polls.list()[0]!.id;
    s.db.prepare("INSERT INTO poll_votes (poll_id, voter_jid, selected, ts) VALUES (?, ?, ?, ?)").run(pollId, ADA, JSON.stringify([createHash("sha256").update("Yes").digest("hex")]), Date.now());
    expect(s.polls.summaryText(r.structuredContent.poll.draftId)).toContain("Yes: 1");
  });

  it("refuses a past start, an unknown chat and anything it cannot send first", async () => {
    const t = makeTestApp();
    const s = t.services;
    s.settings.set("requireApproval", false);
    s.directory.upsertChats([{ jid: GROUP, name: "Choir" }]);
    await s.connection.start();
    t.transport.emit({ type: "open" });
    const { agent } = await ownerLogin(t);
    const token = await getToken(t, agent, "whatsapp:read whatsapp:send");
    expect((await call(t, token, "create_event", { recipient: "Choir", title: "Past", starts_at: new Date(Date.now() - 1000).toISOString() })).structuredContent.status).toBe("invalid");
    expect((await call(t, token, "create_event", { recipient: "Nobody", title: "X", starts_at: new Date(Date.now() + 86_400_000).toISOString() })).structuredContent.status).toBe("not_found");
    t.transport.failSend = new Error("boom");
    const r = await call(t, token, "create_event", { recipient: "Choir", title: "X", starts_at: new Date(Date.now() + 5 * 86_400_000).toISOString() });
    expect(r.structuredContent.status).toBe("stopped");
    expect(s.scheduler.list()).toHaveLength(0); // nothing was scheduled for an event nobody was invited to
  });
});
