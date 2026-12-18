import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { piperSynthesizer } from "../src/media/tts.js";
import { ffmpegVoiceConverter, ffmpegWaveform } from "../src/media/voice.js";
import { whisperTranscriber } from "../src/media/transcribe.js";
import { call, getToken, ownerLogin } from "./flow.js";
import { makeTestApp } from "./helpers.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

describe("voice features that are not installed", () => {
  it("stay off instead of failing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "voice-"));
    expect(piperSynthesizer({ piper: "no-such-piper", model: join(dir, "none.onnx"), workDir: dir })).toBeUndefined();
    expect(whisperTranscriber({ ffmpeg: "ffmpeg", whisper: "no-such-whisper", model: join(dir, "none.bin"), language: "en", workDir: dir })).toBeUndefined();

    const t = makeTestApp();
    const { agent } = await ownerLogin(t);
    const token = await getToken(t, agent, "whatsapp:read whatsapp:send media:upload");
    const r = await call(t, token, "create_voice_note", { text: "hello" });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.structuredContent)).toContain("not set up");
  });
});

describe.skipIf(!hasFfmpeg)("voice note waveform", () => {
  it("makes 64 loudness bars from real audio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wave-"));
    const wav = join(dir, "tone.wav");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", wav]);
    const ogg = await ffmpegVoiceConverter("ffmpeg", dir)!(readFileSync(wav));
    const bars = await ffmpegWaveform("ffmpeg", dir)(ogg);
    expect(bars).toHaveLength(64);
    expect(Math.max(...bars!)).toBe(100);
    expect(Math.min(...bars!)).toBeGreaterThanOrEqual(0);
    expect(await ffmpegWaveform("ffmpeg", dir)(Buffer.from("not audio"))).toBeUndefined();
  });
});
