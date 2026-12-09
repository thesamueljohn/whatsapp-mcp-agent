import { describe, expect, it } from "vitest";
import request from "supertest";
import { randomBytes } from "node:crypto";
import { loadEnv } from "../src/config/env.js";
import { Cipher } from "../src/security/crypto.js";
import { openDb } from "../src/database/db.js";
import { migrate } from "../src/database/migrate.js";
import { makeTestApp } from "./helpers.js";

const key = randomBytes(32).toString("base64");

describe("env", () => {
  it("accepts a valid config", () => {
    const env = loadEnv({ PUBLIC_BASE_URL: "http://localhost:3000/", DATA_ENCRYPTION_KEY: key });
    expect(env.PUBLIC_BASE_URL).toBe("http://localhost:3000");
  });
  it("rejects a short key and non-https production", () => {
    expect(() => loadEnv({ PUBLIC_BASE_URL: "http://x.test", DATA_ENCRYPTION_KEY: "abc" })).toThrow();
    expect(() => loadEnv({ NODE_ENV: "production", PUBLIC_BASE_URL: "http://x.test", DATA_ENCRYPTION_KEY: key })).toThrow(/https/);
  });
});

describe("Cipher", () => {
  const c = new Cipher(key);
  it("round-trips and binds AAD", () => {
    const enc = c.encrypt("secret", "wa_auth:creds");
    expect(enc).not.toContain("secret");
    expect(c.decryptString(enc, "wa_auth:creds")).toBe("secret");
    expect(() => c.decrypt(enc, "other")).toThrow();
  });
  it("detects tampering", () => {
    const parts = c.encrypt("x").split(":");
    parts[3] = Buffer.from("tampered").toString("base64");
    expect(() => c.decrypt(parts.join(":"))).toThrow();
  });
});

describe("database", () => {
  it("migrates idempotently with foreign keys on", () => {
    const db = openDb(":memory:");
    expect(migrate(db)).toEqual(["001_init.sql"]);
    expect(migrate(db)).toEqual([]);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.prepare("SELECT count(*) c FROM sqlite_master WHERE name='wa_auth'").get()).toEqual({ c: 1 });
  });
});

describe("app shell", () => {
  it("serves health, readiness and unauthenticated 401 on /mcp", async () => {
    const { app } = makeTestApp();
    const h = await request(app).get("/healthz").expect(200);
    expect(h.headers["referrer-policy"]).toBe("same-origin"); // not no-referrer: browsers would send Origin: null on form posts
    await request(app).get("/readyz").expect(200);
    await request(app).get("/whatsapp/health").expect(200, /DISCONNECTED/);
    const r = await request(app).post("/mcp").set("Host", "localhost").send({});
    expect(r.status).toBe(401);
    expect(r.headers["www-authenticate"]).toContain("resource_metadata");
  });
});
