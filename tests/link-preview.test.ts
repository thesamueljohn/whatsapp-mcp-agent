import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MessagingService } from "../src/approvals/messaging.js";
import { firstLink, linkPreviewer, readTags } from "../src/media/link-preview.js";
import { makeTestApp } from "./helpers.js";

const ADA = "2348000000002@s.whatsapp.net";
const dir = mkdtempSync(join(tmpdir(), "lp-"));

describe("link previews", () => {
  it("finds the first https link and reads the page's tags", () => {
    expect(firstLink("see (https://example.com/a?b=1), and https://two.example")).toBe("https://example.com/a?b=1");
    expect(firstLink("http://plain.example or nothing")).toBeUndefined();
    expect(readTags(`<title>Fallback</title><meta property="og:title" content="Harvest &amp; Thanksgiving"><meta content='All welcome' name='description'>`)).toEqual({ title: "Harvest & Thanksgiving", description: "All welcome", image: undefined });
    expect(readTags("<title> Only a title </title>").title).toBe("Only a title");
  });

  it("gives no preview when the page cannot be fetched safely, or has no title", async () => {
    const real = linkPreviewer({ ffmpeg: "ffmpeg", workDir: dir });
    expect(await real("https://127.0.0.1/admin")).toBeUndefined();
    const untitled = linkPreviewer({ ffmpeg: "ffmpeg", workDir: dir, fetch: async (u) => ({ data: Buffer.from("<p>x</p>"), finalUrl: u, filename: "x" }) });
    expect(await untitled("https://example.com")).toBeUndefined();
  });

  it("sends the preview with the message, and sends without one if building it fails", async () => {
    const t = makeTestApp();
    const s = t.services;
    s.settings.set("requireApproval", false);
    s.directory.upsertContacts([{ jid: ADA, phoneJid: ADA, name: "Ada" }]);
    await s.connection.start();
    t.transport.emit({ type: "open" });
    const send = async (preview: () => Promise<{ url: string; title: string } | undefined>, text: string) => {
      const m = new MessagingService({ db: s.db, audit: s.audit, settings: s.settings, directory: s.directory, connection: s.connection, media: s.media, publicBaseUrl: "http://localhost:3000", preview });
      const p = m.prepare({ recipient: "Ada", text }, "test");
      if (p.status !== "prepared") throw new Error("not prepared");
      return (await m.send(p.draft.draftId, "test")).status;
    };
    expect(await send(async () => ({ url: "https://example.com", title: "Example" }), "look https://example.com")).toBe("SUBMITTED");
    expect(t.transport.sent.at(-1)?.opts).toMatchObject({ linkPreview: { title: "Example" } });
    expect(await send(async () => { throw new Error("offline"); }, "again https://example.com")).toBe("SUBMITTED");
    expect(t.transport.sent.at(-1)?.opts).toBeUndefined();
  });

  it("takes a long reading as one message and still previews its link", async () => {
    const t = makeTestApp();
    const s = t.services;
    s.settings.set("requireApproval", false);
    s.directory.upsertContacts([{ jid: ADA, phoneJid: ADA, name: "Ada" }]);
    await s.connection.start();
    t.transport.emit({ type: "open" });
    const m = new MessagingService({ db: s.db, audit: s.audit, settings: s.settings, directory: s.directory, connection: s.connection, media: s.media, publicBaseUrl: "http://localhost:3000", preview: async () => ({ url: "https://example.com", title: "Example" }) });
    const text = `https://example.com\n\n${"a".repeat(9000)}`;
    const p = m.prepare({ recipient: "Ada", text }, "test");
    if (p.status !== "prepared") throw new Error("not prepared");
    expect((await m.send(p.draft.draftId, "test")).status).toBe("SUBMITTED");
    expect(t.transport.sent.at(-1)?.opts).toMatchObject({ linkPreview: { title: "Example" } });
    expect(m.prepare({ recipient: "Ada", text: "a".repeat(16_001) }, "test").status).toBe("invalid");
  });
});
