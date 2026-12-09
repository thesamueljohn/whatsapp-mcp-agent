import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ffmpegVoiceConverter, isOpusOgg } from "../src/media/voice.js";
import { sniff } from "../src/media/validate.js";
import { JOHN } from "./flow.js";
import { makeTestApp } from "./helpers.js";

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypM4A "), Buffer.alloc(16)]);
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic"), Buffer.alloc(16)]);
const MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(16)]);
const OPUS = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(24), Buffer.from("OpusHead"), Buffer.alloc(8)]);
const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

async function setup() {
  const t = makeTestApp();
  t.services.settings.set("requireApproval", false);
  await t.services.connection.start();
  t.transport.emit({ type: "open" });
  const add = async (data: Buffer, name: string) => (await t.services.mediaStore.save(data, name, "upload")).id;
  const send = async (id: string, extra: object = {}) => {
    const p = t.services.messaging.prepare({ recipientJid: JOHN, attachmentIds: [id], ...extra }, "test");
    if (p.status !== "prepared") return p;
    return t.services.messaging.send(p.draft.draftId, "test");
  };
  return { t, add, send };
}

describe("audio and video", () => {
  it("is recognised by content; unknown ftyp brands are rejected", () => {
    expect(sniff(MP4, "a")).toMatchObject({ mime: "video/mp4", kind: "video" });
    expect(sniff(M4A, "a")).toMatchObject({ mime: "audio/mp4", kind: "audio" });
    expect(sniff(MP3, "a")).toMatchObject({ mime: "audio/mpeg", kind: "audio" });
    expect(sniff(OPUS, "a")).toMatchObject({ mime: "audio/ogg" });
    expect(() => sniff(HEIC, "a.mp4")).toThrow();
  });

  it("delivers video, audio and ready-made voice notes as such", async () => {
    const { t, add, send } = await setup();
    await send(await add(MP4, "clip.mp4"), { caption: "watch" });
    await send(await add(MP3, "song.mp3"));
    await send(await add(OPUS, "note.ogg"), { sendAs: "voice_note" });
    expect(t.transport.sent.map((s) => s.media?.kind)).toEqual(["video", "audio", "voice_note"]);
  });

  it("refuses text on audio and voice notes from non-audio, without sending", async () => {
    const { t, add, send } = await setup();
    expect(await send(await add(MP3, "a.mp3"), { text: "hi" })).toMatchObject({ status: "invalid" });
    expect(await send(await add(MP4, "a.mp4"), { sendAs: "voice_note" })).toMatchObject({ status: "invalid" });
    expect(t.transport.sent).toHaveLength(0);
  });

  it("fails honestly, sending nothing, when audio cannot be converted", async () => {
    const { t, add, send } = await setup();
    const r = await send(await add(MP3, "broken.mp3"), { sendAs: "voice_note" });
    expect(["FAILED", "invalid"]).toContain(r.status);
    expect(t.transport.sent).toHaveLength(0);
  });

  it.skipIf(!hasFfmpeg)("converts real audio to OGG/Opus", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-voice-"));
    const wav = join(dir, "t.wav");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=duration=1", wav]);
    const out = await ffmpegVoiceConverter("ffmpeg", dir)!(readFileSync(wav));
    expect(isOpusOgg(out)).toBe(true);
  });
});
