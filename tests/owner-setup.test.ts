import { randomBytes } from "node:crypto";
import { generateSync } from "otplib";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { OwnerAuth } from "../src/auth/owner.js";
import { AuditLog } from "../src/database/audit.js";
import { SETUP_TOKEN, makeTestApp, newCipher, newDb } from "./helpers.js";

const H = { Host: "localhost" };
const secretOf = (html: string) => /<pre>([A-Z2-7]+)<\/pre>/.exec(html)![1]!;
const csrfOf = (html: string) => /name="_csrf" value="([^"]+)"/.exec(html)![1]!;

async function startSetup() {
  const t = makeTestApp();
  const agent = request.agent(t.app);
  await agent.post("/setup").type("form").set(H).send({ token: SETUP_TOKEN }).expect(302);
  return { t, agent };
}

describe("TOTP enrolment is retry-safe", () => {
  it("keeps the same secret across reloads", async () => {
    const { agent } = await startSetup();
    const a = secretOf((await agent.get("/setup/totp").set(H).expect(200)).text);
    const b = secretOf((await agent.get("/setup/totp").set(H).expect(200)).text);
    expect(b).toBe(a);
  });

  it("a wrong code shows a clear error and keeps the SAME secret, so the next correct code succeeds", async () => {
    const { agent } = await startSetup();
    const page = await agent.get("/setup/totp").set(H).expect(200);
    const secret = secretOf(page.text);
    const bad = await agent.post("/setup/totp").type("form").set(H).send({ _csrf: csrfOf(page.text), code: "000000" });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain("not correct");
    expect(secretOf(bad.text)).toBe(secret);
    const ok = await agent.post("/setup/totp").type("form").set(H).send({ _csrf: csrfOf(bad.text), code: generateSync({ secret }) });
    expect(ok.status).toBe(302);
    expect(ok.headers.location).toBe("/security");
  });

  it("accepts a code typed with a space (e.g. '123 456')", async () => {
    const { agent } = await startSetup();
    const page = await agent.get("/setup/totp").set(H);
    const code = generateSync({ secret: secretOf(page.text) });
    const r = await agent.post("/setup/totp").type("form").set(H).send({ _csrf: csrfOf(page.text), code: `${code.slice(0, 3)} ${code.slice(3)}` });
    expect(r.status).toBe(302);
  });

  it("failed attempts are audited without secrets", async () => {
    const { t, agent } = await startSetup();
    const page = await agent.get("/setup/totp").set(H);
    await agent.post("/setup/totp").type("form").set(H).send({ _csrf: csrfOf(page.text), code: "111111" });
    const rows = t.services.db.prepare("SELECT action, detail FROM audit_log").all() as { action: string; detail: string | null }[];
    expect(rows.some((r) => r.action === "owner.totp.enrol_bad_code")).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(secretOf(page.text));
  });
});

describe("OwnerAuth pending secret lifetime", () => {
  const make = () => {
    let now = 1_000_000;
    const db = newDb();
    const owner = new OwnerAuth(db, newCipher(), new AuditLog(db), { publicBaseUrl: "http://localhost", setupToken: "x".repeat(30), masterKeyB64: randomBytes(32).toString("base64"), now: () => now });
    return { owner, advance: (ms: number) => (now += ms) };
  };

  it("survives a slow enrolment (20 min) but reports 'expired' after 30+ min, then issues a fresh secret", () => {
    const { owner, advance } = make();
    const raw = owner.beginSetup("x".repeat(30))!;
    const first = owner.beginTotpEnrolment(raw);
    expect(first.created).toBe(true);
    advance(20 * 60_000);
    expect(owner.beginTotpEnrolment(raw)).toMatchObject({ secret: first.secret, created: false });
    advance(31 * 60_000);
    expect(owner.confirmTotpEnrolment(raw, generateSync({ secret: first.secret })).status).toBe("expired");
    const second = owner.beginTotpEnrolment(raw);
    expect(second.created).toBe(true);
    expect(second.secret).not.toBe(first.secret);
  });
});
