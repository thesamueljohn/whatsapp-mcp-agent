import express, { type Express, type RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import QRCode from "qrcode";
import { z } from "zod";
import { listAuthorizedClients, revokeAllOAuthAccess, revokeClient } from "../auth/oidc.js";
import type { Services } from "../services.js";
import { normalizePhone } from "../whatsapp/phone.js";
import type { OwnerGuards } from "./owner-routes.js";

const settingsPatch = z
  .object({
    historySyncEnabled: z.boolean(),
    messageRetentionDays: z.number().int().min(1).max(365),
    mediaRetentionHours: z.number().int().min(1).max(168),
    sendingDisabled: z.boolean(),
    requireApproval: z.boolean(),
    maxSendsPerHour: z.number().int().min(1).max(200),
    maxBatchSize: z.number().int().min(1).max(200),
    maxBulkPerDay: z.number().int().min(1).max(500),
    defaultRegion: z.string().regex(/^[A-Z]{2}$/),
    voiceTranscription: z.boolean(),
    purgeHistory: z.boolean(),
  })
  .partial()
  .strict();

/** JSON API for the dashboard. Owner session only (never an MCP bearer token); CSRF header on writes. */
export function mountApi(app: Express, s: Services, g: OwnerGuards, mcpUrl: string): void {
  const read = g.needSession(false);
  const fresh = g.needSession(true);
  const noStore: RequestHandler = (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  };
  app.use("/api", noStore, g.load, rateLimit({ windowMs: 15 * 60_000, limit: 1500, standardHeaders: true, legacyHeaders: false }), express.json({ limit: "100kb" }));

  app.get("/api/me", read, (req, res) => void res.json({ csrf: req.ownerSession!.csrf, fresh: req.ownerSession!.fresh, freshUntil: req.ownerSession!.stepupUntil }));

  app.get("/api/overview", read, (_req, res) => {
    const c = s.connection.status();
    res.json({
      connection: { state: c.state, pairingRequired: c.pairingRequired, lastConnectedAt: c.lastConnectedAt, reconnectAttempt: c.reconnectAttempt, lastError: c.lastError },
      mcpUrl,
      sendingDisabled: s.settings.get("sendingDisabled"),
      requireApproval: s.settings.get("requireApproval"),
      pendingApprovals: s.messaging.listPendingApprovals().length,
      recent: s.messaging.history(5),
      directory: s.directory.counts(),
      historySyncEnabled: s.settings.get("historySyncEnabled"),
      health: { database: "ok", uptimeSeconds: Math.round(process.uptime()) },
    });
  });

  // ---- WhatsApp pairing & connection ----
  app.get("/api/whatsapp/status", read, (_req, res) => void res.json(s.connection.status()));
  app.get("/api/whatsapp/qr", read, async (_req, res) => {
    const qr = s.connection.getQr();
    res.json({ qr: qr ? await QRCode.toDataURL(qr, { margin: 1, width: 300, errorCorrectionLevel: "L" }) : null, state: s.connection.status().state });
  });
  const action = (name: string, run: () => Promise<unknown>, needFresh: boolean): [string, RequestHandler, RequestHandler] => [
    `/api/whatsapp/${name}`,
    needFresh ? fresh : read,
    async (_req, res) => {
      await run();
      s.audit.record("owner", `whatsapp.${name}`);
      res.json(s.connection.status());
    },
  ];
  app.post(...action("start", () => s.connection.start(), false));
  app.post(...action("reconnect", () => s.connection.reconnect(), false));
  app.post(...action("disconnect", () => s.connection.disconnect(), false));
  app.post(...action("reset", () => s.connection.resetSession(), true));
  app.post("/api/whatsapp/pairing-code", fresh, async (req, res) => {
    const e164 = normalizePhone(String(req.body?.phone ?? ""), s.settings.get("defaultRegion") as "NG");
    if (!e164) return void res.status(400).json({ error: "Enter a valid phone number" });
    try {
      res.json({ code: await s.connection.requestPairingCode(e164.replace("+", "")) });
    } catch (e) {
      res.status(409).json({ error: (e as Error).message });
    }
  });

  // ---- contacts, groups, aliases ----
  app.get("/api/contacts", read, (req, res) => {
    const q = String(req.query.q ?? "").slice(0, 100);
    res.json({
      results: q ? s.directory.search(q, { limit: 25 }) : [],
      recent: s.directory.listRecentChats(25),
      counts: s.directory.counts(),
      aliases: s.directory.listAliases(),
      sync: { historyEnabled: s.settings.get("historySyncEnabled"), note: "Only contacts and chats synced to this server are listed; this is not your complete WhatsApp history." },
    });
  });
  app.put("/api/aliases", read, (req, res) => {
    const p = z.object({ alias: z.string().trim().min(1).max(50), jid: z.string().regex(/^[\w.:-]+@(s\.whatsapp\.net|g\.us|lid)$/) }).safeParse(req.body);
    if (!p.success) return void res.status(400).json({ error: "Invalid alias or recipient" });
    s.directory.setAlias(p.data.alias, p.data.jid);
    s.audit.record("owner", "alias.set", p.data.alias);
    res.json({ aliases: s.directory.listAliases() });
  });
  app.delete("/api/aliases/:alias", read, (req, res) => {
    const ok = s.directory.deleteAlias(String(req.params.alias));
    if (ok) s.audit.record("owner", "alias.delete", String(req.params.alias));
    res.status(ok ? 200 : 404).json({ aliases: s.directory.listAliases() });
  });

  // ---- media ----
  app.get("/api/media", read, (_req, res) => void res.json({ items: s.mediaStore.list(50), maxBytes: s.mediaStore.maxBytes }));
  app.post("/api/upload-link", read, (_req, res) => {
    s.audit.record("owner", "media.upload_session");
    res.json(s.uploads.create());
  });

  // ---- approvals ----
  app.get("/api/approvals", read, (_req, res) => void res.json({ pending: s.messaging.listPendingApprovals() }));
  app.post("/api/approvals/:id/approve", fresh, (req, res) => {
    const r = s.messaging.approve(String(req.params.id), "owner");
    res.status(r.ok ? 200 : 409).json(r);
  });
  app.post("/api/approvals/:id/reject", read, (req, res) => {
    res.json({ ok: s.messaging.reject(String(req.params.id), "owner") });
  });

  // ---- scheduled messages ----
  app.get("/api/schedules", read, (_req, res) => void res.json({ items: s.scheduler.list() }));
  app.post("/api/schedules/:id/approve", fresh, (req, res) => {
    const ok = s.scheduler.approve(String(req.params.id), "owner");
    res.status(ok ? 200 : 409).json({ ok });
  });
  app.post("/api/schedules/:id/cancel", read, (req, res) => void res.json({ ok: s.scheduler.cancel(String(req.params.id), "owner") }));

  // ---- bulk batches ----
  app.get("/api/batches", read, (_req, res) => void res.json({ items: s.batches.list() }));
  app.post("/api/batches/:id/confirm", fresh, (req, res) => {
    const r = s.batches.confirm(String(req.params.id), Number(req.body?.count), "owner");
    res.status(r.ok ? 200 : 409).json(r.ok ? r : { ...r, error: r.reason });
  });
  app.post("/api/batches/:id/resume", fresh, (req, res) => void res.json({ ok: s.batches.resume(String(req.params.id), "owner") }));
  app.post("/api/batches/:id/pause", read, (req, res) => void res.json({ ok: s.batches.pause(String(req.params.id), "owner") }));
  app.post("/api/batches/:id/cancel", read, (req, res) => void res.json({ ok: s.batches.cancel(String(req.params.id), "owner") }));

  // ---- automated conversations ----
  app.get("/api/conversations", read, (_req, res) => void res.json({ items: s.conversations.list().map((c) => ({ ...c, transcript: s.conversations.transcript(c.conversationId) })) }));
  app.post("/api/conversations/:id/approve", fresh, async (req, res) => {
    const ok = await s.conversations.approve(String(req.params.id), "owner");
    res.status(ok ? 200 : 409).json({ ok });
  });
  app.post("/api/conversations/:id/stop", read, (req, res) => void res.json({ ok: s.conversations.end(String(req.params.id), "owner") }));

  // ---- drafted replies and follow-ups ----
  app.get("/api/assistant", read, (_req, res) => void res.json({ drafts: s.assistant.drafts(), followUps: s.assistant.followUps() }));
  app.post("/api/reply-drafts/:id/send", read, async (req, res) => {
    const text = (req.body as { text?: unknown } | undefined)?.text;
    if (typeof text !== "string" || !text.trim() || text.length > 4000) return void res.status(400).json({ error: "Write a message first" });
    const r = await s.assistant.sendDraft(String(req.params.id), text);
    res.status(r.ok ? 200 : 409).json(r.ok ? r : { error: r.reason });
  });
  app.post("/api/reply-drafts/:id/discard", read, (req, res) => void res.json({ ok: s.assistant.discardDraft(String(req.params.id)) }));
  app.post("/api/follow-ups/:id/close", read, (req, res) => void res.json({ ok: s.assistant.closeFollowUp(String(req.params.id), "owner") }));

  app.get("/api/status-audience", read, (_req, res) => void res.json({ viewers: s.statusAudience.viewers().length, excluded: s.statusAudience.excluded() }));
  app.post("/api/status-audience", read, (req, res) => {
    const body = z.object({ add: z.string().min(1).max(100).optional(), remove: z.string().min(1).max(100).optional() }).strict().safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: "Give a name or number" });
    const r = s.statusAudience.update({ add: body.data.add ? [body.data.add] : [], remove: body.data.remove ? [body.data.remove] : [] });
    if (r.status !== "ok") return void res.status(400).json({ error: r.problems.join("; ") });
    res.json(r);
  });

  app.get("/api/polls", read, (_req, res) => void res.json({ polls: s.polls.list(30, true) }));

  // ---- settings ----
  app.get("/api/settings", read, (_req, res) => void res.json(s.settings.all()));
  app.patch("/api/settings", read, (req, res, next) => {
    const p = settingsPatch.safeParse(req.body);
    if (!p.success) return void res.status(400).json({ error: "Invalid settings", issues: p.error.issues.map((i) => i.path.join(".")) });
    // Tightening is always allowed immediately (engage the kill switch, turn approval back ON); loosening or any
    // other change needs fresh authentication.
    const keys = Object.keys(p.data);
    const onlyKill = keys.length > 0 && keys.every((k) => (k === "sendingDisabled" && p.data.sendingDisabled === true) || (k === "requireApproval" && p.data.requireApproval === true));
    if (!onlyKill && !req.ownerSession!.fresh) return void res.status(401).json({ error: "reauth" });
    void next;
    const { purgeHistory, ...values } = p.data;
    for (const [k, v] of Object.entries(values)) {
      s.settings.set(k as never, v as never);
      s.audit.record("owner", "settings.change", k, { value: v });
    }
    if (values.historySyncEnabled === false && purgeHistory) {
      s.history.clear();
      s.files.clear();
      s.audit.record("owner", "history.purge");
    }
    res.json(s.settings.all());
  });

  // ---- authorised AI clients ----
  app.get("/api/clients", read, (_req, res) => void res.json({ clients: listAuthorizedClients(s.db, s.cipher) }));
  app.post("/api/clients/:clientId/revoke", fresh, (req, res) => {
    const n = revokeClient(s.db, s.cipher, String(req.params.clientId));
    s.audit.record("owner", "oauth.revoke_client", String(req.params.clientId));
    res.json({ revoked: n });
  });
  app.post("/api/clients/revoke-all", fresh, (_req, res) => {
    revokeAllOAuthAccess(s.db);
    s.audit.record("owner", "oauth.revoke_all");
    res.json({ ok: true });
  });

  app.get("/api/audit", read, (req, res) => void res.json({ items: s.audit.recent(Math.min(Number(req.query.limit) || 50, 200)) }));
}
