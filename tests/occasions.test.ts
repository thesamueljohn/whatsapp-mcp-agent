import { describe, expect, it } from "vitest";
import { OccasionService } from "../src/assistant/occasions.js";
import { makeTestApp } from "./helpers.js";

const ADA = "2348000000002@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";

describe("saved occasions", () => {
  it("finds what is coming up, handles year end and 29 February, and rejects bad dates and groups", () => {
    const t = makeTestApp();
    const s = t.services;
    s.directory.upsertContacts([{ jid: ADA, phoneJid: ADA, name: "Ada" }]);
    s.directory.upsertChats([{ jid: GROUP, name: "Choir" }]);
    let now = Date.UTC(2026, 11, 28, 9); // 28 December 2026
    const occ = new OccasionService({ db: s.db, directory: s.directory, messaging: s.messaging, now: () => now });

    expect(occ.save({ recipient: "Ada", kind: "birthday", month: 12, day: 30 })).toMatchObject({ status: "saved", occasion: { recipient: { name: "Ada" } } });
    occ.save({ recipient: "Ada", kind: "anniversary", month: 1, day: 2 });
    occ.save({ recipient: "Ada", kind: "other", month: 2, day: 29, label: "leap day" });
    expect(occ.upcoming(7).map((o) => [o.kind, o.date, o.daysUntil])).toEqual([["birthday", "2026-12-30", 2], ["anniversary", "2027-01-02", 5]]);
    expect(occ.upcoming(0)).toEqual([]);

    now = Date.UTC(2027, 1, 27, 9);
    expect(occ.upcoming(2).map((o) => [o.label, o.date])).toEqual([["leap day", "2027-02-28"]]); // not a leap year
    now = Date.UTC(2028, 1, 27, 9);
    expect(occ.upcoming(2).map((o) => o.date)).toEqual(["2028-02-29"]);

    // Saving the same date again updates it instead of adding another.
    occ.save({ recipient: "Ada", kind: "birthday", month: 12, day: 30, label: "turning 30" });
    expect(s.db.prepare("SELECT count(*) n FROM occasions").get()).toEqual({ n: 3 });
    expect(occ.save({ recipient: "Ada", kind: "birthday", month: 2, day: 30 })).toMatchObject({ status: "invalid" });
    expect(occ.save({ recipient: "Choir", kind: "birthday", month: 1, day: 1 })).toMatchObject({ status: "invalid" });
    expect(occ.save({ recipient: "Nobody", kind: "birthday", month: 1, day: 1 })).toMatchObject({ status: "not_found" });
    const id = (occ.save({ recipient: "Ada", kind: "birthday", month: 12, day: 30 }) as { occasion: { id: string } }).occasion.id;
    expect(occ.remove(id)).toBe(true);
    expect(occ.remove(id)).toBe(false);
  });
});
