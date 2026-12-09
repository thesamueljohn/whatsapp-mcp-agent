import { createHash, randomBytes } from "node:crypto";
import { generateSync } from "otplib";
import request from "supertest";
import { expect } from "vitest";
import { SETUP_TOKEN, makeTestApp } from "./helpers.js";

export const REDIRECT = "http://localhost:8765/callback";
export const JOHN = "2348031111111@s.whatsapp.net";
const b64u = (b: Buffer) => b.toString("base64url");
const path = (loc: string) => { const u = new URL(loc, "http://localhost:3000"); return u.pathname + u.search; };
export const csrfOf = (html: string) => /name="_csrf" value="([^"]+)"/.exec(html)?.[1] ?? /name="csrf" content="([^"]+)"/.exec(html)?.[1] ?? "";

export type T = ReturnType<typeof makeTestApp>;

/** Enrols the owner via the setup flow and returns an authenticated agent (fresh session). */
export async function ownerLogin(t: T) {
  const agent = request.agent(t.app);
  await agent.post("/setup").type("form").send({ token: SETUP_TOKEN }).set("Host", "localhost").expect(302);
  const page = await agent.get("/setup/totp").set("Host", "localhost").expect(200);
  const secret = /<pre>([A-Z2-7]+)<\/pre>/.exec(page.text)![1]!;
  await agent.post("/setup/totp").type("form").set("Host", "localhost").send({ _csrf: csrfOf(page.text), code: generateSync({ secret }) }).expect(302);
  return { agent, secret };
}

/** Runs the full OAuth authorization-code + PKCE flow with a DCR-registered client. */
export async function getToken(t: T, owner: request.Agent, scope: string) {
  const reg = await request(t.app).post("/reg").send({ redirect_uris: [REDIRECT], client_name: "Test Client", token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"], application_type: "native" });
  if (reg.status !== 201) throw new Error("DCR " + reg.status + " " + reg.text);
  const clientId = reg.body.client_id as string;
  const verifier = b64u(randomBytes(32));
  const challenge = b64u(createHash("sha256").update(verifier).digest());
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: "code", scope, state: "xyz", code_challenge: challenge, code_challenge_method: "S256", resource: t.services.mcpUrl });
  let r = await owner.get(`/auth?${q}`).set("Host", "localhost");
  for (let i = 0; i < 8 && r.status >= 300 && r.status < 400; i++) {
    const loc = r.headers.location!;
    if (loc.startsWith(REDIRECT)) {
      const code = new URL(loc).searchParams.get("code")!;
      expect(new URL(loc).searchParams.get("state")).toBe("xyz");
      const tok = await request(t.app).post("/token").type("form").send({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: t.services.mcpUrl });
      expect(tok.status).toBe(200);
      return tok.body.access_token as string;
    }
    r = await owner.get(path(loc)).set("Host", "localhost");
    if (r.status === 200 && r.text.includes("Authorise an AI client")) {
      expect(r.text).toContain("Test Client");
      const uid = /\/interaction\/([^/"]+)\/confirm/.exec(r.text)![1];
      r = await owner.post(`/interaction/${uid}/confirm`).type("form").set("Host", "localhost").send({ _csrf: csrfOf(r.text) });
    }
  }
  throw new Error(`OAuth flow did not complete: ${r.status} ${r.text.slice(0, 300)}`);
}

export async function rpc(t: T, token: string | undefined, method: string, params?: object) {
  const req = request(t.app).post("/mcp").set("Host", "localhost").set("Content-Type", "application/json").set("Accept", "application/json, text/event-stream");
  if (token) req.set("Authorization", `Bearer ${token}`);
  const res = await req.send({ jsonrpc: "2.0", id: 1, method, params });
  let body = res.body;
  if (res.headers["content-type"]?.includes("event-stream")) body = JSON.parse(/data: (.*)/.exec(res.text)![1]!);
  return { status: res.status, body, headers: res.headers };
}
export const call = async (t: T, token: string, name: string, args: object) => {
  const r = await rpc(t, token, "tools/call", { name, arguments: args });
  expect(r.status).toBe(200);
  return r.body.result;
};

