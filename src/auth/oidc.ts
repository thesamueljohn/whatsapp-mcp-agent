import { generateKeyPairSync, hkdfSync, randomUUID } from "node:crypto";
import Provider, { errors, type Adapter, type AdapterPayload, type Configuration } from "oidc-provider";
import type { Db } from "../database/db.js";
import type { Cipher } from "../security/crypto.js";

export const MCP_SCOPES = ["whatsapp:read", "whatsapp:send", "media:upload"] as const;
export const SCOPE_LABELS: Record<string, string> = {
  "whatsapp:read": "Read your WhatsApp contacts, chats and (if enabled) locally stored messages",
  "whatsapp:send": "Prepare WhatsApp messages and send ones you approve",
  "media:upload": "Create upload links and attach files you upload",
  offline_access: "Stay connected without asking you to sign in again",
  openid: "Identify you as the owner",
};

class SqliteAdapter implements Adapter {
  constructor(
    private readonly name: string,
    private readonly db: Db,
    private readonly cipher: Cipher,
  ) {}

  private aad(id: string) {
    return `oauth:${this.name}:${id}`;
  }

  async upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO oauth_records (model, id, payload_enc, grant_id, uid, user_code, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(model, id) DO UPDATE SET payload_enc = excluded.payload_enc, grant_id = excluded.grant_id, uid = excluded.uid, user_code = excluded.user_code, expires_at = excluded.expires_at`,
      )
      .run(this.name, id, this.cipher.encrypt(JSON.stringify(payload), this.aad(id)), payload.grantId ?? null, payload.uid ?? null, payload.userCode ?? null, expiresIn ? Date.now() + expiresIn * 1000 : null);
  }

  private load(row: { id: string; payload_enc: string; expires_at: number | null; consumed_at: number | null } | undefined): AdapterPayload | undefined {
    if (!row) return undefined;
    if (row.expires_at && row.expires_at < Date.now()) return undefined;
    const payload = JSON.parse(this.cipher.decryptString(row.payload_enc, this.aad(row.id))) as AdapterPayload;
    return row.consumed_at ? { ...payload, consumed: Math.floor(row.consumed_at / 1000) } : payload;
  }

  async find(id: string) {
    return this.load(this.db.prepare("SELECT id, payload_enc, expires_at, consumed_at FROM oauth_records WHERE model = ? AND id = ?").get(this.name, id) as never);
  }
  async findByUid(uid: string) {
    return this.load(this.db.prepare("SELECT id, payload_enc, expires_at, consumed_at FROM oauth_records WHERE model = ? AND uid = ?").get(this.name, uid) as never);
  }
  async findByUserCode(code: string) {
    return this.load(this.db.prepare("SELECT id, payload_enc, expires_at, consumed_at FROM oauth_records WHERE model = ? AND user_code = ?").get(this.name, code) as never);
  }
  async destroy(id: string) {
    this.db.prepare("DELETE FROM oauth_records WHERE model = ? AND id = ?").run(this.name, id);
  }
  async revokeByGrantId(grantId: string) {
    this.db.prepare("DELETE FROM oauth_records WHERE grant_id = ?").run(grantId);
  }
  async consume(id: string) {
    this.db.prepare("UPDATE oauth_records SET consumed_at = ? WHERE model = ? AND id = ?").run(Date.now(), this.name, id);
  }
}

function loadOrCreateSigningKey(db: Db, cipher: Cipher) {
  const row = db.prepare("SELECT value_enc FROM secrets WHERE name = 'oidc-signing-jwk'").get() as { value_enc: string } | undefined;
  if (row) return JSON.parse(cipher.decryptString(row.value_enc, "secrets:oidc-signing-jwk"));
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: randomUUID(), use: "sig", alg: "ES256" };
  db.prepare("INSERT INTO secrets (name, value_enc, created_at) VALUES ('oidc-signing-jwk', ?, ?)").run(cipher.encrypt(JSON.stringify(jwk), "secrets:oidc-signing-jwk"), Date.now());
  return jwk;
}

export interface OidcOptions {
  issuer: string;
  mcpUrl: string;
  cimdAllowedHosts: string[];
  masterKeyB64: string;
  db: Db;
  cipher: Cipher;
}

export function createOidcProvider(o: OidcOptions): Provider {
  const cookieKey = hkdfSync("sha256", Buffer.from(o.masterKeyB64, "base64"), Buffer.alloc(0), "whatsapp-agent/oidc-cookies", 32);
  const hostAllowed = (url: string) => {
    try {
      const u = new URL(url);
      return u.protocol === "https:" && o.cimdAllowedHosts.includes(u.hostname.toLowerCase());
    } catch {
      return false;
    }
  };

  const config: Configuration = {
    adapter: class extends SqliteAdapter {
      constructor(name: string) {
        super(name, o.db, o.cipher);
      }
    },
    jwks: { keys: [loadOrCreateSigningKey(o.db, o.cipher)] },
    scopes: ["openid", "offline_access", ...MCP_SCOPES],
    claims: { openid: ["sub"] },
    clientDefaults: { grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", application_type: "native", id_token_signed_response_alg: "ES256" },
    pkce: { required: () => true },
    findAccount: async (_ctx, id) => ({ accountId: id, claims: async () => ({ sub: id }) }),
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    cookies: { keys: [Buffer.from(cookieKey).toString("base64url")] },
    ttl: {
      AccessToken: 3600,
      AuthorizationCode: 60,
      RefreshToken: 14 * 24 * 3600,
      Grant: 14 * 24 * 3600,
      Session: 14 * 24 * 3600,
      Interaction: 15 * 60,
      ClientCredentials: 600,
    },
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: true },
      revocation: { enabled: true },
      clientIdMetadataDocument: {
        enabled: true,
        ack: "draft-03",
        // The provider fetches this URL itself, so only allow-listed https hosts (no SSRF to internal networks).
        allowFetch: async (_ctx: unknown, clientId: string) => hostAllowed(clientId),
      },
      resourceIndicators: {
        enabled: true,
        defaultResource: async () => o.mcpUrl,
        useGrantedResource: async () => true,
        getResourceServerInfo: async (_ctx, resourceIndicator) => {
          if (resourceIndicator !== o.mcpUrl) throw new errors.InvalidTarget();
          return { scope: MCP_SCOPES.join(" "), audience: o.mcpUrl, accessTokenTTL: 3600, accessTokenFormat: "opaque" };
        },
      },
    } as Configuration["features"],
  };

  const provider = new Provider(o.issuer, config);
  provider.proxy = true; // behind Railway's TLS-terminating proxy
  return provider;
}

/** Revokes every issued grant/token/session (owner "revoke all clients"). Registered clients remain. */
export function revokeAllOAuthAccess(db: Db): void {
  db.prepare("DELETE FROM oauth_records WHERE model IN ('AccessToken','RefreshToken','AuthorizationCode','Grant','Session','Interaction')").run();
}

export interface AuthorizedClient {
  clientId: string;
  name: string;
  grantedAt: number;
  scopes: string[];
}

/** Lists clients the owner has authorised (one entry per client), newest first. */
export function listAuthorizedClients(db: Db, cipher: Cipher): AuthorizedClient[] {
  const grants = db.prepare("SELECT id, payload_enc FROM oauth_records WHERE model = 'Grant' AND (expires_at IS NULL OR expires_at > ?)").all(Date.now()) as { id: string; payload_enc: string }[];
  const byClient = new Map<string, AuthorizedClient>();
  for (const g of grants) {
    const p = JSON.parse(cipher.decryptString(g.payload_enc, `oauth:Grant:${g.id}`)) as { clientId?: string; iat?: number; resources?: Record<string, string> };
    if (!p.clientId) continue;
    const scopes = Object.values(p.resources ?? {}).flatMap((s) => s.split(" ")).filter((s) => (MCP_SCOPES as readonly string[]).includes(s));
    const prev = byClient.get(p.clientId);
    const grantedAt = (p.iat ?? 0) * 1000;
    if (prev) {
      prev.scopes = [...new Set([...prev.scopes, ...scopes])];
      prev.grantedAt = Math.max(prev.grantedAt, grantedAt);
      continue;
    }
    const row = db.prepare("SELECT payload_enc FROM oauth_records WHERE model = 'Client' AND id = ?").get(p.clientId) as { payload_enc: string } | undefined;
    const meta = row ? (JSON.parse(cipher.decryptString(row.payload_enc, `oauth:Client:${p.clientId}`)) as { client_name?: string }) : undefined;
    byClient.set(p.clientId, { clientId: p.clientId, name: meta?.client_name ?? p.clientId, grantedAt, scopes });
  }
  return [...byClient.values()].sort((a, b) => b.grantedAt - a.grantedAt);
}

/** Revokes every grant, token and session belonging to one client. */
export function revokeClient(db: Db, cipher: Cipher, clientId: string): number {
  const grants = db.prepare("SELECT id, payload_enc FROM oauth_records WHERE model = 'Grant'").all() as { id: string; payload_enc: string }[];
  let n = 0;
  for (const g of grants) {
    const p = JSON.parse(cipher.decryptString(g.payload_enc, `oauth:Grant:${g.id}`)) as { clientId?: string };
    if (p.clientId !== clientId) continue;
    db.prepare("DELETE FROM oauth_records WHERE grant_id = ? OR (model = 'Grant' AND id = ?)").run(g.id, g.id);
    n++;
  }
  return n;
}
