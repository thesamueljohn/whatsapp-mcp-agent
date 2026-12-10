import busboy from "busboy";
import type { Express, Request, RequestHandler, Response } from "express";
import rateLimit from "express-rate-limit";
import type { Logger } from "pino";
import type { MessagingService } from "../approvals/messaging.js";
import type { AuditLog } from "../database/audit.js";
import { MediaError } from "../media/validate.js";
import type { MediaStore, StoredMedia, UploadSessions } from "../media/store.js";
import { csrfField, esc, page } from "./pages.js";
import type { OwnerAuth } from "../auth/owner.js";

export interface MediaRouteDeps {
  app: Express;
  needSession: (fresh: boolean) => RequestHandler;
  owner: OwnerAuth;
  store: MediaStore;
  uploads: UploadSessions;
  messaging: MessagingService;
  audit: AuditLog;
  logger: Logger;
}

/** Reads exactly one file from a multipart request, enforcing the size limit while streaming. */
function readSingleFile(req: Request, maxBytes: number): Promise<{ filename: string; data: Buffer }> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > maxBytes + 64 * 1024) {
      // Read (and discard) the rest of the body, bounded, BEFORE answering: replying while the client is still
      // sending makes Node reset the connection and the client never sees our 413.
      let seen = 0;
      const err = new MediaError("File is too large", "too_large");
      req.on("data", (c: Buffer) => { seen += c.length; if (seen > maxBytes * 2) { req.destroy(); reject(err); } });
      req.on("end", () => reject(err));
      req.on("error", () => reject(err));
      return;
    }
    let bb: busboy.Busboy;
    try {
      bb = busboy({ headers: req.headers, limits: { files: 1, fields: 2, fileSize: maxBytes, parts: 3, fieldSize: 1024 } });
    } catch {
      return reject(new MediaError("Expected a multipart file upload", "invalid"));
    }
    let result: { filename: string; data: Buffer } | undefined;
    let tooLarge = false;
    bb.on("file", (_name, stream, info) => {
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("limit", () => { tooLarge = true; stream.resume(); });
      stream.on("end", () => { result = { filename: info.filename || "file", data: Buffer.concat(chunks) }; });
    });
    bb.on("filesLimit", () => reject(new MediaError("Upload one file at a time", "invalid")));
    bb.on("error", () => reject(new MediaError("Malformed upload", "invalid")));
    bb.on("close", () => {
      if (tooLarge) return reject(new MediaError(`File exceeds the ${Math.floor(maxBytes / 1_048_576)} MB limit`, "too_large"));
      if (!result) return reject(new MediaError("No file received", "empty"));
      resolve(result);
    });
    req.pipe(bb);
  });
}

const status = (e: unknown) => (e instanceof MediaError ? (e.code === "too_large" ? 413 : e.code === "unsupported_type" ? 415 : 400) : 500);

function sendMedia(res: Response, m: StoredMedia, data: Buffer): void {
  const inline = m.kind === "image";
  res
    .status(200)
    .set({
      "Content-Type": m.mime,
      "Content-Length": String(data.length),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, no-store",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${m.originalName.replace(/[^\w.\- ]/g, "_")}"`,
    })
    .end(data);
}

export function mountMediaRoutes(d: MediaRouteDeps): void {
  const { app, store, uploads, messaging, audit, owner } = d;

  const summary = (m: StoredMedia, t: string) => `<div class="card"><b>Uploaded</b><p>${esc(m.originalName)} (${esc(m.mime)}, ${m.size} bytes)</p>
${m.kind === "image" ? `<img class="qr" style="width:100%;height:auto;image-rendering:auto" src="/media/${esc(m.id)}/preview" alt="preview">` : ""}
<p class="mut">Attachment ID</p><pre>${esc(m.id)}</pre><p class="mut">Expires ${esc(new Date(m.expiresAt).toLocaleString())}. Tell your AI assistant to use this attachment ID.</p></div>${t ? "" : ""}`;

  // No sign-in: the single-use token is the permission, and it only allows storing one file (never sending).
  app.post("/upload-direct/:token", rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false }), async (req, res) => {
    const sessionId = uploads.checkDirect(String(req.params.token));
    if (!sessionId) return void res.status(410).json({ error: "Link expired or already used" });
    try {
      const { filename, data } = await readSingleFile(req, store.maxBytes);
      const m = await store.save(data, filename, "upload");
      if (!uploads.complete(sessionId, m.id)) {
        store.delete(m.id);
        return void res.status(410).json({ error: "Link already used" });
      }
      audit.record("direct-upload", "media.upload", m.id, { mime: m.mime, size: m.size });
      res.status(201).json({ attachment_id: m.id, name: m.originalName, mime: m.mime, size: m.size, expires_at: m.expiresAt });
    } catch (e) {
      if (!(e instanceof MediaError)) d.logger.error({ err: e }, "direct upload failed");
      res.status(status(e)).json({ error: e instanceof MediaError ? e.message : "Unexpected error" });
    }
  });

  app.get("/upload/:token", d.needSession(false), (req, res) => {
    if (String(req.params.token).startsWith("direct.") || !uploads.check(String(req.params.token))) return void res.status(410).send(page("Upload", "<h1>This upload link has expired or was already used</h1><p class='mut'>Ask your AI assistant for a new one.</p>", { script: false }));
    const t = owner.csrfFor(req.ownerRaw!);
    res.send(page("Upload a file", `<h1>Upload a file</h1><p class="mut">Images, PDF, Word, Excel, PowerPoint, TXT or CSV, up to ${Math.floor(store.maxBytes / 1_048_576)} MB. The file is stored encrypted and deleted automatically.</p>
<form method="post" enctype="multipart/form-data" action="/upload/${esc(req.params.token)}?_csrf=${encodeURIComponent(t)}"><input type="file" name="file" required><button>Upload</button></form>`, { script: false }));
  });

  app.post("/upload/:token", d.needSession(false), async (req, res) => {
    const sessionId = String(req.params.token).startsWith("direct.") ? null : uploads.check(String(req.params.token));
    if (!sessionId) return void res.status(410).send(page("Upload", "<h1>Link expired or already used</h1>", { script: false }));
    try {
      const { filename, data } = await readSingleFile(req, store.maxBytes);
      const m = await store.save(data, filename, "upload");
      if (!uploads.complete(sessionId, m.id)) {
        store.delete(m.id);
        return void res.status(410).send(page("Upload", "<h1>Link already used</h1>", { script: false }));
      }
      audit.record("owner", "media.upload", m.id, { mime: m.mime, size: m.size });
      res.send(page("Uploaded", `<h1>Done</h1>${summary(m, "")}`, { script: false }));
    } catch (e) {
      if (!(e instanceof MediaError)) d.logger.error({ err: e }, "upload failed");
      res.status(status(e)).send(page("Upload", `<h1>Upload failed</h1><p class="err">${esc(e instanceof MediaError ? e.message : "Unexpected error")}</p>`, { script: false }));
    }
  });

  // Direct owner upload (used by the dashboard).
  app.post("/media/upload", d.needSession(false), async (req, res) => {
    try {
      const { filename, data } = await readSingleFile(req, store.maxBytes);
      const m = await store.save(data, filename, "upload");
      audit.record("owner", "media.upload", m.id, { mime: m.mime, size: m.size });
      res.status(201).json({ id: m.id, name: m.originalName, mime: m.mime, size: m.size, expiresAt: m.expiresAt });
    } catch (e) {
      res.status(status(e)).json({ error: e instanceof MediaError ? e.message : "Unexpected error" });
    }
  });

  app.get("/media/:id/preview", d.needSession(false), async (req, res) => {
    const m = store.get(String(req.params.id));
    if (!m || m.expiresAt < Date.now()) return void res.status(404).send("Not found");
    try {
      sendMedia(res, m, await store.read(m.id));
    } catch {
      res.status(404).send("Not found");
    }
  });

  app.delete("/media/:id", d.needSession(true), (req, res) => {
    const ok = store.delete(String(req.params.id));
    if (ok) audit.record("owner", "media.delete", String(req.params.id));
    res.status(ok ? 200 : 404).json({ ok });
  });

  // Preview of exactly the attachment(s) of a draft, on the approval page.
  app.get("/approve/:id/media/:mid", d.needSession(false), async (req, res) => {
    const v = messaging.view(String(req.params.id));
    const m = v?.attachments.find((a) => a.id === req.params.mid) && store.get(String(req.params.mid));
    if (!m) return void res.status(404).send("Not found");
    try {
      sendMedia(res, m, await store.read(m.id));
    } catch {
      res.status(404).send("Not found");
    }
  });
  void csrfField;
}
