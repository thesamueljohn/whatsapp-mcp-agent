import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { safeFetch } from "./fetch-url.js";
import { sniff } from "./validate.js";

const run = promisify(execFile);

/** What WhatsApp draws under a message that contains a link. */
export interface LinkPreview {
  url: string;
  title: string;
  description?: string;
  thumbnail?: Uint8Array;
}

export type Previewer = (text: string) => Promise<LinkPreview | undefined>;

const PAGE_BYTES = 512 * 1024; // the tags we need are in the <head>
const IMAGE_BYTES = 5 * 1_048_576;
const TIMEOUT_MS = 6_000;

export function firstLink(text: string): string | undefined {
  return /https:\/\/[^\s<>"']+/i.exec(text)?.[0].replace(/[.,;:!?)\]}*_~]+$/, "");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string) =>
  s
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) => {
      if (!e.startsWith("#")) return ENTITIES[e.toLowerCase()] ?? whole;
      const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\s+/g, " ")
    .trim();

export function readTags(html: string): { title?: string; description?: string; image?: string } {
  const meta = new Map<string, string>();
  for (const [tag] of html.matchAll(/<meta\b[^>]{0,2000}>/gi)) {
    const attr = (name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag)?.slice(1).find((v) => v !== undefined);
    const key = (attr("property") ?? attr("name"))?.toLowerCase();
    const content = attr("content");
    if (key && content && !meta.has(key)) meta.set(key, decode(content));
  }
  const pageTitle = /<title[^>]*>([^<]{1,500})<\/title>/i.exec(html)?.[1];
  return {
    title: meta.get("og:title") || meta.get("twitter:title") || (pageTitle ? decode(pageTitle) : undefined),
    description: meta.get("og:description") || meta.get("twitter:description") || meta.get("description"),
    image: meta.get("og:image") || meta.get("twitter:image"),
  };
}

/**
 * Builds the preview here, with the SSRF-safe downloader, so a link can never reach a private address.
 * Any failure just means no preview; it never stops the message.
 */
export function linkPreviewer(o: { ffmpeg: string; workDir: string; fetch?: typeof safeFetch }): Previewer {
  const fetch = o.fetch ?? safeFetch;

  const thumbnail = async (url: string): Promise<Uint8Array | undefined> => {
    const { data } = await fetch(url, { maxBytes: IMAGE_BYTES, timeoutMs: TIMEOUT_MS });
    if (sniff(data, "image").kind !== "image") return undefined;
    const dir = await mkdtemp(join(o.workDir, "link-"));
    try {
      const input = join(dir, "in");
      const output = join(dir, "out.jpg");
      await writeFile(input, data, { mode: 0o600 });
      await run(o.ffmpeg, ["-nostdin", "-v", "error", "-protocol_whitelist", "file", "-i", input, "-vf", "scale=192:-2", "-frames:v", "1", "-map_metadata", "-1", output], { timeout: 20_000 });
      return await readFile(output);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  return async (text) => {
    const url = firstLink(text);
    if (!url) return undefined;
    try {
      const page = await fetch(url, { maxBytes: PAGE_BYTES, timeoutMs: TIMEOUT_MS, truncate: true });
      const tags = readTags(page.data.toString("utf8"));
      if (!tags.title) return undefined;
      const image = tags.image ? await thumbnail(new URL(tags.image, page.finalUrl).toString()).catch(() => undefined) : undefined;
      return { url, title: tags.title.slice(0, 200), description: tags.description?.slice(0, 300), thumbnail: image };
    } catch {
      return undefined;
    }
  };
}
