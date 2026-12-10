import { linkSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { Outbox } from "../src/media/outbox.js";
import { call, getToken, ownerLogin } from "./flow.js";
import { makeTestApp } from "./helpers.js";

describe("outbox folder", () => {
  it("serves only regular files directly inside it", async () => {
    const root = mkdtempSync(join(tmpdir(), "outbox-"));
    const dir = join(root, "out");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(root, "secret.txt"), "secret");
    writeFileSync(join(dir, "note.txt"), "hello");
    writeFileSync(join(dir, "sub", "deep.txt"), "deep");
    linkSync(join(root, "secret.txt"), join(dir, "linked.txt"));
    const outbox = new Outbox(dir, 10);
    expect((await outbox.list()).map((f) => f.name)).toEqual(["note.txt"]);
    expect((await outbox.read("note.txt")).toString()).toBe("hello");
    for (const name of ["../secret.txt", "..\\secret.txt", join(root, "secret.txt"), "sub/deep.txt", "sub", "linked.txt", ".", "nope.txt"]) {
      await expect(outbox.read(name)).rejects.toThrow();
    }
    writeFileSync(join(dir, "big.txt"), "x".repeat(11));
    await expect(outbox.read("big.txt")).rejects.toMatchObject({ code: "too_large" });
  });
});

describe("files from the assistant", () => {
  it("takes one upload per direct link, without sign-in, and keeps the two link types apart", async () => {
    const t = makeTestApp();
    const { agent } = await ownerLogin(t);
    const token = await getToken(t, agent, "whatsapp:read media:upload");
    const links = (await call(t, token, "create_upload_session", {})).structuredContent as { upload_url: string; direct_upload_url: string };
    const direct = new URL(links.direct_upload_url).pathname;
    const browser = new URL(links.upload_url).pathname;
    const anon = () => request(t.app);
    const send = (path: string) => anon().post(path).set("Host", new URL(links.upload_url).host).attach("file", Buffer.from("a,b\n1,2"), "list.csv");

    // A sign-in link cannot be used without signing in.
    expect((await send(browser.replace("/upload/", "/upload-direct/"))).status).toBe(410);
    const ok = await send(direct);
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ name: "list.csv", mime: "text/csv" });
    expect((await send(direct)).status).toBe(410);

    const made = await call(t, token, "create_text_file", { filename: "meet.ics", content: "BEGIN:VCALENDAR\nEND:VCALENDAR" });
    expect(made.structuredContent).toMatchObject({ name: "meet.ics", mime: "text/calendar" });
  });
});
