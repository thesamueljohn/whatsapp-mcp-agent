import { EventEmitter } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { safeFetch } from "../src/media/fetch-url.js";
import { MediaStore } from "../src/media/store.js";
import { MediaError, safeFilename, sniff } from "../src/media/validate.js";
import { SsrfError, assertSafeUrl, guardedLookup, isBlockedIp } from "../src/security/ssrf.js";
import { JOHN, call, csrfOf, getToken, ownerLogin } from "./flow.js";
import { makeTestApp, newCipher, newDb } from "./helpers.js";

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("JFIF-image-bytes")]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-bytes")]);
const PDF = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF");

describe("file validation", () => {
  it("identifies allowed types by content, ignoring declared name", () => {
    expect(sniff(JPEG, "x.txt")).toMatchObject({ mime: "image/jpeg", kind: "image" });
    expect(sniff(PNG, "x.pdf")).toMatchObject({ mime: "image/png" });
    expect(sniff(PDF, "evil.exe")).toMatchObject({ mime: "application/pdf", kind: "document" });
    expect(sniff(Buffer.from("name,age\nada,30\n"), "t.csv")).toMatchObject({ mime: "text/csv" });
    const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from("[Content_Types].xml word/document.xml")]);
    expect(sniff(docx, "a.docx").mime).toContain("wordprocessingml");
  });

  it("rejects SVG, HTML, scripts, executables, arbitrary zips, empty and binary 'text'", () => {
    for (const [name, data] of [
      ["a.png", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
      ["a.jpg", Buffer.from("<html><script>alert(1)</script></html>")],
      ["a.exe", Buffer.concat([Buffer.from("MZ"), Buffer.alloc(64)])],
      ["a.zip", Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from("random.txt")])],
      ["a.txt", Buffer.from([0x00, 0x01, 0x02])],
      ["a.sh", Buffer.from("#!/bin/sh\nrm -rf /")],
    ] as [string, Buffer][]) expect(() => sniff(data, name), name).toThrow(MediaError);
    expect(() => sniff(Buffer.alloc(0), "a.png")).toThrow(/empty/i);
  });

  it("sanitises display filenames and forces the extension to match the real type", () => {
    expect(safeFilename("../../etc/passwd.png", "pdf")).toBe("passwd.pdf");
    expect(safeFilename("C:\\Windows\\sys.dll", "pdf")).toBe("sys.pdf");
    expect(safeFilename("rep\u202Egnp.exe", "pdf")).toBe("repgnp.pdf");
    expect(safeFilename("", "png")).toBe("file.png");
    expect(safeFilename("..hidden", "png")).toBe("file.png");
    expect(safeFilename("...x.y", "png")).toBe("x.png");
    expect(safeFilename("a".repeat(500), "png").length).toBeLessThanOrEqual(84);
  });
});

describe("media store", () => {
  const make = (maxBytes = 1024, ttl = 3_600_000) => {
    const dir = mkdtempSync(join(tmpdir(), "wa-media-"));
    return { dir, store: new MediaStore(newDb(), newCipher(), dir, { maxBytes, ttlMs: () => ttl }) };
  };

  it("stores encrypted at rest, round-trips, and never uses the user filename in the path", async () => {
    const { dir, store } = make();
    const m = await store.save(JPEG, "../../../evil.jpg", "upload");
    const onDisk = readFileSync(join(dir, "media", `${m.id}.bin`));
    expect(onDisk.includes(Buffer.from("JFIF-image-bytes"))).toBe(false);
    expect((await store.read(m.id)).equals(JPEG)).toBe(true);
    expect(m.originalName).toBe("evil.jpg");
    expect(m).toMatchObject({ mime: "image/jpeg", kind: "image" });
  });

  it("refuses oversize files, unknown ids and path traversal ids", async () => {
    const { store } = make(10);
    await expect(store.save(JPEG, "a.jpg", "upload")).rejects.toMatchObject({ code: "too_large" });
    expect(store.get("../../etc/passwd")).toBeUndefined();
    await expect(store.read("../../etc/passwd")).rejects.toBeInstanceOf(MediaError);
    expect(store.delete("../../x")).toBe(false);
  });

  it("detects tampering with the stored file", async () => {
    const { dir, store } = make();
    const m = await store.save(JPEG, "a.jpg", "upload");
    writeFileSync(join(dir, "media", `${m.id}.bin`), "v1:AAAA:AAAA:AAAA");
    await expect(store.read(m.id)).rejects.toThrow();
  });

  it("expires media: unreadable immediately, files and rows deleted by cleanup", async () => {
    const { dir, store } = make(1024, -1);
    const m = await store.save(JPEG, "a.jpg", "upload");
    await expect(store.read(m.id)).rejects.toMatchObject({ code: "expired" });
    expect(store.list()).toHaveLength(0);
    expect(store.cleanupExpired()).toBe(1);
    expect(existsSync(join(dir, "media", `${m.id}.bin`))).toBe(false);
    expect(store.get(m.id)).toBeUndefined();
  });
});

describe("SSRF protection", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.100.100.200", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "198.18.0.1", "::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "::ffff:127.0.0.1",
    "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "2002:7f00:1::", "ff02::1", "not-an-ip",
  ])("blocks %s", (ip) => expect(isBlockedIp(ip)).toBe(true));
  it.each(["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("allows %s", (ip) => expect(isBlockedIp(ip)).toBe(false));

  it("rejects unsafe URLs before any DNS", () => {
    for (const u of ["http://example.com/a", "ftp://example.com/a", "https://user:pw@example.com/a", "https://example.com:8443/a", "https://localhost/a", "https://x.localhost/a", "https://127.0.0.1/a", "https://[::1]/a", "https://169.254.169.254/latest", "https://2130706433/a", "https://0x7f000001/a", "https://metadata.internal/a", "not a url"])
      expect(() => assertSafeUrl(u), u).toThrow(SsrfError);
    expect(assertSafeUrl("https://example.com/file.pdf").hostname).toBe("example.com");
  });

  const lookup = (addrs: string[]) => new Promise<unknown>((resolve) => guardedLookup(async () => addrs.map((a) => ({ address: a, family: a.includes(":") ? 6 : 4 })))("h.example", { all: true }, (e, a) => resolve(e ?? a)));
  it("refuses hosts resolving to private addresses, including mixed answers", async () => {
    expect(await lookup(["10.0.0.5"])).toBeInstanceOf(Error);
    expect(await lookup(["8.8.8.8", "169.254.169.254"])).toBeInstanceOf(Error);
    expect(await lookup([])).toBeInstanceOf(Error);
    expect(await lookup(["8.8.8.8"])).toEqual([{ address: "8.8.8.8", family: 4 }]);
  });

  it("re-validates on every lookup, so DNS rebinding between calls is caught", async () => {
    let n = 0;
    const l = guardedLookup(async () => [{ address: n++ === 0 ? "8.8.8.8" : "127.0.0.1", family: 4 }]);
    const run = () => new Promise<unknown>((r) => l("rebind.example", {}, (e, a) => r(e ?? a)));
    expect(await run()).toBe("8.8.8.8");
    expect(await run()).toBeInstanceOf(Error);
  });
});

/** Fake https.request that, like a real socket, calls the supplied `lookup` first. */
function fakeRequest(routes: Record<string, { status: number; headers?: Record<string, string>; body?: Buffer | (() => PassThrough) }>, hostAddr: Record<string, string> = {}) {
  return ((url: URL, opts: { lookup: (h: string, o: object, cb: (e: Error | null, a?: string) => void) => void }, cb: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: (e?: Error) => void };
    req.destroy = (e) => { if (e) req.emit("error", e); req.emit("close"); };
    req.end = () => {
      opts.lookup(url.hostname, {}, (err) => {
        if (err) return void req.emit("error", err);
        const route = routes[url.toString()];
        if (!route) return void req.emit("error", new Error("ECONNREFUSED"));
        const res = route.body && typeof route.body === "function" ? route.body() : new PassThrough();
        Object.assign(res, { statusCode: route.status, headers: route.headers ?? {} });
        cb(res);
        if (route.body instanceof Buffer) { (res as PassThrough).end(route.body); }
      });
    };
    void hostAddr;
    return req;
  }) as never;
}
const publicResolver = async () => [{ address: "93.184.216.34", family: 4 }];

describe("safeFetch", () => {
  it("downloads a public file and derives a filename", async () => {
    const request = fakeRequest({ "https://example.com/files/report.pdf": { status: 200, body: PDF, headers: { "content-type": "application/pdf" } } });
    const f = await safeFetch("https://example.com/files/report.pdf", { maxBytes: 1000, request, resolver: publicResolver });
    expect(f.filename).toBe("report.pdf");
    expect(f.data.equals(PDF)).toBe(true);
  });

  it("refuses a public hostname that resolves to a private address", async () => {
    const request = fakeRequest({ "https://evil.example/a.pdf": { status: 200, body: PDF } });
    await expect(safeFetch("https://evil.example/a.pdf", { maxBytes: 1000, request, resolver: async () => [{ address: "169.254.169.254", family: 4 }] })).rejects.toBeInstanceOf(SsrfError);
  });

  it("refuses redirects to private, non-https or credentialed targets", async () => {
    for (const target of ["https://169.254.169.254/latest/meta-data", "http://example.com/x", "https://localhost/x", "https://u:p@example.com/x", "https://example.com:22/x"]) {
      const request = fakeRequest({ "https://example.com/start": { status: 302, headers: { location: target } } });
      await expect(safeFetch("https://example.com/start", { maxBytes: 1000, request, resolver: publicResolver }), target).rejects.toThrow(/Redirect refused/);
    }
  });

  it("follows a bounded number of safe redirects", async () => {
    const request = fakeRequest({
      "https://example.com/a": { status: 301, headers: { location: "/b" } },
      "https://example.com/b": { status: 200, body: PDF },
    });
    expect((await safeFetch("https://example.com/a", { maxBytes: 1000, request, resolver: publicResolver })).data.equals(PDF)).toBe(true);
    const loop = fakeRequest({ "https://example.com/l": { status: 302, headers: { location: "/l" } } });
    await expect(safeFetch("https://example.com/l", { maxBytes: 1000, request: loop, resolver: publicResolver, maxRedirects: 3 })).rejects.toThrow(/Too many redirects/);
  });

  it("enforces size limits (declared and streamed) and rejects HTTP errors", async () => {
    const declared = fakeRequest({ "https://example.com/big": { status: 200, headers: { "content-length": "999999" }, body: Buffer.alloc(1) } });
    await expect(safeFetch("https://example.com/big", { maxBytes: 100, request: declared, resolver: publicResolver })).rejects.toThrow(/larger/);
    const streamed = fakeRequest({ "https://example.com/big": { status: 200, body: Buffer.alloc(5000) } });
    await expect(safeFetch("https://example.com/big", { maxBytes: 100, request: streamed, resolver: publicResolver })).rejects.toThrow(/larger/);
    const missing = fakeRequest({ "https://example.com/x": { status: 404 } });
    await expect(safeFetch("https://example.com/x", { maxBytes: 100, request: missing, resolver: publicResolver })).rejects.toThrow(/404/);
  });

  it("times out slow servers", async () => {
    const hang = fakeRequest({ "https://example.com/slow": { status: 200, body: () => new PassThrough() } });
    await expect(safeFetch("https://example.com/slow", { maxBytes: 100, request: hang, resolver: publicResolver, timeoutMs: 50 })).rejects.toThrow(/timed out/);
  });
});

describe("uploads and media sending end-to-end", () => {
  async function setup() {
    const t = makeTestApp();
    t.services.directory.upsertContacts([{ jid: JOHN, phoneJid: JOHN, name: "John Okafor" }]);
    const { agent } = await ownerLogin(t);
    const token = await getToken(t, agent, "whatsapp:read whatsapp:send media:upload");
    await t.services.connection.start();
    t.transport.emit({ type: "open" });
    return { t, agent, token };
  }
  const upload = async (t: ReturnType<typeof makeTestApp>, agent: request.Agent, token: string, file: Buffer, name: string) => {
    const s = await call(t, token, "create_upload_session", {});
    const url = new URL(s.structuredContent.upload_url as string);
    const page = await agent.get(url.pathname).set("Host", "localhost").expect(200);
    const csrf = /_csrf=([^"&]+)/.exec(page.text)![1]!;
    return { path: url.pathname, csrf, res: await agent.post(`${url.pathname}?_csrf=${csrf}`).set("Host", "localhost").attach("file", file, name) };
  };

  it("upload link -> attachment id -> prepare -> approve -> send image with caption, then a PDF", async () => {
    const { t, agent, token } = await setup();
    const up = await upload(t, agent, token, JPEG, "photo.jpg");
    expect(up.res.status).toBe(200);
    const imgId = /<pre>([0-9a-f-]{36})<\/pre>/.exec(up.res.text)![1]!;
    expect((await agent.get(`/media/${imgId}/preview`).set("Host", "localhost")).headers).toMatchObject({ "content-type": "image/jpeg", "x-content-type-options": "nosniff" });

    const used = await agent.post(`${up.path}?_csrf=${up.csrf}`).set("Host", "localhost").attach("file", JPEG, "again.jpg");
    expect(used.status).toBe(410); // single-use link

    const up2 = await upload(t, agent, token, PDF, "../../report.pdf");
    const pdfId = /<pre>([0-9a-f-]{36})<\/pre>/.exec(up2.res.text)![1]!;
    const listed = await call(t, token, "list_media", {});
    expect(listed.structuredContent.items.map((i: { attachment_id: string }) => i.attachment_id).sort()).toEqual([imgId, pdfId].sort());

    for (const [id, caption] of [[imgId, "Look at this"], [pdfId, "The report"]] as const) {
      const prep = await call(t, token, "prepare_message", { recipient_jid: JOHN, attachment_ids: [id], caption });
      expect(prep.structuredContent.status).toBe("prepared");
      const draftId = prep.structuredContent.draft_id as string;
      const html = await agent.get(`/approve/${draftId}`).set("Host", "localhost").expect(200);
      expect(html.text).toContain(id === imgId ? "photo.jpg" : "report.pdf");
      if (id === imgId) await agent.get(`/approve/${draftId}/media/${id}`).set("Host", "localhost").expect(200);
      await agent.get(`/approve/${draftId}/media/${id === imgId ? pdfId : imgId}`).set("Host", "localhost").expect(404); // only this draft's attachment
      await agent.post(`/approve/${draftId}/approve`).type("form").set("Host", "localhost").send({ _csrf: csrfOf(html.text) }).expect(200);
      expect((await call(t, token, "send_approved_message", { draft_id: draftId })).structuredContent.status).toBe("SUBMITTED");
    }
    expect(t.transport.sent).toHaveLength(2);
    expect(t.transport.sent[0]?.media).toMatchObject({ kind: "image", mime: "image/jpeg", caption: "Look at this" });
    expect(t.transport.sent[0]?.media?.data.equals(JPEG)).toBe(true);
    expect(t.transport.sent[1]?.media).toMatchObject({ kind: "document", mime: "application/pdf", fileName: "report.pdf", caption: "The report" });
  });

  it("send_as_document sends an image as a document", async () => {
    const { t, agent, token } = await setup();
    const up = await upload(t, agent, token, PNG, "a.png");
    const id = /<pre>([0-9a-f-]{36})<\/pre>/.exec(up.res.text)![1]!;
    const prep = await call(t, token, "prepare_message", { recipient_jid: JOHN, attachment_ids: [id], send_as_document: true });
    expect(prep.structuredContent.message_type).toBe("document");
  });

  it("rejects unauthenticated, oversize and wrong-type uploads", async () => {
    const { t, agent, token } = await setup();
    const s = await call(t, token, "create_upload_session", {});
    const p = new URL(s.structuredContent.upload_url as string).pathname;
    await request(t.app).get(p).set("Host", "localhost").expect(302); // needs owner sign-in
    await request(t.app).post(p).attach("file", JPEG, "a.jpg").expect(401);
    const huge = await upload(t, agent, token, Buffer.concat([JPEG, Buffer.alloc(17 * 1_048_576)]), "huge.jpg");
    expect(huge.res.status).toBe(413);
    const svg = await upload(t, agent, token, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), "x.png");
    expect(svg.res.status).toBe(415);
    expect(t.services.mediaStore.list()).toHaveLength(0);
  });

  it("an expired upload link is refused", async () => {
    const { t, agent, token } = await setup();
    const s = await call(t, token, "create_upload_session", {});
    const p = new URL(s.structuredContent.upload_url as string).pathname;
    t.services.db.prepare("UPDATE upload_sessions SET expires_at = ?").run(Date.now() - 1);
    await agent.get(p).set("Host", "localhost").expect(410);
  });

  it("import_media_from_url refuses private and non-https targets, and media tools need the media:upload scope", async () => {
    const { t, agent, token } = await setup();
    for (const url of ["https://169.254.169.254/latest/meta-data", "https://localhost/x.png", "http://example.com/a.png", "https://127.0.0.1/a.png", "https://[::1]/a"]) {
      const r = await call(t, token, "import_media_from_url", { url });
      expect(r.isError, url).toBe(true);
    }
    const readOnly = await getToken(t, agent, "whatsapp:read");
    for (const [name, args] of [["create_upload_session", {}], ["list_media", {}], ["import_media_from_url", { url: "https://example.com/a.png" }]] as const)
      expect((await call(t, readOnly, name, args)).structuredContent.error, name).toBe("insufficient_scope");
  });
});
