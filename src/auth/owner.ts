import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { generateSecret, generateURI, verifySync } from "otplib";
import type { Db } from "../database/db.js";
import type { AuditLog } from "../database/audit.js";
import { Cipher, randomToken, safeEqual, sha256Hex } from "../security/crypto.js";

const SESSION_TTL_MS = 12 * 3600_000;
const STEPUP_MS = 5 * 60_000;
const CHALLENGE_TTL_MS = 5 * 60_000;
const PENDING_TOTP_MS = 30 * 60_000; // enrolment can take a while: installing an app, switching windows
const MAX_FAILURES = 5;
const LOCKOUT_MS = 15 * 60_000;

export interface OwnerSession {
  idHash: string;
  csrf: string;
  fresh: boolean; // recently re-authenticated with passkey/TOTP
  stepupUntil: number;
}

interface PasskeyData {
  id: string;
  publicKey: string; // base64url
  counter: number;
  transports?: string[];
}

export class OwnerAuth {
  private failures = 0;
  private lockedUntil = 0;
  private readonly challenges = new Map<string, { challenge: string; exp: number; kind: "reg" | "auth" }>();
  private readonly pendingTotp = new Map<string, { secret: string; exp: number }>();
  private readonly csrfKey: Buffer;
  /** Setup sessions are created by the setup token and may only enrol the first TOTP. */
  private readonly setupSessions = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly cipher: Cipher,
    private readonly audit: AuditLog,
    private readonly cfg: { publicBaseUrl: string; setupToken?: string; masterKeyB64: string; now?: () => number },
  ) {
    this.csrfKey = Buffer.from(hkdfSync("sha256", Buffer.from(cfg.masterKeyB64, "base64"), Buffer.alloc(0), "whatsapp-agent/csrf", 32));
  }

  private now(): number {
    return this.cfg.now?.() ?? Date.now();
  }
  private get rpID(): string {
    return new URL(this.cfg.publicBaseUrl).hostname;
  }
  private get origin(): string {
    return new URL(this.cfg.publicBaseUrl).origin;
  }

  // ---------- credentials ----------
  hasCredentials(): boolean {
    return (this.db.prepare("SELECT count(*) n FROM owner_credentials").get() as { n: number }).n > 0;
  }
  private creds(kind: "passkey" | "totp") {
    return (this.db.prepare("SELECT id, data_enc FROM owner_credentials WHERE kind = ?").all(kind) as { id: string; data_enc: string }[]).map((r) => ({
      id: r.id,
      data: JSON.parse(this.cipher.decryptString(r.data_enc, `owner_credentials:${r.id}`)),
    }));
  }
  private saveCred(id: string, kind: "passkey" | "totp", data: unknown): void {
    this.db
      .prepare("INSERT INTO owner_credentials (id, kind, data_enc, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data_enc = excluded.data_enc")
      .run(id, kind, this.cipher.encrypt(JSON.stringify(data), `owner_credentials:${id}`), this.now());
  }
  passkeyCount(): number {
    return this.creds("passkey").length;
  }

  // ---------- lockout ----------
  private checkLock(): void {
    if (this.now() < this.lockedUntil) throw new Error("Too many failed attempts. Try again later.");
  }
  private fail(what: string): false {
    if (++this.failures >= MAX_FAILURES) {
      this.lockedUntil = this.now() + LOCKOUT_MS;
      this.failures = 0;
      this.audit.record("system", "owner.lockout", what);
    }
    this.audit.record("system", "owner.auth.failed", what);
    return false;
  }
  private ok(): true {
    this.failures = 0;
    return true;
  }

  // ---------- sessions ----------
  createSession(opts: { fresh: boolean; setup?: boolean } = { fresh: true }): string {
    const raw = randomToken(32);
    const idHash = sha256Hex(raw);
    const now = this.now();
    this.db
      .prepare("INSERT INTO owner_sessions (id_hash, created_at, last_seen_at, expires_at, stepup_until) VALUES (?, ?, ?, ?, ?)")
      .run(idHash, now, now, now + SESSION_TTL_MS, opts.fresh ? now + STEPUP_MS : 0);
    if (opts.setup) this.setupSessions.add(idHash);
    return raw;
  }

  getSession(raw: string | undefined): OwnerSession | null {
    if (!raw) return null;
    const idHash = sha256Hex(raw);
    const row = this.db.prepare("SELECT expires_at, stepup_until FROM owner_sessions WHERE id_hash = ?").get(idHash) as { expires_at: number; stepup_until: number } | undefined;
    if (!row || row.expires_at < this.now()) return null;
    if (this.setupSessions.has(idHash)) return null; // setup sessions are not full sessions
    this.db.prepare("UPDATE owner_sessions SET last_seen_at = ? WHERE id_hash = ?").run(this.now(), idHash);
    return { idHash, csrf: this.csrfFor(raw), fresh: row.stepup_until > this.now(), stepupUntil: row.stepup_until };
  }

  isSetupSession(raw: string | undefined): boolean {
    return !!raw && this.setupSessions.has(sha256Hex(raw));
  }

  csrfFor(rawSession: string): string {
    return createHmac("sha256", this.csrfKey).update(rawSession).digest("base64url");
  }
  verifyCsrf(rawSession: string | undefined, token: unknown): boolean {
    return !!rawSession && typeof token === "string" && safeEqual(this.csrfFor(rawSession), token);
  }

  grantStepUp(raw: string): void {
    this.db.prepare("UPDATE owner_sessions SET stepup_until = ? WHERE id_hash = ?").run(this.now() + STEPUP_MS, sha256Hex(raw));
  }
  destroySession(raw: string | undefined): void {
    if (!raw) return;
    const h = sha256Hex(raw);
    this.setupSessions.delete(h);
    this.db.prepare("DELETE FROM owner_sessions WHERE id_hash = ?").run(h);
  }
  destroyAllSessions(): void {
    this.db.prepare("DELETE FROM owner_sessions").run();
  }
  purgeExpired(): void {
    this.db.prepare("DELETE FROM owner_sessions WHERE expires_at < ?").run(this.now());
    for (const [k, v] of this.challenges) if (v.exp < this.now()) this.challenges.delete(k);
  }

  // ---------- setup ----------
  setupAvailable(): boolean {
    return !this.hasCredentials() && !!this.cfg.setupToken;
  }
  /** Returns a setup-only session cookie value, or null if the token is wrong / setup is closed. */
  beginSetup(token: string): string | null {
    this.checkLock();
    if (!this.setupAvailable() || !safeEqual(this.cfg.setupToken!, token)) {
      this.fail("setup");
      return null;
    }
    this.ok();
    return this.createSession({ fresh: false, setup: true });
  }

  // ---------- TOTP ----------
  /** Returns the pending secret for this session, creating it only once so reloads never invalidate a scanned QR. */
  beginTotpEnrolment(rawSession: string): { secret: string; uri: string; created: boolean } {
    const key = sha256Hex(rawSession);
    const existing = this.pendingTotp.get(key);
    const reuse = !!existing && existing.exp >= this.now();
    const secret = reuse ? existing.secret : generateSecret();
    this.pendingTotp.set(key, { secret, exp: this.now() + PENDING_TOTP_MS });
    return { secret, uri: generateURI({ issuer: "WhatsApp Agent", label: "owner", secret }), created: !reuse };
  }

  /**
   * Confirms enrolment. `ok` carries the cookie value to use from now on. A wrong code keeps the same pending secret so the
   * owner can simply retry; `expired` means the pending secret lapsed and a new one will be issued.
   */
  confirmTotpEnrolment(rawSession: string, code: string): { status: "ok"; session: string } | { status: "bad_code" | "expired" | "forbidden" } {
    const key = sha256Hex(rawSession);
    const pending = this.pendingTotp.get(key);
    if (!pending || pending.exp < this.now()) return { status: "expired" };
    if (this.hasCredentials() && !this.setupSessions.has(key) && !this.getSession(rawSession)?.fresh) return { status: "forbidden" };
    const r = verifySync({ secret: pending.secret, token: code.replace(/\s/g, ""), epochTolerance: 30 });
    if (!r.valid) {
      this.audit.record("system", "owner.totp.enrol_bad_code");
      return { status: "bad_code" };
    }
    this.saveCred("totp-main", "totp", { secret: pending.secret, lastStep: (r as { timeStep?: number }).timeStep ?? 0 });
    this.pendingTotp.delete(key);
    this.audit.record("owner", "owner.totp.enrolled");
    if (this.setupSessions.has(key)) {
      this.destroySession(rawSession);
      return { status: "ok", session: this.createSession({ fresh: true }) };
    }
    return { status: "ok", session: rawSession };
  }
  verifyTotp(code: string): boolean {
    this.checkLock();
    const [cred] = this.creds("totp");
    if (!cred || !/^\d{6}$/.test(code)) return this.fail("totp");
    const r = verifySync({ secret: cred.data.secret, token: code, epochTolerance: 30 });
    const step = (r as { timeStep?: number }).timeStep ?? 0;
    if (!r.valid || step <= (cred.data.lastStep ?? 0)) return this.fail("totp"); // replay-safe
    this.saveCred(cred.id, "totp", { ...cred.data, lastStep: step });
    return this.ok();
  }

  // ---------- passkeys ----------
  private putChallenge(kind: "reg" | "auth", challenge: string): string {
    const id = randomToken(16);
    this.challenges.set(id, { challenge, exp: this.now() + CHALLENGE_TTL_MS, kind });
    return id;
  }
  private takeChallenge(id: string, kind: "reg" | "auth"): string | null {
    const c = this.challenges.get(id);
    this.challenges.delete(id);
    return c && c.kind === kind && c.exp >= this.now() ? c.challenge : null;
  }

  async registrationOptions() {
    const opts = await generateRegistrationOptions({
      rpName: "WhatsApp Agent",
      rpID: this.rpID,
      userName: "owner",
      userID: new TextEncoder().encode("owner"),
      attestationType: "none",
      excludeCredentials: this.creds("passkey").map((c) => ({ id: c.data.id as string })),
      // A passkey alone signs the owner in, so the authenticator must verify the user (PIN/biometric).
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    });
    return { options: opts, challengeId: this.putChallenge("reg", opts.challenge) };
  }
  async verifyRegistration(challengeId: string, response: RegistrationResponseJSON): Promise<boolean> {
    const challenge = this.takeChallenge(challengeId, "reg");
    if (!challenge) {
      this.audit.record("system", "owner.passkey.register_failed", undefined, { reason: "challenge missing or expired" });
      return false;
    }
    let reason = "not verified";
    const v = await verifyRegistrationResponse({
      response, expectedChallenge: challenge, expectedOrigin: this.origin, expectedRPID: this.rpID, requireUserVerification: true,
    }).catch((e: unknown) => {
      reason = e instanceof Error ? e.message.slice(0, 200) : "error";
      return null;
    });
    if (!v?.verified) {
      // Reason is a library validation message (no secrets); recorded so a failure is diagnosable.
      this.audit.record("system", "owner.passkey.register_failed", undefined, { reason, expectedOrigin: this.origin, rpID: this.rpID });
      return false;
    }
    const c = v.registrationInfo.credential;
    const data: PasskeyData = { id: c.id, publicKey: Buffer.from(c.publicKey).toString("base64url"), counter: c.counter, transports: c.transports };
    this.saveCred(`passkey-${sha256Hex(c.id).slice(0, 16)}`, "passkey", data);
    this.audit.record("owner", "owner.passkey.enrolled");
    return true;
  }
  async authenticationOptions() {
    const opts = await generateAuthenticationOptions({
      rpID: this.rpID,
      userVerification: "required",
      allowCredentials: this.creds("passkey").map((c) => ({ id: c.data.id as string, transports: c.data.transports })),
    });
    return { options: opts, challengeId: this.putChallenge("auth", opts.challenge) };
  }
  async verifyAuthentication(challengeId: string, response: AuthenticationResponseJSON): Promise<boolean> {
    this.checkLock();
    const challenge = this.takeChallenge(challengeId, "auth");
    if (!challenge) return this.fail("passkey");
    const cred = this.creds("passkey").find((c) => c.data.id === response.id);
    if (!cred) return this.fail("passkey");
    const d = cred.data as PasskeyData;
    let reason = "not verified";
    const v = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge, expectedOrigin: this.origin, expectedRPID: this.rpID, requireUserVerification: true,
      credential: { id: d.id, publicKey: Buffer.from(d.publicKey, "base64url"), counter: d.counter, transports: d.transports as never },
    }).catch((e: unknown) => {
      reason = e instanceof Error ? e.message.slice(0, 200) : "error";
      return null;
    });
    if (!v?.verified) {
      this.audit.record("system", "owner.passkey.auth_failed", undefined, { reason });
      return this.fail("passkey");
    }
    this.saveCred(cred.id, "passkey", { ...d, counter: v.authenticationInfo.newCounter });
    return this.ok();
  }

  static randomBytes = randomBytes;
}
