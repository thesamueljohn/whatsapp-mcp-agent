import { describe, expect, it } from "vitest";
import { makeTestApp } from "./helpers.js";

const ADA = "2348000000002@s.whatsapp.net";
const BOLA = "2348000000003@s.whatsapp.net";

describe("mentions in groups", () => {
  it("tags members, and sends nothing if someone named is not in the group", async () => {
    const t = makeTestApp();
    const s = t.services;
    s.settings.set("requireApproval", false);
    s.directory.upsertContacts([{ jid: ADA, phoneJid: ADA, name: "Ada" }, { jid: BOLA, phoneJid: BOLA, name: "Bola" }]);
    s.directory.upsertChats([{ jid: "120363000000000001@g.us", name: "Choir" }]);
    await s.connection.start();
    t.transport.emit({ type: "open" });
    t.transport.groupMembers = [ADA];
    const send = async (input: Parameters<typeof s.messaging.prepare>[0]) => {
      const p = s.messaging.prepare(input, "test");
      return p.status === "prepared" ? s.messaging.send(p.draft.draftId, "test") : p;
    };

    expect((await send({ recipient: "Choir", text: "@Ada bring the keys", mentions: ["Ada"] })).status).toBe("SUBMITTED");
    expect(t.transport.sent.at(-1)).toMatchObject({ text: "@2348000000002 bring the keys", opts: { mentions: [ADA] } });

    expect(await send({ recipient: "Choir", text: "@Ada and @Bola", mentions: ["Ada", "Bola"] })).toMatchObject({ status: "FAILED", error: expect.stringContaining("Bola") });
    expect(t.transport.sent).toHaveLength(1);
    expect((await send({ recipient: "Choir", text: "no tag here", mentions: ["Ada"] })).status).toBe("invalid");
    expect((await send({ recipient: "Ada", text: "@Bola", mentions: ["Bola"] })).status).toBe("invalid");
  });
});
