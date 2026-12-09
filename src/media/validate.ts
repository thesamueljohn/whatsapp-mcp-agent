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
  kind: "image" | "document";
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
  // Plain text / CSV: only by extension AND only if the bytes really are UTF-8 text.
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  if ((ext === "txt" || ext === "csv") && !data.includes(0)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(data);
      return ext === "csv" ? { mime: "text/csv", ext: "csv", kind: "document" } : { mime: "text/plain", ext: "txt", kind: "document" };
    } catch {
      /* fall through */
    }
  }
  throw new MediaError("Unsupported file type. Allowed: JPEG, PNG, GIF, WebP, PDF, Word, Excel, PowerPoint, TXT, CSV.", "unsupported_type");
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
