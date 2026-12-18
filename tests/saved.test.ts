import { describe, expect, it } from "vitest";
import { call, getToken, ownerLogin, rpc } from "./flow.js";
import { makeTestApp } from "./helpers.js";

const pn = (n: number) => `23480000000${n}@s.whatsapp.net`;

describe("saved lists, templates and routines", () => {
  it("saves only fully resolved lists, uses them for bulk and offers prompts", async () => {
    const t = makeTestApp();
    t.services.directory.upsertContacts(["Ada Obi", "Bola Ade"].map((name, i) => ({ jid: pn(i + 1), phoneJid: pn(i + 1), name })));
    const { agent } = await ownerLogin(t);
    const token = await getToken(t, agent, "whatsapp:read whatsapp:send");

    expect((await call(t, token, "save_list", { name: "family", members: ["Ada Obi", "Nobody"] })).structuredContent.status).toBe("unresolved");
    expect((await call(t, token, "save_list", { name: "family", members: ["Ada Obi", "Bola Ade"] })).structuredContent.status).toBe("saved");
    await call(t, token, "save_template", { name: "reminder", text: "Hi {first_name}" });
    expect((await call(t, token, "list_saved", {})).structuredContent).toMatchObject({ lists: [{ name: "family", members: [{ name: "Ada Obi" }, { name: "Bola Ade" }] }], templates: [{ name: "reminder" }] });

    // A list only prepares: the owner still confirms, and nothing goes out.
    expect((await call(t, token, "prepare_bulk_message", { list: "Family", text: "Hi {first_name}" })).structuredContent).toMatchObject({ status: "prepared", total: 2 });
    expect(t.transport.sent).toHaveLength(0);

    const prompts = await rpc(t, token, "prompts/list");
    expect((prompts.body.result.prompts as { name: string }[]).map((p) => p.name)).toEqual(["daily_brief", "draft_replies", "follow_ups_due", "occasion_greetings", "end_of_day"]);
  });
});
