import { describe, expect, it } from "vitest";
import { call, getToken, ownerLogin } from "./flow.js";
import { makeTestApp } from "./helpers.js";

const ADA = "2348000000002@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";
const PDF = Buffer.from("%PDF-1.4 programme");

describe("files people sent", () => {
  it("records them only while history is on, finds them by person and words, and downloads on request", async () => {
    const t = makeTestApp();
    const s = t.services;
    s.directory.upsertContacts([{ jid: ADA, phoneJid: ADA, name: "Ada" }]);
    s.directory.upsertChats([{ jid: GROUP, name: "Choir" }]);
    await s.connection.start();
    t.transport.emit({ type: "open" });
    let downloads = 0;
    t.transport.downloadFile = async () => (downloads++, PDF);
    const incoming = (id: string, chatJid: string, name: string, fromMe = false) =>
      t.transport.emit({ type: "messages", history: false, messages: [{ id, chatJid, senderJid: chatJid === GROUP ? ADA : undefined, fromMe, ts: Date.now(), type: "documentMessage", text: "for Sunday", file: { kind: "document", name, mime: "application/pdf", size: PDF.length, raw: Buffer.from("raw") } }] });

    incoming("0", ADA, "before.pdf");
    s.settings.set("historySyncEnabled", true);
    incoming("1", ADA, "Harvest programme.pdf");
    incoming("2", GROUP, "rota.pdf");
    incoming("3", ADA, "mine.pdf", true);
    expect(downloads).toBe(0);

    const { agent } = await ownerLogin(t);
    const token = await getToken(t, agent, "whatsapp:read media:upload");
    const find = async (args: object) => (await call(t, token, "find_files", args)).structuredContent.files as { id: string; name: string; from: { name: string } }[];
    expect((await find({ person: "Ada" })).map((f) => f.name).sort()).toEqual(["Harvest programme.pdf", "rota.pdf"]);
    const [hit] = await find({ words: "harvest sunday" });
    expect(hit).toMatchObject({ name: "Harvest programme.pdf", from: { name: "Ada" } });
    expect(JSON.stringify(s.db.prepare("SELECT * FROM incoming_files").all())).not.toContain("Harvest");

    const got = await call(t, token, "get_file", { file_id: hit!.id });
    expect(got.structuredContent).toMatchObject({ status: "ok", name: "Harvest programme.pdf" });
    expect(downloads).toBe(1);
    expect((await call(t, token, "get_file", { file_id: "00000000-0000-4000-8000-000000000000" })).isError).toBe(true);
  });
});
