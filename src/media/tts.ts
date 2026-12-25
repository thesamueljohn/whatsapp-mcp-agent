import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { VoiceConverter } from "./voice.js";

/** Turns text into a WhatsApp voice note (OGG/Opus) with a built-in synthetic voice. Nothing leaves this machine. */
export type Synthesizer = (text: string) => Promise<Buffer>;

export const MAX_SPOKEN_CHARS = 1000;

/** Returns undefined unless Piper, a voice file and ffmpeg are all present. */
export function piperSynthesizer(o: { piper: string; model: string; workDir: string; toVoiceNote?: VoiceConverter }): Synthesizer | undefined {
  if (!o.toVoiceNote || !existsSync(o.model) || spawnSync(o.piper, ["--help"], { stdio: "ignore", timeout: 20_000 }).status !== 0) return undefined;
  const toVoiceNote = o.toVoiceNote;

  const speak = async (text: string): Promise<Buffer> => {
    const dir = await mkdtemp(join(o.workDir, "tts-"));
    try {
      const wav = join(dir, "speech.wav");
      await new Promise<void>((resolve, reject) => {
        const child = spawn(o.piper, ["--model", o.model, "--output_file", wav], { stdio: ["pipe", "ignore", "pipe"] });
        let errors = "";
        child.stderr.on("data", (c: Buffer) => (errors = (errors + c.toString()).slice(-300)));
        const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("speech took too long")); }, 90_000);
        child.on("error", (e) => { clearTimeout(timer); reject(e); });
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`speech program stopped (${signal ?? `exit ${code}`})${errors ? `: ${errors.trim()}` : ""}`));
        });
        child.stdin.end(text.replace(/\s+/g, " "));
      });
      return await toVoiceNote(await readFile(wav));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  // One at a time: a small machine cannot speak and transcribe in parallel.
  let queue: Promise<unknown> = Promise.resolve();
  return (text) => {
    const next = queue.then(() => speak(text));
    queue = next.catch(() => undefined);
    return next;
  };
}
