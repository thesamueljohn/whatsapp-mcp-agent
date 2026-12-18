import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Turns speech into text on this machine. The audio never leaves it. */
export type Transcriber = (audio: Buffer) => Promise<string>;

const MAX_SECONDS = 600;

/** Returns undefined unless ffmpeg, whisper.cpp's CLI and a model file are all present. */
export function whisperTranscriber(o: { ffmpeg: string; whisper: string; model: string; language: string; workDir: string; minFreeBytes?: number }): Transcriber | undefined {
  const works = (cmd: string, arg: string) => spawnSync(cmd, [arg], { stdio: "ignore", timeout: 20_000 }).status === 0;
  if (!existsSync(o.model) || !works(o.ffmpeg, "-version") || !works(o.whisper, "--help")) return undefined;

  const transcribe = async (audio: Buffer): Promise<string> => {
    // A model that does not fit would take the whole server down with it, so check first.
    const free = process.availableMemory?.();
    if (o.minFreeBytes && free !== undefined && free < o.minFreeBytes) throw new Error("not enough free memory to transcribe");
    const dir = await mkdtemp(join(o.workDir, "stt-"));
    try {
      const input = join(dir, "in");
      const wav = join(dir, "in.wav");
      await writeFile(input, audio, { mode: 0o600 });
      await run(o.ffmpeg, ["-nostdin", "-v", "error", "-protocol_whitelist", "file", "-i", input, "-vn", "-t", String(MAX_SECONDS), "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav], { timeout: 60_000 });
      const { stdout } = await run(o.whisper, ["-m", o.model, "-f", wav, "-l", o.language, "-t", "2", "-nt", "-np"], { timeout: 15 * 60_000, maxBuffer: 1_048_576 });
      return stdout.replace(/\s+/g, " ").trim();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  // One at a time: a small machine cannot run several models at once.
  let queue: Promise<unknown> = Promise.resolve();
  // The inbox and an auto chat both ask about the same note; do the work once.
  const recent = new Map<string, Promise<string>>();
  return (audio) => {
    const key = createHash("sha256").update(audio).digest("hex");
    const known = recent.get(key);
    if (known) return known;
    const next = queue.then(() => transcribe(audio));
    queue = next.catch(() => undefined);
    recent.set(key, next);
    void next.catch(() => recent.delete(key));
    if (recent.size > 20) recent.delete(recent.keys().next().value!);
    return next;
  };
}
