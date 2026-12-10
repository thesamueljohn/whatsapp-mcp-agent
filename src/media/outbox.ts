import { mkdir, lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MediaError } from "./validate.js";

export interface OutboxFile { name: string; size: number; modifiedAt: number }

/**
 * The one folder on this PC the assistant may send files from. Only regular files directly inside it:
 * no sub-folders, links or paths, so a name supplied by a model can never reach anything else.
 */
export class Outbox {
  constructor(
    readonly dir: string,
    private readonly maxBytes: number,
  ) {}

  private async stat(name: string) {
    if (!name || name.startsWith(".") || /[\\/:\u0000]/.test(name)) throw new MediaError("Give just a file name from the outbox folder", "invalid");
    const path = join(this.dir, name);
    const s = await lstat(path).catch(() => undefined);
    // nlink > 1 is a hard link, which could point at a file elsewhere.
    if (!s?.isFile() || s.nlink > 1 || (await realpath(dirname(await realpath(path)))) !== (await realpath(this.dir))) throw new MediaError("No such file in the outbox folder", "not_found");
    return { path, size: s.size, modifiedAt: Math.round(s.mtimeMs) };
  }

  async list(limit = 50): Promise<OutboxFile[]> {
    await mkdir(this.dir, { recursive: true });
    const files: OutboxFile[] = [];
    for (const name of await readdir(this.dir)) {
      const s = await this.stat(name).catch(() => undefined);
      if (s) files.push({ name, size: s.size, modifiedAt: s.modifiedAt });
    }
    return files.sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, limit);
  }

  async read(name: string): Promise<Buffer> {
    const s = await this.stat(name);
    if (s.size > this.maxBytes) throw new MediaError(`File exceeds the ${Math.floor(this.maxBytes / 1_048_576)} MB limit`, "too_large");
    return readFile(s.path);
  }
}
