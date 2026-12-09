import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { MediaError } from "./validate.js";

const run = promisify(execFile);

/** Converts audio to the OGG/Opus form WhatsApp renders as a voice note. */
export type VoiceConverter = (audio: Buffer) => Promise<Buffer>;

export const isOpusOgg = (b: Buffer): boolean => b.subarray(0, 4).toString("latin1") === "OggS" && b.subarray(0, 128).includes("OpusHead");

/** Returns undefined when ffmpeg is not installed, so callers can refuse instead of pretending. */
export function ffmpegVoiceConverter(ffmpeg: string, workDir: string): VoiceConverter | undefined {
  if (spawnSync(ffmpeg, ["-version"], { stdio: "ignore", timeout: 10_000 }).status !== 0) return undefined;
  return async (audio) => {
    // A real file is needed because some containers (m4a) must be seekable. Removed straight after.
    const dir = await mkdtemp(join(workDir, "voice-"));
    try {
      const input = join(dir, "in");
      const output = join(dir, "out.ogg");
      await writeFile(input, audio, { mode: 0o600 });
      await run(
        ffmpeg,
        ["-nostdin", "-v", "error", "-protocol_whitelist", "file", "-i", input, "-vn", "-map_metadata", "-1", "-c:a", "libopus", "-b:a", "32k", "-ac", "1", "-ar", "48000", "-f", "ogg", output],
        { timeout: 60_000 },
      );
      return await readFile(output);
    } catch {
      throw new MediaError("Could not convert this audio into a voice note", "invalid");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
