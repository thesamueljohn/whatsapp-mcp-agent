export class MediaError extends Error {
  constructor(
    message: string,
    readonly code: "unsupported_type" | "too_large" | "empty" | "invalid" | "not_found" | "expired" = "invalid",
  ) {
    super(message);
    this.name = "MediaError";
  }
}

export interface Sniffed {
  mime: string;
  ext: string;
  kind: "image" | "document" | "audio" | "video";
}

const startsWith = (b: Buffer, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
const ascii = (b: Buffer, s: string, at = 0) => b.subarray(at, at + s.length).toString("latin1") === s;

/**
 * Determines the real type from file contents (never from the client-declared MIME or filename).
 * Anything not on this allow-list - SVG, HTML, scripts, executables, archives - is rejected.
 */
export function sniff(data: Buffer, filename: string): Sniffed {
  if (data.length === 0) throw new MediaError("File is empty", "empty");
  if (startsWith(data, [0xff, 0xd8, 0xff])) return { mime: "image/jpeg", ext: "jpg", kind: "image" };
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: "image/png", ext: "png", kind: "image" };
  if (ascii(data, "GIF87a") || ascii(data, "GIF89a")) return { mime: "image/gif", ext: "gif", kind: "image" };
  if (ascii(data, "RIFF") && ascii(data, "WEBP", 8)) return { mime: "image/webp", ext: "webp", kind: "image" };
  if (ascii(data, "OggS")) return { mime: "audio/ogg", ext: "ogg", kind: "audio" };
  if (ascii(data, "ID3") || (data[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(data[1] ?? 0))) return { mime: "audio/mpeg", ext: "mp3", kind: "audio" };
  if (data[0] === 0xff && [0xf1, 0xf9].includes(data[1] ?? 0)) return { mime: "audio/aac", ext: "aac", kind: "audio" };
  if (ascii(data, "RIFF") && ascii(data, "WAVE", 8)) return { mime: "audio/wav", ext: "wav", kind: "audio" };
  if (ascii(data, "ftyp", 4)) {
    const brand = data.subarray(8, 12).toString("latin1");
    if (brand === "M4A " || brand === "M4B ") return { mime: "audio/mp4", ext: "m4a", kind: "audio" };
    if (brand === "qt  ") return { mime: "video/quicktime", ext: "mov", kind: "video" };
    if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V |3gp.|dash)$/.test(brand)) return { mime: "video/mp4", ext: "mp4", kind: "video" };
  }
  if (startsWith(data, [0x1a, 0x45, 0xdf, 0xa3]) && data.subarray(0, 64).includes("webm")) return { mime: "video/webm", ext: "webm", kind: "video" };
  if (ascii(data, "%PDF-")) return { mime: "application/pdf", ext: "pdf", kind: "document" };
  if (startsWith(data, [0x50, 0x4b, 0x03, 0x04])) {
    const head = data.subarray(0, Math.min(data.length, 65_536)).toString("latin1");
    const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
    if (head.includes("[Content_Types].xml")) {
      if (head.includes("word/") && ext !== "xlsx" && ext !== "pptx") return { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext: "docx", kind: "document" };
      if (head.includes("xl/")) return { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: "xlsx", kind: "document" };
      if (head.includes("ppt/")) return { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ext: "pptx", kind: "document" };
    }
    throw new MediaError("Archives are not supported (only Word, Excel and PowerPoint files)", "unsupported_type");
  }
  // Text formats: only by extension AND only if the bytes really are UTF-8 text.
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  const text = { txt: "text/plain", csv: "text/csv", md: "text/markdown", ics: "text/calendar" }[ext ?? ""];
  if (text && !data.includes(0)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(data);
      return { mime: text, ext: ext!, kind: "document" };
    } catch {
      /* fall through */
    }
  }
  throw new MediaError("Unsupported file type. Allowed: JPEG, PNG, GIF, WebP, PDF, Word, Excel, PowerPoint, TXT, CSV, MD, ICS, MP3, M4A, AAC, OGG, WAV, MP4, MOV, WebM.", "unsupported_type");
}

/** Display-name only: never used to build a filesystem path. Extension is forced to match the sniffed type. */
export function safeFilename(name: string, ext: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "file";
  const stem = base
    .replace(/\.[^.]*$/, "")
    .replace(/[\u0000-\u001f\u007f<>:"|?*‪-‮]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 80);
  return `${stem || "file"}.${ext}`;
}
