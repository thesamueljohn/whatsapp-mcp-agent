import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteAuthState } from "../src/whatsapp/auth-store.js";
import { ConnectionManager, NotConnectedError } from "../src/whatsapp/connection.js";
import { ContactsDirectory } from "../src/whatsapp/contacts.js";
import { normalizePhone, e164ToJid } from "../src/whatsapp/phone.js";
import { HistoryStore } from "../src/whatsapp/history.js";
import { SettingsRepo } from "../src/database/settings.js";
import { bindEvents } from "../src/whatsapp/events.js";
import { MockTransport, newCipher, newDb, silent } from "./helpers.js";

describe("auth store", () => {
  it("persists creds and all key types encrypted, across instances", async () => {
    const db = newDb();
    const cipher = newCipher();
    const a = createSqliteAuthState(db, cipher);
    expect(a.hasCreds()).toBe(false);
    await a.saveCreds();
    await a.state.keys.set({
      session: { "x.1": new Uint8Array([1, 2, 3]) },
      "lid-mapping": { "2348031234567": "abc@lid" },
      "device-list": { u: ["0", "1"] },
      tctoken: { t: { token: Buffer.from("tok"), timestamp: "1" } },
    });
    const b = createSqliteAuthState(db, cipher);
    expect(b.hasCreds()).toBe(true);
    expect(b.state.creds.noiseKey.private).toEqual(a.state.creds.noiseKey.private);
    const got = await b.state.keys.get("session", ["x.1"]);
    expect(Array.from(got["x.1"] as Uint8Array)).toEqual([1, 2, 3]);
    expect((await b.state.keys.get("lid-mapping", ["2348031234567"]))["2348031234567"]).toBe("abc@lid");
    expect((await b.state.keys.get("tctoken", ["t"]))["t"]?.token.toString()).toBe("tok");
    const raw = db
      .prepare("SELECT value_enc FROM wa_auth")
      .all()
      .map((r) => (r as { value_enc: string }).value_enc)
      .join("");
    expect(raw).not.toContain("tok");
    await b.state.keys.set({ "lid-mapping": { "2348031234567": null } });
    expect(Object.keys(await b.state.keys.get("lid-mapping", ["2348031234567"]))).toHaveLength(0);
  });

  it("cannot be read with the wrong key", async () => {
    const db = newDb();
    const a = createSqliteAuthState(db, newCipher());
    await a.saveCreds();
    expect(() => createSqliteAuthState(db, newCipher())).toThrow();
  });

  it("clear() removes everything so pairing starts fresh", async () => {
    const db = newDb();
    const a = createSqliteAuthState(db, newCipher());
    await a.saveCreds();
    a.clear();
    expect(a.hasCreds()).toBe(false);
  });
});

describe("connection manager", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const make = (t = new MockTransport()) => ({ t, m: new ConnectionManager(t, silent, { random: () => 1 }) });

  it("goes PAIRING_REQUIRED on qr, then CONNECTED, and hides the QR once connected", async () => {
    const { t, m } = make();
    await m.start();
    t.emit({ type: "qr", qr: "QR-DATA" });
    expect(m.status().state).toBe("PAIRING_REQUIRED");
    expect(m.getQr()).toBe("QR-DATA");
    t.emit({ type: "open", selfJid: "2348000000000@s.whatsapp.net" });
    expect(m.status().state).toBe("CONNECTED");
    expect(m.getQr()).toBeUndefined();
    expect(m.status().lastConnectedAt).not.toBeNull();
  });

  it("reconnects with exponential backoff and keeps a single socket", async () => {
    const { t, m } = make();
    await m.start();
    t.emit({ type: "open" });
    t.emit({ type: "close", reason: "connection_lost" });
    expect(m.status().state).toBe("RECONNECTING");
    await vi.advanceTimersByTimeAsync(999);
    expect(t.starts).toBe(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(t.starts).toBe(2);
    t.emit({ type: "close", reason: "connection_lost" });
    await vi.advanceTimersByTimeAsync(1999);
    expect(t.starts).toBe(2);
    await vi.advanceTimersByTimeAsync(2);
    expect(t.starts).toBe(3);
    expect(t.starts - t.stops).toBe(1);
    t.emit({ type: "open" });
    expect(m.status().reconnectAttempt).toBe(0);
  });

  it("caps backoff delay at the maximum", async () => {
    const { t, m } = make();
    await m.start();
    for (let i = 0; i < 10; i++) {
      t.emit({ type: "close", reason: "connection_lost" });
      await vi.advanceTimersByTimeAsync(60_001);
    }
    const starts = t.starts;
    t.emit({ type: "close", reason: "connection_lost" });
    await vi.advanceTimersByTimeAsync(60_001);
    expect(t.starts).toBe(starts + 1);
  });

  it("does not retry after logout and requires an explicit re-pair", async () => {
    const { t, m } = make();
    await m.start();
    t.emit({ type: "open" });
    t.emit({ type: "close", reason: "logged_out", code: 401 });
    expect(m.status()).toMatchObject({ state: "LOGGED_OUT", pairingRequired: true });
    const starts = t.starts;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.starts).toBe(starts);
    await m.start();
    expect(t.cleared).toBe(1);
    expect(t.starts).toBe(starts + 1);
  });

  it("does not retry when the session is replaced", async () => {
    const { t, m } = make();
    await m.start();
    t.emit({ type: "close", reason: "replaced" });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(m.status().state).toBe("ERROR");
    expect(t.starts).toBe(1);
  });

  it("restarts immediately on restart_required and ignores stale socket events", async () => {
    const { t, m } = make();
    await m.start();
    const stale = t.listener!;
    t.emit({ type: "close", reason: "restart_required" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.starts).toBe(2);
    stale({ type: "open" });
    expect(m.status().state).toBe("CONNECTING");
  });

  it("gives up after repeated unpaired QR cycles", async () => {
    const { t, m } = make();
    await m.start();
    for (let i = 0; i < 10; i++) {
      t.emit({ type: "qr", qr: "q" });
      t.emit({ type: "close", reason: "connection_lost" });
      await vi.advanceTimersByTimeAsync(60_001);
    }
    expect(m.status().state).toBe("DISCONNECTED");
  });

  it("blocks sends unless connected; disconnect stops reconnecting", async () => {
    const { t, m } = make();
    await m.start();
    await expect(m.sendText("x@s.whatsapp.net", "hi")).rejects.toBeInstanceOf(NotConnectedError);
    t.emit({ type: "open" });
    await expect(m.sendText("x@s.whatsapp.net", "hi")).resolves.toMatchObject({ waMessageId: "wa1" });
    await m.disconnect();
    expect(m.status().state).toBe("DISCONNECTED");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.starts).toBe(1);
  });

  it("serialises concurrent operations so only one socket is open", async () => {
    const { t, m } = make();
    await Promise.all([m.start(), m.reconnect(), m.reconnect()]);
    expect(t.starts - t.stops).toBe(1);
  });

  it("schedules a retry when the socket fails to start", async () => {
    const t = new MockTransport();
    t.startError = new Error("boom");
    const m = new ConnectionManager(t, silent, { random: () => 1 });
    await m.start();
    expect(m.status()).toMatchObject({ state: "RECONNECTING", lastError: "boom" });
    t.startError = undefined;
    await vi.advanceTimersByTimeAsync(1001);
    expect(t.starts).toBe(1);
  });
});

describe("phone normalization", () => {
  it.each([
    ["0803 123 4567", "+2348031234567"],
    ["08031234567", "+2348031234567"],
    ["+234 803 123 4567", "+2348031234567"],
    ["2348031234567", "+2348031234567"],
  ])("normalizes %s", (input, out) => expect(normalizePhone(input)).toBe(out));
  it("rejects junk", () => {
    expect(normalizePhone("John")).toBeNull();
    expect(normalizePhone("123")).toBeNull();
  });
  it("builds jids", () => expect(e164ToJid("+2348031234567")).toBe("2348031234567@s.whatsapp.net"));
});

describe("contacts directory", () => {
  const setup = () => {
    const db = newDb();
    const d = new ContactsDirectory(db);
    d.upsertContacts([
      { jid: "2348031111111@s.whatsapp.net", phoneJid: "2348031111111@s.whatsapp.net", name: "John Okafor" },
      { jid: "2348032222222@s.whatsapp.net", phoneJid: "2348032222222@s.whatsapp.net", name: "John Bello" },
      { jid: "2348033333333@s.whatsapp.net", phoneJid: "2348033333333@s.whatsapp.net", name: "Mr. Kunle" },
    ]);
    d.upsertChats([{ jid: "120363@g.us", name: "NACOS Welfare Committee", lastMessageAt: 5 }]);
    return { db, d };
  };

  it("refuses to guess between similar names", () => {
    const r = setup().d.resolve("John");
    expect(r.status).toBe("ambiguous");
    if (r.status === "ambiguous") expect(r.candidates.map((c) => c.name).sort()).toEqual(["John Bello", "John Okafor"]);
  });

  it("resolves unique names, groups, phones and aliases", () => {
    const { d } = setup();
    expect(d.resolve("kunle")).toMatchObject({ status: "resolved", recipient: { name: "Mr. Kunle" } });
    expect(d.resolve("NACOS")).toMatchObject({ status: "resolved", recipient: { isGroup: true, jid: "120363@g.us" } });
    expect(d.resolve("0803 111 1111")).toMatchObject({ status: "resolved", verified: true, recipient: { name: "John Okafor" } });
    expect(d.resolve("08039999999")).toMatchObject({ status: "resolved", verified: false });
    d.setAlias("boss", "2348033333333@s.whatsapp.net");
    expect(d.resolve("boss")).toMatchObject({ status: "resolved", recipient: { name: "Mr. Kunle" } });
    expect(d.resolve("nobody")).toEqual({ status: "none" });
  });

  it("prefers an exact full-name match over partial matches", () => {
    expect(setup().d.resolve("John Bello")).toMatchObject({ status: "resolved", recipient: { name: "John Bello" } });
  });

  it("treats LIKE wildcards literally", () => {
    expect(setup().d.search("%").length).toBe(0);
  });

  it("merges a LID-only contact into its phone contact", () => {
    const { d, db } = setup();
    d.upsertContacts([{ jid: "999@lid", lid: "999@lid", pushName: "Ada" }]);
    d.linkLid("999@lid", "2348034444444@s.whatsapp.net");
    expect(db.prepare("SELECT count(*) c FROM contacts WHERE jid='999@lid'").get()).toEqual({ c: 0 });
    expect(d.resolve("Ada")).toMatchObject({
      status: "resolved",
      recipient: { jid: "2348034444444@s.whatsapp.net", phone: "+2348034444444" },
    });
  });

  it("shows the saved address-book name, not the WhatsApp push name, once known", () => {
    const { d } = setup();
    d.upsertContacts([{ jid: "999@lid", lid: "999@lid", pushName: "NBL 🥹❤️!!!" }]);
    d.upsertContacts([{ jid: "2348034444444@s.whatsapp.net", lid: "999@lid", phoneJid: "2348034444444@s.whatsapp.net", name: "Tolu Brother" }]);
    expect(d.hasSavedNames()).toBe(true);
    const hit = d.search("Tolu")[0];
    expect(hit?.name).toBe("Tolu Brother");
    expect(d.search("NBL")[0]?.name).toBe("Tolu Brother");
  });

  it("finds groups by subject and refuses to guess between similar names", () => {
    const { d } = setup();
    d.upsertChats([
      { jid: "120363000000000001@g.us", name: "Family Gist" },
      { jid: "120363000000000002@g.us", name: "Family Gist 2" },
      { jid: "120363000000000003@g.us", name: "Choir 2026" },
    ]);
    expect(d.resolve("Choir 2026")).toMatchObject({ status: "resolved", recipient: { jid: "120363000000000003@g.us", isGroup: true } });
    expect(d.resolve("Family Gist")).toMatchObject({ status: "resolved", recipient: { jid: "120363000000000001@g.us" } });
    expect(d.resolve("Family")).toMatchObject({ status: "ambiguous" });
  });

  it("lists recent chats newest first", () => {
    const { d } = setup();
    d.upsertChats([{ jid: "2348031111111@s.whatsapp.net", lastMessageAt: 10 }]);
    expect(d.listRecentChats(2).map((c) => c.jid)).toEqual(["2348031111111@s.whatsapp.net", "120363@g.us"]);
  });
});

describe("event binding and history", () => {
  it("stores no message bodies unless history sync is enabled, and encrypts when enabled", () => {
    const db = newDb();
    const settings = new SettingsRepo(db);
    const directory = new ContactsDirectory(db);
    const history = new HistoryStore(db, newCipher());
    const m = new ConnectionManager(new MockTransport(), silent);
    bindEvents(m, { directory, history, settings, logger: silent });
    const msg = { id: "m1", chatJid: "2348031111111@s.whatsapp.net", fromMe: false, ts: 100, type: "conversation", text: "secret plan" };
    m.emit("event", { type: "messages", messages: [msg], history: false });
    expect(history.recent(msg.chatJid)).toHaveLength(0);
    expect(directory.listRecentChats()).toHaveLength(1);
    settings.set("historySyncEnabled", true);
    m.emit("event", { type: "messages", messages: [msg], history: false });
    expect(history.recent(msg.chatJid)[0]?.text).toBe("secret plan");
    expect(JSON.stringify(db.prepare("SELECT body_enc FROM messages").all())).not.toContain("secret");
    expect(history.search({ keyword: "PLAN" })).toHaveLength(1);
    expect(history.purgeOlderThan(200)).toBe(1);
  });
});

describe("composition", () => {
  it("builds services with the real Baileys transport without opening a socket", async () => {
    const { createServices } = await import("../src/services.js");
    const { randomBytes } = await import("node:crypto");
    const { loadEnv } = await import("../src/config/env.js");
    const env = loadEnv({ NODE_ENV: "test", PUBLIC_BASE_URL: "http://localhost", DATA_DIR: "x", DATA_ENCRYPTION_KEY: randomBytes(32).toString("base64"), LOG_LEVEL: "silent" });
    const s = createServices(env, silent, { db: newDb() });
    expect(s.transport.hasSession()).toBe(false);
    expect(s.connection.status().state).toBe("DISCONNECTED");
  });
});
