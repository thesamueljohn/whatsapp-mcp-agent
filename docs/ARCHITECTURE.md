# Architecture

See the approved plan for full rationale. This file records decisions as they are made.

## Shape
One long-running Node 24 process (Express 5) hosts: the MCP endpoint (`/mcp`), an embedded OAuth/OIDC authorization server, the dashboard API + SPA, upload routes, the Baileys socket and background jobs. SQLite (WAL) lives on the persistent volume (`DATA_DIR`, `/data` on Railway). No Redis, queues or microservices.

## Decisions
| # | Decision | Reason |
|---|---|---|
| 1 | MCP TS SDK **v2** (`@modelcontextprotocol/server`, `/express`, `/node`), exact-pinned | v1 is maintenance-only; v2 `createMcpHandler` serves both 2026-07-28 and 2025-era clients (stateless fallback). |
| 2 | TypeScript **6.0.x**, not 7 | `typescript-eslint` 8.75 supports `<6.1.0`. Revisit when it supports 7. |
| 3 | Embedded `oidc-provider` as authorization server; DCR + CIMD + PKCE + resource indicators | Certified, maintained library; no custom OAuth. Chosen by owner. |
| 4 | Owner login by WebAuthn passkey, TOTP fallback | Phishing-resistant; usable from a phone. Chosen by owner. |
| 5 | `/mcp` must not sit behind `express.json()` | The SDK handler reads and size-limits the body itself. |
| 6 | Sensitive columns encrypted with AES-256-GCM (`src/security/crypto.ts`), AAD binds ciphertext to its row context | Authenticated encryption at rest; key lives in env, not in the DB. |
| 7 | Transport interface between business logic and Baileys | Allows a mock in tests and a future official WhatsApp API. |

## Schema
`migrations/001_init.sql`: settings, wa_auth, contacts, chats, messages (opt-in), recipient_aliases, media, upload_sessions, drafts, approvals, outgoing_messages, idempotency_keys, owner_credentials, oauth_records, audit_log.
