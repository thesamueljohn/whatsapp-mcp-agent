import { describe, expect, it } from "vitest";
import { Alerts, ntfyPoster } from "../src/assistant/alerts.js";
import { newDb } from "./helpers.js";

describe("phone alerts", () => {
  it("speaks up once about a long disconnection, failed sends and due follow-ups, without private text", async () => {
    const db = newDb();
    let now = 1_000_000;
    let state = "CONNECTED";
    let pairingRequired = false;
    let due: { state: string; dueAt: string; note: string }[] = [];
    const posted: string[] = [];
    const alerts = new Alerts({
      db,
      connection: { status: () => ({ state, pairingRequired }) },
      assistant: { followUps: () => due as never },
      post: async (m) => void posted.push(m),
      now: () => now,
    });
    const step = async (ms: number) => ((now += ms), alerts.tick());

    state = "RECONNECTING";
    await step(60_000);
    expect(posted).toEqual([]);
    await step(5 * 60_000);
    await step(60_000);
    expect(posted).toEqual(["WhatsApp has been disconnected for over 5 minutes."]);
    state = "CONNECTED";
    await step(60_000);
    expect(posted.at(-1)).toBe("WhatsApp is connected again.");

    posted.length = 0;
    pairingRequired = true;
    await step(60_000);
    await step(60_000);
    expect(posted).toEqual(["WhatsApp needs to be linked again. Open the dashboard."]);
    pairingRequired = false;

    posted.length = 0;
    const log = db.prepare("INSERT INTO audit_log (ts, actor, action, target, detail) VALUES (?, 'schedule:x', 'schedule.run', 'x', ?)");
    log.run(now, JSON.stringify({ outcome: "DONE", note: "sent" }));
    log.run(now, JSON.stringify({ outcome: "MISSED", note: "secret note" }));
    due = [{ state: "due", dueAt: new Date(now + 30_000).toISOString(), note: "ask Tolu about the money" }];
    await step(60_000);
    expect(posted).toEqual(["1 scheduled message was not sent. Check the Scheduled tab.", "1 follow-up is due with no reply."]);
    await step(60_000);
    expect(posted).toHaveLength(2);
  });

  it("posts to the topic and reports a refusal without the address", async () => {
    const calls: [string, unknown][] = [];
    await ntfyPoster("https://ntfy.example/topic", async (u, o) => (calls.push([String(u), o?.body]), new Response("ok")))("hello");
    expect(calls).toEqual([["https://ntfy.example/topic", "hello"]]);
    await expect(ntfyPoster("https://ntfy.example/topic", async () => new Response("no", { status: 403 }))("x")).rejects.toThrow("alert service responded 403");
  });
});
