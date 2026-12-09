import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import rateLimit from "express-rate-limit";
import QRCode from "qrcode";
import type Provider from "oidc-provider";
import type { Logger } from "pino";
import type { MessagingService } from "../approvals/messaging.js";
import { SCOPE_LABELS, revokeAllOAuthAccess } from "../auth/oidc.js";
import type { OwnerAuth, OwnerSession } from "../auth/owner.js";
import type { AuditLog } from "../database/audit.js";
import type { Db } from "../database/db.js";
import { OWNER_JS, csrfField, esc, page } from "./pages.js";

export interface OwnerRouteDeps {
  app: Express;
  owner: OwnerAuth;
  provider: Provider;
  messaging: MessagingService;
  audit: AuditLog;
  db: Db;
  publicBaseUrl: string;
  logger: Logger;
}

declare module "express-serve-static-core" {
  interface Request {
    ownerSession?: OwnerSession;
    ownerRaw?: string;
  }
}

const safeNext = (n: unknown): string => (typeof n === "string" && /^\/[A-Za-z0-9/_\-.?=&%]*$/.test(n) && !n.startsWith("//") ? n : "/security");

export interface OwnerGuards {
  needSession: (fresh: boolean) => RequestHandler;
  /** Loads the owner session and enforces same-origin on state-changing requests. */
  load: RequestHandler;
}

export function mountOwnerRoutes(d: OwnerRouteDeps): OwnerGuards {
  const { app, owner, provider, messaging, audit } = d;
  const secure = d.publicBaseUrl.startsWith("https://");
  const COOKIE = secure ? "__Host-wa_owner" : "wa_owner";
  const origin = new URL(d.publicBaseUrl).origin;
  const form = express.urlencoded({ extended: false, limit: "10kb" });
  const json = express.json({ limit: "100kb" });
  const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false });
  const setupLimiter = rateLimit({ windowMs: 60 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false });

  const setCookie = (res: Response, raw: string) =>
    res.cookie(COOKIE, raw, { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: 12 * 3600_000 });
  const noStore: RequestHandler = (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  };

  /** Loads the owner session; for state-changing methods enforces same-origin + CSRF. */
  const load: RequestHandler = (req, res, next) => {
    const raw = req.cookies?.[COOKIE] as string | undefined;
    req.ownerRaw = raw;
    req.ownerSession = owner.getSession(raw) ?? undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const o = req.get("origin");
      if (o && o !== origin) return void res.status(403).send("Cross-origin request refused");
    }
    next();
  };
  const csrfOk = (req: Request) => owner.verifyCsrf(req.ownerRaw, req.get("x-csrf-token") ?? (req.body as Record<string, unknown> | undefined)?._csrf ?? req.query._csrf);
  const needSession = (fresh: boolean): RequestHandler => (req, res, next) => {
    const s = req.ownerSession;
    const wantsJson = req.is("application/json") || req.get("accept")?.includes("application/json");
    if (!s || (fresh && !s.fresh)) {
      if (req.method === "GET" && !req.originalUrl.startsWith("/api")) return void res.redirect(`/login?next=${encodeURIComponent(safeNext(req.originalUrl))}`);
      return void res.status(401).json({ error: wantsJson ? "Please sign in again (fresh authentication required)." : "reauth" });
    }
    if (req.method !== "GET" && req.method !== "HEAD" && !csrfOk(req)) return void res.status(403).json({ error: "Invalid CSRF token" });
    next();
  };

  app.get("/assets/owner.js", (_req, res) => void res.type("application/javascript").set("Cache-Control", "public, max-age=300").send(OWNER_JS));
  app.use(["/setup", "/login", "/logout", "/security", "/interaction", "/approve", "/approvals", "/upload", "/media"], noStore, load);

  // ---------- first-run setup ----------
  app.get("/setup", (req, res) => {
    if (!owner.setupAvailable()) return void res.status(404).send(page("Setup", "<h1>Setup is closed</h1><p class='mut'>An owner is already enrolled, or OWNER_SETUP_TOKEN is not configured.</p>", { script: false }));
    res.send(page("Setup", `<h1>Owner setup</h1><p class="mut">Enter the OWNER_SETUP_TOKEN from your deployment secrets.</p>
<form method="post" action="/setup"><input type="password" name="token" autocomplete="off" required><button>Continue</button></form>`, { script: false }));
  });
  app.post("/setup", setupLimiter, form, (req, res) => {
    const raw = owner.beginSetup(String(req.body?.token ?? ""));
    if (!raw) return void res.status(403).send(page("Setup", "<h1>Setup refused</h1><p class='err'>Wrong token or setup is closed.</p>", { script: false }));
    setCookie(res, raw);
    res.redirect("/setup/totp");
  });
  const renderTotp = async (req: Request, res: Response, notice?: string, status = 200) => {
    const { secret, uri } = owner.beginTotpEnrolment(req.ownerRaw!);
    const qr = await QRCode.toDataURL(uri, { margin: 1, width: 240 });
    res.status(status).send(
      page(
        "Authenticator",
        `<h1>Add an authenticator</h1><p class="mut">Scan with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, ...), then enter the 6-digit code it shows for <b>WhatsApp Agent</b>.</p>
${notice ? `<p class="err" role="alert"><b>${esc(notice)}</b></p>` : ""}
<div class="card"><img class="qr" src="${qr}" alt="TOTP QR code"><p class="mut">Or enter this key manually:</p><pre>${esc(secret)}</pre>
<p class="mut">This key stays the same until you finish, so reloading this page is safe. Use only the newest <b>WhatsApp Agent</b> entry in your app.</p></div>
<form method="post" action="/setup/totp">${csrfField(owner.csrfFor(req.ownerRaw!))}<input name="code" inputmode="numeric" pattern="[0-9 ]{6,7}" maxlength="7" autocomplete="one-time-code" required><button>Confirm</button></form>
<p class="mut">Codes are time-based: make sure your phone's date and time are set to automatic.</p>`,
        { script: false },
      ),
    );
  };
  app.get("/setup/totp", noStore, load, async (req, res) => {
    if (!owner.isSetupSession(req.ownerRaw)) return void res.redirect("/setup");
    await renderTotp(req, res);
  });
  app.post("/setup/totp", noStore, authLimiter, load, form, async (req, res) => {
    if (!owner.isSetupSession(req.ownerRaw) || !csrfOk(req)) return void res.status(403).send("Forbidden");
    const r = owner.confirmTotpEnrolment(req.ownerRaw!, String(req.body?.code ?? ""));
    if (r.status === "ok") {
      setCookie(res, r.session);
      return void res.redirect("/security");
    }
    if (r.status === "expired") return void (await renderTotp(req, res, "That setup key expired, so a new one was generated. Remove the old entry from your app and scan this QR instead.", 400));
    await renderTotp(req, res, "That code was not correct. Wait for the next code in your app and try again.", 400);
  });

  // ---------- login ----------
  app.get("/login", (req, res) => {
    if (!owner.hasCredentials()) return void res.redirect("/setup");
    const next = safeNext(req.query.next);
    res.send(page("Sign in", `<h1>Owner sign-in</h1><div class="card">
${owner.passkeyCount() ? `<button data-action="passkey-login" data-next="${esc(next)}">Sign in with passkey</button><p class="mut">or use your authenticator code</p>` : ""}
<form method="post" action="/login/totp"><input type="hidden" name="next" value="${esc(next)}"><input name="code" inputmode="numeric" pattern="\\d{6}" maxlength="6" autocomplete="one-time-code" placeholder="6-digit code" required><button class="sec">Sign in with code</button></form>
<p id="msg" class="mut"></p></div>`));
  });
  const startSession = (req: Request, res: Response) => {
    owner.destroySession(req.ownerRaw);
    const raw = owner.createSession({ fresh: true });
    setCookie(res, raw);
    audit.record("owner", "owner.login");
  };
  app.post("/login/totp", authLimiter, form, (req, res) => {
    try {
      if (!owner.verifyTotp(String(req.body?.code ?? ""))) return void res.status(401).send(page("Sign in", `<h1>Sign-in failed</h1><p class="err">Invalid code.</p><p><a href="/login">Try again</a></p>`, { script: false }));
    } catch (e) {
      return void res.status(429).send(page("Sign in", `<h1>Locked</h1><p class="err">${esc((e as Error).message)}</p>`, { script: false }));
    }
    startSession(req, res);
    res.redirect(safeNext(req.body?.next));
  });
  app.post("/login/passkey/options", authLimiter, json, async (_req, res) => void res.json(await owner.authenticationOptions()));
  app.post("/login/passkey/verify", authLimiter, json, async (req, res) => {
    try {
      const ok = await owner.verifyAuthentication(String(req.body?.challengeId ?? ""), req.body?.response);
      if (!ok) return void res.status(401).json({ error: "Passkey verification failed" });
    } catch (e) {
      return void res.status(429).json({ error: (e as Error).message });
    }
    startSession(req, res);
    res.json({ ok: true, next: safeNext(req.body?.next) });
  });
  app.post("/logout", form, needSession(false), (req, res) => {
    owner.destroySession(req.ownerRaw);
    res.clearCookie(COOKIE, { path: "/" });
    res.redirect("/login");
  });

  // ---------- security page ----------
  app.get("/security", needSession(false), (req, res) => {
    const t = owner.csrfFor(req.ownerRaw!);
    const fresh = req.ownerSession!.fresh;
    res.send(page("Security", `<h1>Owner security</h1>
<div class="card"><b>Passkeys:</b> ${owner.passkeyCount()}<p class="mut">${fresh ? "Add a passkey for quick, phishing-resistant sign-in." : "Sign in again to change security settings."}</p>
${fresh ? `<button data-action="passkey-register">Add a passkey</button>` : `<a href="/login?next=/security">Re-authenticate</a>`}<p id="msg" class="mut"></p></div>
<div class="card"><b>Connected AI clients</b><p class="mut">Revoke every token and grant issued to Claude, ChatGPT, Codex, etc. They must be re-authorised.</p>
<form method="post" action="/security/revoke-clients">${csrfField(t)}<button class="bad" ${fresh ? "" : "disabled"}>Revoke all client access</button></form></div>
<div class="row"><a href="/approvals"><button class="sec" type="button">Pending approvals</button></a>
<form method="post" action="/logout">${csrfField(t)}<button class="sec">Sign out</button></form></div>`, { csrf: t }));
  });
  app.post("/security/passkey/options", json, needSession(true), async (_req, res) => void res.json(await owner.registrationOptions()));
  app.post("/security/passkey/verify", json, needSession(true), async (req, res) => {
    const ok = await owner.verifyRegistration(String(req.body?.challengeId ?? ""), req.body?.response);
    res.status(ok ? 200 : 400).json(ok ? { ok: true } : { error: "Passkey registration failed" });
  });
  app.post("/security/revoke-clients", form, needSession(true), (_req, res) => {
    revokeAllOAuthAccess(d.db);
    audit.record("owner", "oauth.revoke_all");
    res.redirect("/security");
  });

  // ---------- OAuth interaction (login + consent for MCP clients) ----------
  app.get("/interaction/:uid", async (req, res, next) => {
    try {
      const details = await provider.interactionDetails(req, res);
      const s = req.ownerSession;
      if (!s || !s.fresh) return void res.redirect(`/login?next=${encodeURIComponent(`/interaction/${details.uid}`)}`);
      if (details.prompt.name === "login") {
        // The owner is authenticated (fresh): bind the provider session to the single owner account.
        return void (await provider.interactionFinished(req, res, { login: { accountId: "owner" } }, { mergeWithLastSubmission: false }));
      }
      const client = await provider.Client.find(String(details.params.client_id));
      const scopes = new Set<string>([...String(details.params.scope ?? "").split(" "), ...Object.values((details.prompt.details.missingResourceScopes ?? {}) as Record<string, string[]>).flat()]);
      const redirect = (() => { try { return new URL(String(details.params.redirect_uri)).host; } catch { return "unknown"; } })();
      const t = owner.csrfFor(req.ownerRaw!);
      res.send(page("Authorise client", `<h1>Authorise an AI client?</h1>
<div class="card"><b>${esc(client?.clientName ?? details.params.client_id)}</b><p class="mut">Client ID: ${esc(details.params.client_id)}<br>Returns to: ${esc(redirect)}</p>
<p>It is asking to:</p><ul>${[...scopes].filter((x) => SCOPE_LABELS[x]).map((x) => `<li>${esc(SCOPE_LABELS[x])}</li>`).join("")}</ul>
<p class="mut">Sending a message always still needs your separate approval of that exact message.</p></div>
<form method="post" action="/interaction/${esc(details.uid)}/confirm">${csrfField(t)}<button>Allow</button></form>
<form method="post" action="/interaction/${esc(details.uid)}/abort">${csrfField(t)}<button class="sec">Deny</button></form>`, { script: false }));
    } catch (e) {
      next(e);
    }
  });
  app.post("/interaction/:uid/confirm", form, needSession(true), async (req, res, next) => {
    try {
      const details = await provider.interactionDetails(req, res);
      const accountId = details.session?.accountId ?? "owner";
      const grant = details.grantId ? (await provider.Grant.find(details.grantId))! : new provider.Grant({ accountId, clientId: String(details.params.client_id) });
      const p = details.prompt.details as { missingOIDCScope?: string[]; missingOIDCClaims?: string[]; missingResourceScopes?: Record<string, string[]> };
      if (p.missingOIDCScope) grant.addOIDCScope(p.missingOIDCScope.join(" "));
      if (p.missingOIDCClaims) grant.addOIDCClaims(p.missingOIDCClaims);
      for (const [ind, sc] of Object.entries(p.missingResourceScopes ?? {})) grant.addResourceScope(ind, sc.join(" "));
      const grantId = await grant.save();
      audit.record("owner", "oauth.consent", String(details.params.client_id), { scopes: String(details.params.scope ?? "") });
      await provider.interactionFinished(req, res, { consent: { grantId } }, { mergeWithLastSubmission: true });
    } catch (e) {
      next(e);
    }
  });
  app.post("/interaction/:uid/abort", form, needSession(false), async (req, res, next) => {
    try {
      await provider.interactionFinished(req, res, { error: "access_denied", error_description: "The owner denied the request" }, { mergeWithLastSubmission: false });
    } catch (e) {
      next(e);
    }
  });

  // ---------- message approval ----------
  app.get("/approvals", needSession(false), (req, res) => {
    const list = messaging.listPendingApprovals();
    res.send(page("Approvals", `<h1>Pending approvals</h1>${list.length ? list.map((x) => `<div class="card"><pre>${esc(x.preview)}</pre><a href="/approve/${esc(x.draftId)}"><button type="button">Review</button></a></div>`).join("") : '<p class="mut">Nothing waiting.</p>'}`, { script: false }));
  });
  app.get("/approve/:id", needSession(false), (req, res) => {
    const v = messaging.view(String(req.params.id));
    if (!v) return void res.status(404).send(page("Approve", "<h1>Draft not found</h1>", { script: false }));
    const t = owner.csrfFor(req.ownerRaw!);
    const open = v.status === "AWAITING_APPROVAL";
    const fresh = req.ownerSession!.fresh;
    res.send(page("Approve message", `<h1>Approve this message?</h1>
<div class="card"><p class="mut">Recipient</p><h2 style="margin:.2rem 0">${esc(v.recipient.name)}${v.recipient.isGroup ? " (group)" : ""}</h2><p class="mut">${esc(v.recipient.jid)}</p>
<p class="mut">${v.messageType === "text" ? "Message" : "Caption"}</p><pre>${esc(v.text ?? v.caption ?? "(none)")}</pre>
${v.attachments.map((a) => `<p>Attachment: <b>${esc(a.name)}</b> (${esc(a.mime)}, ${a.size} bytes)${v.messageType === "image" ? `<br><img class="qr" style="width:100%;height:auto;image-rendering:auto" src="/approve/${esc(v.draftId)}/media/${esc(a.id)}" alt="preview">` : ""}</p>`).join("")}
<p class="mut">Status: ${esc(v.status)} - expires ${esc(new Date(v.expiresAt).toLocaleString())}</p></div>
${open ? (fresh ? `<form method="post" action="/approve/${esc(v.draftId)}/approve">${csrfField(t)}<button>Approve and allow sending</button></form>
<form method="post" action="/approve/${esc(v.draftId)}/reject">${csrfField(t)}<button class="sec">Reject</button></form>` : `<p>Please re-authenticate to approve.</p><a href="/login?next=${encodeURIComponent(`/approve/${v.draftId}`)}"><button type="button">Re-authenticate</button></a>`) : '<p class="mut">This draft can no longer be approved.</p>'}`, { script: false }));
  });
  app.post("/approve/:id/approve", form, needSession(true), (req, res) => {
    const r = messaging.approve(String(req.params.id), "owner");
    res.status(r.ok ? 200 : 409).send(page("Approved", r.ok ? "<h1>Approved</h1><p>Tell your AI assistant to go ahead and send it. The approval is single-use and expires in 10 minutes.</p>" : `<h1>Not approved</h1><p class="err">${esc((r as { reason: string }).reason)}</p>`, { script: false }));
  });
  app.post("/approve/:id/reject", form, needSession(true), (req, res) => {
    messaging.reject(String(req.params.id), "owner");
    res.send(page("Rejected", "<h1>Rejected</h1><p>The message will not be sent.</p>", { script: false }));
  });
  const guards: OwnerGuards = { needSession, load };
  // Error handler for this router group (never leak internals).
  app.use(["/setup", "/login", "/security", "/interaction", "/approve"], (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    d.logger.error({ err }, "owner route error");
    res.status(500).send(page("Error", "<h1>Something went wrong</h1><p class='mut'>The request could not be completed. Start again from your AI client.</p>", { script: false }));
  });
  return guards;
}
