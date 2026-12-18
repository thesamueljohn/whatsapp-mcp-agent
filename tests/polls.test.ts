import { createHash, randomBytes } from "node:crypto";
import { aesEncryptGCM, hmacSign, proto } from "baileys";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { Scheduler } from "../src/jobs/scheduler.js";
import { normalizePoll } from "../src/polls/poll.js";
import { PollService } from "../src/polls/service.js";
import { BaileysTransport } from "../src/whatsapp/baileys-transport.js";
import { call, getToken, ownerLogin } from "./flow.js";
import { makeTestApp } from "./helpers.js";

const GROUP = "120363000000000001@g.us";
const ADA = "2348000000002@s.whatsapp.net";
const BOLA = "2348000000003@s.whatsapp.net";
const ME = "2348000000009@s.whatsapp.net";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

async function setup() {
  const t = makeTestApp();
  const s = t.services;
  s.settings.set("requireApproval", false);
  s.directory.upsertContacts([{ jid: ADA, phoneJid: ADA, name: "Ada" }, { jid: BOLA, phoneJid: BOLA, name: "Bola" }]);
  s.directory.upsertChats([{ jid: GROUP, name: "Choir" }]);
  await s.connection.start();
  t.transport.emit({ type: "open" });
  return t;
}

/** Makes a vote the way WhatsApp does, so the real decryption code is exercised. */
function encryptVote(secret: Uint8Array, pollId: string, creator: string, voter: string, options: string[]) {
  const sign = Buffer.concat([Buffer.from(pollId), Buffer.from(creator), Buffer.from(voter), Buffer.from("Poll Vote"), Buffer.from([1])]);
  const key = hmacSign(sign, hmacSign(secret, new Uint8Array(32), "sha256"), "sha256");
  const iv = randomBytes(12);
  const payload = proto.Message.PollVoteMessage.encode({ selectedOptions: options.map((o) => createHash("sha256").update(o).digest()) }).finish();
  return { encPayload: aesEncryptGCM(payload, key, iv, Buffer.from(`${pollId}\u0000${voter}`)), encIv: iv };
}

describe("poll rules", () => {
  it("accepts 2-12 distinct options and trims them", () => {
    expect(normalizePoll({ question: " Coming? ", options: [" Yes ", "No"] })).toEqual({ question: "Coming?", options: ["Yes", "No"], multiple: false });
    for (const bad of [["Yes"], ["Yes", "yes"], ["Yes", ""], Array.from({ length: 13 }, (_, i) => `o${i}`), ["a", "b".repeat(101)]]) {
      expect(normalizePoll({ question: "Q", options: bad })).toHaveProperty("error");
    }
    expect(normalizePoll({ question: "", options: ["a", "b"] })).toHaveProperty("error");
  });
});

describe("sending polls", () => {
  it("sends through the normal draft flow, bound to its content, and rejects mixed content", async () => {
    const t = await setup();
    const { agent } = await ownerLogin(t);
    const token = await getToken(t, agent, "whatsapp:read whatsapp:send");
    const poll = { question: "Service time?", options: ["8am", "10am"], allow_multiple: false };

    expect((await call(t, token, "prepare_message", { recipient: "Choir", text: "hi", poll })).structuredContent.status).toBe("invalid");
    const d = await call(t, token, "prepare_message", { recipient: "Choir", poll });
    expect(d.structuredContent).toMatchObject({ status: "prepared", message_type: "poll" });
    expect(d.structuredContent.preview).toContain("8am");
    const sent = await call(t, token, "send_approved_message", { draft_id: d.structuredContent.draft_id });
    expect(sent.structuredContent.status).toBe("SUBMITTED");
    expect(t.transport.sent.at(-1)).toMatchObject({ jid: GROUP, poll: { question: "Service time?", options: ["8am", "10am"], multiple: false } });
    // Sending twice never sends twice.
    await call(t, token, "send_approved_message", { draft_id: d.structuredContent.draft_id });
    expect(t.transport.sent).toHaveLength(1);

    const polls = (await call(t, token, "list_polls", {})).structuredContent.polls as { id: string; question: string }[];
    expect(polls[0]).toMatchObject({ question: "Service time?" });
    expect(t.services.sentStore.get(polls[0]!.id)).toBeDefined();
  });

  it("changing a poll after preparing it blocks the send", async () => {
    const t = await setup();
    t.services.settings.set("requireApproval", true);
    const p = t.services.messaging.prepare({ recipient: "Choir", poll: { question: "Q?", options: ["a", "b"] } }, "test");
    if (p.status !== "prepared") throw new Error("not prepared");
    t.services.db.prepare("UPDATE drafts SET poll = ? WHERE id = ?").run(JSON.stringify({ question: "Q?", options: ["a", "c"], multiple: false }), p.draft.draftId);
    expect(t.services.messaging.approve(p.draft.draftId, "owner")).toMatchObject({ ok: false });
  });
});

describe("reading votes", () => {
  it("decrypts votes, keeps one per person, lets people change their mind, and summarises", async () => {
    const t = await setup();
    const s = t.services;
    const secret = randomBytes(32);
    const pollId = "POLL1";
    s.sentStore.save(pollId, GROUP, proto.Message.encode({ messageContextInfo: { messageSecret: secret }, pollCreationMessage: { name: "Q", options: [{ optionName: "A" }, { optionName: "B" }] } }).finish());
    const polls = new PollService({ db: s.db, audit: s.audit, sent: s.sentStore, directory: s.directory, transport: new BaileysTransport({ loadAuth: () => { throw new Error("unused"); }, logger: pino({ level: "silent" }), syncHistory: () => false }) });
    polls.register({ id: pollId, chatJid: GROUP, poll: { question: "Which?", options: ["A", "B"], multiple: false } });

    const vote = (voter: string, options: string[], ts: number, creators = [ME]) =>
      polls.handleIncoming([{ id: `v${ts}${voter}`, chatJid: GROUP, fromMe: false, ts, type: "pollUpdateMessage", pollVote: { pollId, enc: encryptVote(secret, pollId, ME, voter, options), creatorJids: creators, voterJids: [voter] } }]);
    vote(ADA, ["A"], 1000);
    vote(BOLA, ["B"], 1000);
    vote(BOLA, ["A"], 2000); // changed mind
    vote(ADA, ["B"], 500); // older than her current vote: ignored
    // WhatsApp may use the other form of our own id; the right one is found.
    vote(ADA, ["A"], 3000, ["999@lid", ME]);

    const r = polls.results(pollId, { names: true })!;
    expect(r.voters).toBe(2);
    expect(r.options).toMatchObject([{ text: "A", votes: 2, voters: ["Ada", "Bola"] }, { text: "B", votes: 0 }]);
    expect(polls.summaryText(pollId)).toBe("Poll results - Which?\nA: 2\nB: 0\n2 people voted.");

    // A vote that cannot be decrypted, or is for an unknown poll, changes nothing.
    polls.handleIncoming([{ id: "x", chatJid: GROUP, fromMe: false, ts: 4000, type: "pollUpdateMessage", pollVote: { pollId, enc: encryptVote(randomBytes(32), pollId, ME, ADA, ["B"]), creatorJids: [ME], voterJids: [ADA] } }]);
    polls.handleIncoming([{ id: "y", chatJid: GROUP, fromMe: false, ts: 4000, type: "pollUpdateMessage", pollVote: { pollId: "nope", enc: encryptVote(secret, "nope", ME, ADA, ["B"]), creatorJids: [ME], voterJids: [ADA] } }]);
    expect(polls.results(pollId)!.options.map((o) => o.votes)).toEqual([2, 0]);
    expect(sha("A")).toHaveLength(64);
  });
});

describe("scheduling polls", () => {
  it("sends a scheduled poll, and posts results from the votes when its time comes", async () => {
    const t = await setup();
    const s = t.services;
    let now = Date.now();
    const scheduler = new Scheduler({ db: s.db, audit: s.audit, settings: s.settings, messaging: s.messaging, mediaStore: s.mediaStore, connection: s.connection, polls: s.polls, now: () => now });
    expect(scheduler.create({ recipient: "Choir", poll: { question: "Q?", options: ["a"] }, sendAt: now + 60_000 }, "test")).toMatchObject({ status: "invalid" });
    const made = scheduler.create({ recipient: "Choir", poll: { question: "Coming?", options: ["Yes", "No"] }, sendAt: now + 60_000 }, "test");
    expect(made).toMatchObject({ status: "scheduled", schedule: { poll: { question: "Coming?" } } });
    now += 61_000;
    await scheduler.tick();
    expect(t.transport.sent.at(-1)).toMatchObject({ jid: GROUP, poll: { question: "Coming?" } });

    const pollId = s.polls.list()[0]!.id;
    s.db.prepare("INSERT INTO poll_votes (poll_id, voter_jid, selected, ts) VALUES (?, ?, ?, ?)").run(pollId, ADA, JSON.stringify([sha("Yes")]), now);
    const later = scheduler.createPollResults({ pollId, sendAt: now + 3_600_000 }, "test");
    expect(later.status).toBe("scheduled");
    now += 3_601_000;
    await scheduler.tick();
    expect(t.transport.sent.at(-1)).toMatchObject({ jid: GROUP, text: "Poll results - Coming?\nYes: 1\nNo: 0\n1 person voted." });
    expect(scheduler.createPollResults({ pollId: "nope", sendAt: now + 1000 }, "test")).toMatchObject({ status: "invalid" });
  });
});
