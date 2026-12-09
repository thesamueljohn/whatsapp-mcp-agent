import { OAuthError, OAuthErrorCode, type AuthInfo } from "@modelcontextprotocol/server";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/express";
import type Provider from "oidc-provider";
import { MCP_SCOPES } from "./oidc.js";

/** Verifies opaque access tokens issued by our own authorization server (revocable, audience-bound). */
export function createTokenVerifier(provider: Provider, mcpUrl: string): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const at = await provider.AccessToken.find(token);
      if (!at || at.isExpired) throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid or expired token");
      const aud = Array.isArray(at.aud) ? at.aud : at.aud ? [at.aud] : [];
      if (!aud.includes(mcpUrl)) throw new OAuthError(OAuthErrorCode.InvalidToken, "Token audience mismatch");
      const scopes = (at.scope ?? "").split(" ").filter((s) => (MCP_SCOPES as readonly string[]).includes(s));
      return { token, clientId: at.clientId ?? "unknown", scopes, expiresAt: at.exp, resource: new URL(mcpUrl), extra: { accountId: at.accountId } };
    },
  };
}
