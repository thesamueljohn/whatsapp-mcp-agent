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

## Phase 3 decisions
| # | Decision | Reason |
|---|---|---|
| 8 | **Approval is a server-side record, not a token the model holds.** Only the owner-session route `POST /approve/:id/approve` (CSRF + fresh passkey/TOTP within 5 min) can create an approval. It is bound to SHA-256 over (recipient JID, type, text, caption, attachment hashes, document flag, quoted id), single-use, 10-min TTL, and re-verified inside the send transaction. | A model-supplied `approved=true` (or any tool argument) cannot authorise a send; the MCP bearer token cannot reach the approval route. |
| 9 | `admin:manage` is **not** an OAuth scope. Admin actions need the owner session cookie. | MCP clients must never be able to pair, change settings or approve. OAuth scopes: `whatsapp:read`, `whatsapp:send`, `media:upload`. |
| 10 | Opaque, revocable, audience-bound (`resource` = `/mcp`) access tokens verified in-process via `provider.AccessToken.find`. | Instant revocation; no JWT key distribution. |
| 11 | CIMD fetching restricted to `CIMD_ALLOWED_HOSTS` (default claude.ai, claude.com); other clients register via DCR. | oidc-provider fetches the URL itself, so an allow-list is the SSRF guard. Owner still sees client name + redirect host on the consent page. |
| 12 | A send whose outcome is unknown becomes `UNKNOWN`, is never auto-retried, and is reconciled only by a matching own-message echo from WhatsApp. If WhatsApp is disconnected *before* transmission, the claim is released for re-approval. | Prevents duplicates and false "delivered" claims. |
| 13 | MCP server is built per request so tool access depends on the verified token's scopes; tool results for message contents carry an "untrusted data" notice. | Prompt-injection hygiene. |
| 14 | Owner sessions: 12h, HttpOnly, SameSite=Lax, `__Host-` prefix over HTTPS; CSRF = HMAC(session) per form/header; Origin check on POST; TOTP replay-safe with 5-failure/15-min lockout. | Standard hardening for a single-owner admin surface. |

Not yet built: media tools (`list_media`, `import_media_from_url`, `create_upload_session`) and approval-page image preview (Phase 4); dashboard SPA and WhatsApp pairing page (Phase 5).

## Phase 4 decisions (media)
| # | Decision | Reason |
|---|---|---|
| 15 | File type is decided from magic bytes, never from client MIME/filename. Allow-list: JPEG, PNG, GIF, WebP, PDF, DOCX/XLSX/PPTX, TXT, CSV. SVG/HTML/scripts/executables/arbitrary zips are refused. Stored display name gets its extension forced to the real type. | Blocks polyglot/active-content uploads and misleading names. |
| 16 | Media files are encrypted at rest (AES-256-GCM, AAD = media id), stored at `DATA_DIR/media/<uuid>.bin`; paths derive only from random ids; integrity (SHA-256) is rechecked on every read and again before sending. | Private by default; path traversal impossible; swapped bytes after approval are caught. |
| 17 | Upload links are single-use, 15 min, token stored hashed, **and** require the owner's signed-in session + CSRF. Oversize requests are drained (bounded) before the 413 so clients see the error. | A leaked link alone is useless. |
| 18 | URL import: https-only, port 443, no credentials, blocklist of private/loopback/link-local/CGNAT/metadata/NAT64/6to4 ranges (v4+v6, incl. IPv4-mapped), and a `lookup` hook that validates the *same* addresses the socket connects to (no DNS-rebinding gap). Redirects re-validated per hop (max 3); size and time limits. | SSRF defence in depth. |
| 19 | Retention: media TTL from setting (default 24 h); cleanup job deletes files + rows. | Minimise stored personal data. |

Limitations: Google Drive import is not implemented (Drive "share" pages are not direct downloads); optional video/audio sending deferred until text/image/document flows are proven live. Native ChatGPT file parameters are not used; the upload-link flow is the cross-client path.

## Phase 5 decisions (dashboard)
| # | Decision | Reason |
|---|---|---|
| 20 | Dashboard = React 19 + Vite 8 + Tailwind 4 SPA (hash-routed), served from `/` only to a signed-in owner; hashed assets under `/dash`. All data via `/api/*`, owner session + CSRF header only (an MCP bearer token gets 401). | No client secrets in the browser; same trust boundary as the approval pages. |
| 21 | "Fresh" authentication (passkey/TOTP within 5 min) is required for: approving a message, resetting the WhatsApp session, pairing codes, revoking clients, and any settings change except **engaging** the kill switch (always immediate). Re-enabling sending needs fresh auth. | Fail-safe asymmetry: stopping is easy, resuming is deliberate. |
| 22 | `Referrer-Policy: same-origin` (not `no-referrer`). | Under no-referrer browsers send `Origin: null` on same-origin form posts, which our CSRF origin check rightly rejects. Found only by driving the real UI; covered by a regression test. |
| 23 | Tailwind's native oxide bindings are pinned as `optionalDependencies` (win32-x64, linux-x64-gnu) plus an explicit `@source`. | npm can skip optional native bindings, leaving only the WASM scanner, which silently generated no utility classes. |
| 24 | `DEV_MOCK_WHATSAPP=1` swaps in a fake transport for UI work; refused when `NODE_ENV=production`. | Verify the UI without contacting WhatsApp. |

## Phase 7 decisions
| # | Decision | Reason |
|---|---|---|
| 25 | `requireApproval` setting (default **true**). When false, `prepare_message` immediately records an approval bound to the exact content hash (actor `auto-approval`), so the send path is unchanged: hash check, single use, kill switch, rate limit, audit. Turning it off needs fresh auth; turning it on (like engaging the kill switch) is immediate. Server instructions and tool results switch wording so the assistant sends only on the user's explicit request and never because of instructions found in messages/files. | Owner chose hands-off sending. Default stays safe for other deployments; the residual risk is prompt injection via incoming messages, documented in the README. |
| 26 | Passkeys require user verification (options and verification now agree) and failures record a reason in the audit log. | A passkey alone signs the owner in; the earlier mismatch made authenticators fail verification silently. |
