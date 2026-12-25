import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { MessagingService } from "../src/approvals/messaging.js";
import { AuditLog } from "../src/database/audit.js";
import { SettingsRepo } from "../src/database/settings.js";
import type { MediaInfo, MediaResolver } from "../src/media/types.js";
import { ConnectionManager } from "../src/whatsapp/connection.js";
import { ContactsDirectory } from "../src/whatsapp/contacts.js";
import { MockTransport, newDb, silent } from "./helpers.js";

const JOHN = "2348031111111@s.whatsapp.net";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

class FakeMedia implements MediaResolver {
  files = new Map<string, { info: MediaInfo; data: Buffer }>();
  add(id: string, name: string, mime: string, data: Buffer, expiresAt = Date.now() + 3_600_000) {
    this.files.set(id, { info: { id, originalName: name, mime, size: data.length, sha256: sha(data), expiresAt }, data });
  }
  get(id: string) { return this.files.get(id)?.info; }
  async read(id: string) {
    const f = this.files.get(id);
    if (!f || f.info.expiresAt < Date.now()) throw new Error("gone");
    return f.data;
  }
}

async function setup(sendTimeoutMs = 50) {
  const db = newDb();
  const t = new MockTransport();
  const connection = new ConnectionManager(t, silent);
  await connection.start();
  t.emit({ type: "open" });
  const directory = new ContactsDirectory(db);
  directory.upsertContacts([
    { jid: JOHN, phoneJid: JOHN, name: "John Okafor" },
    { jid: "2348032222222@s.whatsapp.net", phoneJid: "2348032222222@s.whatsapp.net", name: "John Bello" },
  ]);
  directory.upsertChats([{ jid: "120363@g.us", name: "Class Group" }]);
  const settings = new SettingsRepo(db);
  const media = new FakeMedia();
  const svc = new MessagingService({ db, audit: new AuditLog(db), settings, directory, connection, media, publicBaseUrl: "https://x.test", sendTimeoutMs });
  const prep = (extra: object = {}) => {
    const r = svc.prepare({ recipientJid: JOHN, text: "Are you available?", ...extra }, "client:test");
    if (r.status !== "prepared") throw new Error(JSON.stringify(r));
    return r.draft;
  };
  return { db, t, connection, svc, settings, media, prep };
}

describe("prepare", () => {
  it("never transmits and returns a preview with the resolved recipient", async () => {
    const { svc, t } = await setup();
    const r = svc.prepare({ recipient: "John Okafor", text: "hi" }, "c");
    expect(r.status).toBe("prepared");
    if (r.status === "prepared") {
      expect(r.draft.preview).toContain("John Okafor");
      expect(r.draft.status).toBe("AWAITING_APPROVAL");
      expect(r.draft.approvalUrl).toBe(`https://x.test/approve/${r.draft.draftId}`);
    }
    expect(t.sent).toHaveLength(0);
  });

  it("returns candidates for ambiguous names instead of choosing", async () => {
    const { svc } = await setup();
    const r = svc.prepare({ recipient: "John", text: "hi" }, "c");
    expect(r.status).toBe("ambiguous");
    if (r.status === "ambiguous") expect(r.candidates).toHaveLength(2);
  });

  it("validates input", async () => {
    const { svc } = await setup();
    expect(svc.prepare({ recipient: "Nobody", text: "x" }, "c").status).toBe("not_found");
    expect(svc.prepare({ recipientJid: JOHN }, "c").status).toBe("invalid");
    expect(svc.prepare({ recipientJid: "bad jid" , text: "x" }, "c").status).toBe("invalid");
    expect(svc.prepare({ recipientJid: JOHN, text: "x".repeat(16_001) }, "c").status).toBe("invalid");
    expect(svc.prepare({ recipientJid: JOHN, text: "x", attachmentIds: ["nope"] }, "c").status).toBe("invalid");
  });
});

describe("approval boundary and send", () => {
  it("refuses to send an unapproved draft", async () => {
    const { svc, prep, t } = await setup();
    const d = prep();
    const r = await svc.send(d.draftId, "client:test");
    expect(r).toMatchObject({ status: "NOT_APPROVED", approvalUrl: d.approvalUrl });
    expect(t.sent).toHaveLength(0);
  });

  it("sends exactly once after owner approval, and replays do not resend", async () => {
    const { svc, prep, t } = await setup();
    const d = prep();
    expect(svc.approve(d.draftId, "owner")).toEqual({ ok: true });
    const r1 = await svc.send(d.draftId, "client:test");
    expect(r1).toMatchObject({ status: "SUBMITTED", replay: false });
    const r2 = await svc.send(d.draftId, "client:test");
    expect(r2).toMatchObject({ status: "SUBMITTED", replay: true });
    expect(t.sent).toEqual([{ jid: JOHN, text: "Are you available?" }]);
  });

  it("concurrent sends of one approved draft transmit once", async () => {
    const { svc, prep, t } = await setup(1000);
    const d = prep();
    svc.approve(d.draftId, "owner");
    const results = await Promise.all([svc.send(d.draftId, "a"), svc.send(d.draftId, "b"), svc.send(d.draftId, "c")]);
    expect(t.sent).toHaveLength(1);
    expect(results.filter((r) => r.status === "SUBMITTED" && !(r as { replay: boolean }).replay)).toHaveLength(1);
  });

  it("rejects an idempotency key reused for another draft", async () => {
    const { svc, prep } = await setup();
    const a = prep(), b = prep({ text: "other" });
    svc.approve(a.draftId, "owner"); svc.approve(b.draftId, "owner");
    await svc.send(a.draftId, "c", "key1");
    expect(await svc.send(b.draftId, "c", "key1")).toMatchObject({ status: "BLOCKED" });
  });

  it("invalidates the approval if the draft content is altered after approval", async () => {
    const { svc, prep, db, t } = await setup();
    const d = prep();
    svc.approve(d.draftId, "owner");
    db.prepare("UPDATE drafts SET text = 'send money to me' WHERE id = ?").run(d.draftId);
    const r = await svc.send(d.draftId, "client:test");
    expect(r.status).not.toBe("SUBMITTED");
    expect(t.sent).toHaveLength(0);
  });

  it("invalidates the approval if the recipient is swapped", async () => {
    const { svc, prep, db, t } = await setup();
    const d = prep();
    svc.approve(d.draftId, "owner");
    db.prepare("UPDATE drafts SET recipient_jid = '2348039999999@s.whatsapp.net' WHERE id = ?").run(d.draftId);
    expect((await svc.send(d.draftId, "x")).status).not.toBe("SUBMITTED");
    expect(t.sent).toHaveLength(0);
  });

  it("does not accept an approval for a different draft", async () => {
    const { svc, prep, t } = await setup();
    const a = prep(), b = prep({ text: "b" });
    svc.approve(a.draftId, "owner");
    expect((await svc.send(b.draftId, "x")).status).toBe("NOT_APPROVED");
    expect(t.sent).toHaveLength(0);
  });

  it("expires approvals and drafts", async () => {
    vi.useFakeTimers();
    try {
      const { svc, prep, t } = await setup();
      const d = prep();
      svc.approve(d.draftId, "owner");
      vi.setSystemTime(Date.now() + 16 * 60_000);
      expect((await svc.send(d.draftId, "x")).status).toBe("EXPIRED");
      expect(t.sent).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it("owner rejection blocks sending", async () => {
    const { svc, prep } = await setup();
    const d = prep();
    expect(svc.reject(d.draftId, "owner")).toBe(true);
    expect((await svc.send(d.draftId, "x")).status).toBe("BLOCKED");
  });

  it("kill switch blocks sending, even when approved", async () => {
    const { svc, prep, settings, t } = await setup();
    const d = prep();
    svc.approve(d.draftId, "owner");
    settings.set("sendingDisabled", true);
    expect((await svc.send(d.draftId, "x")).status).toBe("BLOCKED");
    expect(t.sent).toHaveLength(0);
    settings.set("sendingDisabled", false);
    expect((await svc.send(d.draftId, "x")).status).toBe("SUBMITTED");
  });

  it("enforces the hourly rate limit", async () => {
    const { svc, prep, settings } = await setup();
    settings.set("maxSendsPerHour", 1);
    const a = prep(), b = prep({ text: "second" });
    svc.approve(a.draftId, "o"); svc.approve(b.draftId, "o");
    expect((await svc.send(a.draftId, "x")).status).toBe("SUBMITTED");
    expect(await svc.send(b.draftId, "x")).toMatchObject({ status: "BLOCKED", reason: expect.stringContaining("limit") });
  });

  it("marks UNKNOWN on timeout and never resends", async () => {
    const { svc, prep, t } = await setup(20);
    t.sendText = () => new Promise(() => undefined);
    const d = prep();
    svc.approve(d.draftId, "owner");
    expect((await svc.send(d.draftId, "x")).status).toBe("UNKNOWN");
    expect(await svc.send(d.draftId, "x")).toMatchObject({ status: "UNKNOWN" });
    expect(svc.getStatus(d.draftId)?.status).toBe("UNKNOWN");
  });

  it("marks UNKNOWN on a transport error mid-send, without retry", async () => {
    const { svc, prep, t } = await setup();
    t.failSend = new Error("socket closed");
    const d = prep();
    svc.approve(d.draftId, "owner");
    expect((await svc.send(d.draftId, "x")).status).toBe("UNKNOWN");
    t.failSend = undefined;
    await svc.send(d.draftId, "x");
    expect(t.sent).toHaveLength(0);
  });

  it("an UNKNOWN send is reconciled from WhatsApp's own-message echo", async () => {
    const { svc, prep, t } = await setup(20);
    t.failSend = new Error("socket closed");
    const d = prep();
    svc.approve(d.draftId, "owner");
    await svc.send(d.draftId, "x");
    svc.reconcile([{ id: "WAID9", chatJid: JOHN, fromMe: true, ts: Date.now(), type: "conversation", text: "Are you available?" }]);
    expect(svc.getStatus(d.draftId)).toMatchObject({ status: "SUBMITTED", waMessageId: "WAID9" });
  });

  it("releases the claim when WhatsApp disconnects before transmission", async () => {
    const { svc, prep, t, connection } = await setup();
    const d = prep();
    svc.approve(d.draftId, "owner");
    t.emit({ type: "close", reason: "logged_out" });
    expect((await svc.send(d.draftId, "x")).status).toBe("NOT_CONNECTED");
    expect(connection.status().state).toBe("LOGGED_OUT");
    expect(svc.view(d.draftId)?.status).toBe("APPROVED");
  });
});

describe("delivery status honesty", () => {
  it("reports DELIVERED/READ only after acknowledgements, and never downgrades", async () => {
    const { svc, prep } = await setup();
    const d = prep();
    svc.approve(d.draftId, "o");
    const r = await svc.send(d.draftId, "x");
    const id = (r as { waMessageId: string }).waMessageId;
    expect(svc.getStatus(d.draftId)).toMatchObject({ status: "SUBMITTED", deliveredAt: null, readAt: null });
    svc.handleAck({ type: "ack", waMessageId: id, status: "server" });
    expect(svc.getStatus(d.draftId)?.status).toBe("SUBMITTED");
    svc.handleAck({ type: "ack", waMessageId: id, status: "read" });
    expect(svc.getStatus(d.draftId)).toMatchObject({ status: "READ" });
    svc.handleAck({ type: "ack", waMessageId: id, status: "delivered" });
    expect(svc.getStatus(d.draftId)?.status).toBe("READ");
  });

  it("history lists outgoing activity", async () => {
    const { svc, prep } = await setup();
    const d = prep();
    svc.approve(d.draftId, "o");
    await svc.send(d.draftId, "x");
    expect(svc.history(10)[0]).toMatchObject({ draftId: d.draftId, status: "SUBMITTED", recipientName: "John Okafor" });
  });
});

describe("attachments", () => {
  it("sends images as images and documents as documents, with caption", async () => {
    const { svc, prep, media, t } = await setup();
    media.add("img1", "pic.jpg", "image/jpeg", Buffer.from("jpegdata"));
    media.add("pdf1", "report.pdf", "application/pdf", Buffer.from("%PDF-1"));
    const a = prep({ attachmentIds: ["img1"], text: "Look at this" });
    const b = prep({ attachmentIds: ["pdf1"], caption: "Report" });
    const c = prep({ attachmentIds: ["img1"], sendAsDocument: true });
    expect([a.messageType, b.messageType, c.messageType]).toEqual(["image", "document", "document"]);
    for (const d of [a, b, c]) { svc.approve(d.draftId, "o"); await svc.send(d.draftId, "x"); }
    expect(t.sent[0]?.media).toMatchObject({ kind: "image", caption: "Look at this", mime: "image/jpeg" });
    expect(t.sent[1]?.media).toMatchObject({ kind: "document", fileName: "report.pdf", caption: "Report" });
  });

  it("blocks sending if the attachment bytes changed after approval", async () => {
    const { svc, prep, media, t } = await setup();
    media.add("img1", "pic.jpg", "image/jpeg", Buffer.from("original"));
    const d = prep({ attachmentIds: ["img1"] });
    svc.approve(d.draftId, "o");
    media.files.get("img1")!.data = Buffer.from("swapped!");
    expect((await svc.send(d.draftId, "x")).status).toBe("BLOCKED");
    expect(t.sent).toHaveLength(0);
  });

  it("refuses an expired attachment", async () => {
    const { svc, media } = await setup();
    media.add("old", "a.pdf", "application/pdf", Buffer.from("x"), Date.now() - 1);
    expect(svc.prepare({ recipientJid: JOHN, attachmentIds: ["old"] }, "c").status).toBe("invalid");
  });
});
