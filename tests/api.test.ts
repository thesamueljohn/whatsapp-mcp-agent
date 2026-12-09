import request from "supertest";
import { describe, expect, it } from "vitest";
import { JOHN, call, csrfOf, getToken, ownerLogin, rpc } from "./flow.js";
import { makeTestApp } from "./helpers.js";

const H = { Host: "localhost" };

async function setup() {
  const t = makeTestApp();
  const { agent } = await ownerLogin(t);
  const { body } = await agent.get("/api/me").set(H).expect(200);
  const csrf = body.csrf as string;
  const post = (url: string, data: object = {}) => agent.post(url).set(H).set("x-csrf-token", csrf).send(data);
  const patch = (url: string, data: object) => agent.patch(url).set(H).set("x-csrf-token", csrf).send(data);
  const put = (url: string, data: object) => agent.put(url).set(H).set("x-csrf-token", csrf).send(data);
  const del = (url: string) => agent.delete(url).set(H).set("x-csrf-token", csrf);
  const expireFresh = () => t.services.db.prepare("UPDATE owner_sessions SET stepup_until = 0").run();
  return { t, agent, csrf, post, patch, put, del, expireFresh };
}

describe("dashboard API access control", () => {
  it("requires the owner session: anonymous and bearer-token callers get 401 JSON", async () => {
    const { t, agent } = await setup();
    for (const p of ["/api/me", "/api/overview", "/api/settings", "/api/clients", "/api/audit"]) {
      const r = await request(t.app).get(p).set(H);
      expect(r.status, p).toBe(401);
      expect(r.headers["content-type"]).toContain("json");
    }
    const token = await getToken(t, agent, "whatsapp:read whatsapp:send media:upload");
    expect((await request(t.app).get("/api/settings").set(H).set("Authorization", `Bearer ${token}`)).status).toBe(401);
    expect((await request(t.app).post("/api/clients/revoke-all").set(H).set("Authorization", `Bearer ${token}`)).status).toBe(401);
  });

  it("enforces CSRF and same-origin on every write", async () => {
    const { agent, csrf } = await setup();
    await agent.patch("/api/settings").set(H).send({ maxSendsPerHour: 5 }).expect(403);
    await agent.patch("/api/settings").set(H).set("x-csrf-token", "bad").send({ maxSendsPerHour: 5 }).expect(403);
    await agent.patch("/api/settings").set(H).set("x-csrf-token", csrf).set("Origin", "https://evil.example").send({ maxSendsPerHour: 5 }).expect(403);
    await agent.patch("/api/settings").set(H).set("x-csrf-token", csrf).send({ maxSendsPerHour: 5 }).expect(200);
  });

  it("accepts same-origin browser writes (Origin header) and refuses Origin: null", async () => {
    const { agent, csrf } = await setup();
    await agent.patch("/api/settings").set(H).set("x-csrf-token", csrf).set("Origin", "http://localhost:3000").send({ maxSendsPerHour: 6 }).expect(200);
    await agent.patch("/api/settings").set(H).set("x-csrf-token", csrf).set("Origin", "null").send({ maxSendsPerHour: 6 }).expect(403);
  });

  it("overview exposes health but no credentials", async () => {
    const { agent } = await setup();
    const r = await agent.get("/api/overview").set(H).expect(200);
    expect(r.body).toMatchObject({ mcpUrl: "http://localhost:3000/mcp", connection: { state: "DISCONNECTED" }, pendingApprovals: 0 });
    expect(JSON.stringify(r.body)).not.toMatch(/noiseKey|privateKey|creds|secret/i);
  });
});

describe("pairing and connection controls", () => {
  it("shows a QR only while pairing, never afterwards", async () => {
    const { t, agent, post } = await setup();
    expect((await agent.get("/api/whatsapp/qr").set(H)).body.qr).toBeNull();
    await post("/api/whatsapp/start").expect(200);
    t.transport.emit({ type: "qr", qr: "2@FAKE-QR-PAYLOAD" });
    const q = await agent.get("/api/whatsapp/qr").set(H);
    expect(q.body.qr).toMatch(/^data:image\/png;base64,/);
    expect(q.headers["cache-control"]).toContain("no-store");
    t.transport.emit({ type: "open" });
    expect((await agent.get("/api/whatsapp/qr").set(H)).body.qr).toBeNull();
    expect((await agent.get("/api/whatsapp/status").set(H)).body.state).toBe("CONNECTED");
  });

  it("start while connected keeps a single socket", async () => {
    const { t, post } = await setup();
    await post("/api/whatsapp/start");
    t.transport.emit({ type: "open" });
    await post("/api/whatsapp/start");
    await post("/api/whatsapp/reconnect");
    expect(t.transport.starts - t.transport.stops).toBe(1);
  });

  it("pairing code needs a valid number and the pairing state", async () => {
    const { t, post } = await setup();
    await post("/api/whatsapp/pairing-code", { phone: "abc" }).expect(400);
    await post("/api/whatsapp/pairing-code", { phone: "08031234567" }).expect(409); // not pairing yet
    await post("/api/whatsapp/start");
    t.transport.emit({ type: "qr", qr: "x" });
    expect((await post("/api/whatsapp/pairing-code", { phone: "08031234567" }).expect(200)).body.code).toBe("ABCD-1234");
  });

  it("disconnect works; reset (destructive) needs fresh authentication", async () => {
    const { t, post, expireFresh } = await setup();
    await post("/api/whatsapp/start");
    t.transport.emit({ type: "open" });
    expect((await post("/api/whatsapp/disconnect").expect(200)).body.state).toBe("DISCONNECTED");
    expireFresh();
    expect((await post("/api/whatsapp/reset")).status).toBe(401);
    expect(t.transport.cleared).toBe(0);
  });

  it("reset clears the session when freshly authenticated", async () => {
    const { t, post } = await setup();
    await post("/api/whatsapp/reset").expect(200);
    expect(t.transport.cleared).toBe(1);
  });
});

describe("settings", () => {
  it("validates input and rejects unknown keys", async () => {
    const { patch } = await setup();
    await patch("/api/settings", { maxSendsPerHour: 0 }).expect(400);
    await patch("/api/settings", { maxSendsPerHour: 9999 }).expect(400);
    await patch("/api/settings", { defaultRegion: "nigeria" }).expect(400);
    await patch("/api/settings", { adminOverride: true }).expect(400);
    const ok = await patch("/api/settings", { maxSendsPerHour: 7, messageRetentionDays: 14 }).expect(200);
    expect(ok.body).toMatchObject({ maxSendsPerHour: 7, messageRetentionDays: 14 });
  });

  it("kill switch can be engaged without fresh auth but not released", async () => {
    const { t, patch, expireFresh } = await setup();
    expireFresh();
    await patch("/api/settings", { sendingDisabled: true }).expect(200);
    expect(t.services.settings.get("sendingDisabled")).toBe(true);
    expect((await patch("/api/settings", { sendingDisabled: false })).status).toBe(401);
    expect((await patch("/api/settings", { maxSendsPerHour: 100 })).status).toBe(401);
    expect(t.services.settings.get("sendingDisabled")).toBe(true);
  });

  it("disabling history can purge stored messages", async () => {
    const { t, patch } = await setup();
    await patch("/api/settings", { historySyncEnabled: true }).expect(200);
    t.services.history.insert([{ id: "m", chatJid: JOHN, fromMe: false, ts: 1, type: "conversation", text: "hello" }]);
    await patch("/api/settings", { historySyncEnabled: false, purgeHistory: true }).expect(200);
    expect(t.services.history.recent(JOHN)).toHaveLength(0);
  });
});

describe("contacts and aliases", () => {
  it("searches the local directory and manages aliases", async () => {
    const { t, agent, put, del } = await setup();
    t.services.directory.upsertContacts([{ jid: JOHN, phoneJid: JOHN, name: "John Okafor" }]);
    const r = await agent.get("/api/contacts?q=okafor").set(H).expect(200);
    expect(r.body.results[0]).toMatchObject({ name: "John Okafor" });
    expect(r.body.sync.note).toMatch(/not your complete/i);
    await put("/api/aliases", { alias: "boss", jid: JOHN }).expect(200);
    expect((await agent.get("/api/contacts").set(H)).body.aliases).toEqual([{ alias: "boss", jid: JOHN }]);
    await put("/api/aliases", { alias: "", jid: JOHN }).expect(400);
    await put("/api/aliases", { alias: "x", jid: "javascript:alert(1)" }).expect(400);
    await del("/api/aliases/boss").expect(200);
    await del("/api/aliases/boss").expect(404);
  });
});

describe("approvals via the dashboard", () => {
  it("lists pending drafts; approval needs fresh auth; the send then succeeds", async () => {
    const { t, agent, post, expireFresh } = await setup();
    t.services.directory.upsertContacts([{ jid: JOHN, phoneJid: JOHN, name: "John Okafor" }]);
    const token = await getToken(t, agent, "whatsapp:read whatsapp:send");
    await post("/api/whatsapp/start");
    t.transport.emit({ type: "open" });
    const prep = await call(t, token, "prepare_message", { recipient_jid: JOHN, text: "hello there" });
    const id = prep.structuredContent.draft_id as string;
    const list = await agent.get("/api/approvals").set(H).expect(200);
    expect(list.body.pending[0]).toMatchObject({ draftId: id, recipient: { name: "John Okafor" } });
    expireFresh();
    expect((await post(`/api/approvals/${id}/approve`)).status).toBe(401);
    expect((await call(t, token, "send_approved_message", { draft_id: id })).structuredContent.status).toBe("NOT_APPROVED");
    // re-authenticate (new login) then approve
    const { agent: a2 } = { agent };
    void a2;
    t.services.db.prepare("UPDATE owner_sessions SET stepup_until = ?").run(Date.now() + 60_000);
    await post(`/api/approvals/${id}/approve`).expect(200);
    expect((await call(t, token, "send_approved_message", { draft_id: id })).structuredContent.status).toBe("SUBMITTED");
    expect(t.transport.sent).toHaveLength(1);
  });

  it("owner can reject a draft", async () => {
    const { t, agent, post } = await setup();
    const token = await getToken(t, agent, "whatsapp:send");
    const id = (await call(t, token, "prepare_message", { recipient_jid: JOHN, text: "x" })).structuredContent.draft_id as string;
    expect((await post(`/api/approvals/${id}/reject`).expect(200)).body.ok).toBe(true);
    expect((await agent.get("/api/approvals").set(H)).body.pending).toHaveLength(0);
  });
});

describe("authorised clients", () => {
  it("lists clients with scopes and revokes one (its tokens stop working)", async () => {
    const { t, agent, post } = await setup();
    const token = await getToken(t, agent, "whatsapp:read whatsapp:send");
    const clients = (await agent.get("/api/clients").set(H).expect(200)).body.clients;
    expect(clients).toHaveLength(1);
    expect(clients[0]).toMatchObject({ name: "Test Client" });
    expect(clients[0].scopes).toEqual(expect.arrayContaining(["whatsapp:read", "whatsapp:send"]));
    expect((await rpc(t, token, "tools/list")).status).toBe(200);
    await post(`/api/clients/${encodeURIComponent(clients[0].clientId)}/revoke`).expect(200);
    expect((await rpc(t, token, "tools/list")).status).toBe(401);
    expect((await agent.get("/api/clients").set(H)).body.clients).toHaveLength(0);
  });

  it("revoke-all invalidates every token", async () => {
    const { t, agent, post } = await setup();
    const token = await getToken(t, agent, "whatsapp:read");
    await post("/api/clients/revoke-all").expect(200);
    expect((await rpc(t, token, "tools/list")).status).toBe(401);
  });
});

describe("audit log", () => {
  it("records owner actions without secrets", async () => {
    const { agent, patch } = await setup();
    await patch("/api/settings", { maxSendsPerHour: 3 });
    const items = (await agent.get("/api/audit").set(H).expect(200)).body.items as { action: string; detail: string | null }[];
    expect(items.map((i) => i.action)).toContain("settings.change");
    expect(JSON.stringify(items)).not.toMatch(/token|secret|password/i);
  });
});

describe("media list and upload link", () => {
  it("returns the upload limit and creates links", async () => {
    const { agent, post } = await setup();
    expect((await agent.get("/api/media").set(H)).body.maxBytes).toBe(16 * 1_048_576);
    expect((await post("/api/upload-link").expect(200)).body.url).toMatch(/\/upload\//);
    void csrfOf;
  });
});
