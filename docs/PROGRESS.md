# Progress

## Phase 1 — Foundation (done locally, not yet pushed)
- [x] Repo init, strict TS 6.0, ESLint 10, Vitest 5, exact-pinned deps + lockfile
- [x] Env validation (Zod), AES-256-GCM cipher, redacting pino logger
- [x] SQLite WAL + migrations (full schema)
- [x] `/mcp` spike (tool `ping`) verified with a 2025-era client over HTTP; `/healthz`, `/readyz`
- [ ] Verify the 2026-07-28 (modern, stateless) request path and MCP Inspector / Claude Code against the spike
- [ ] CI workflow, Dockerfile (Docker is not installed locally; verified in CI)

## Phase 2 — WhatsApp engine (done locally, not yet pushed)
- [x] Baileys pinned at exact 7.0.2 (7.1.x/7.2.0 are <1 week old; revisit after soak)
- [x] Encrypted SQLite auth store covering all v7 key types (round-trip + wrong-key tests)
- [x] Connection state machine: single socket, backoff+jitter, no retry after logout/replaced, QR in memory only, pairing-cycle cap
- [x] Contacts directory: LID<->PN merge, NG normalisation, aliases, never guesses between candidates; opt-in encrypted history
- [x] Composition root, /whatsapp/health, graceful shutdown; 34 tests pass
- [ ] Real pairing + live socket test (needs owner; requires auth-protected pairing page from Phases 3/5)
- [ ] Send/ack reconciliation and idempotency (Phase 3 MessagingService)

## Phase 3 — Auth + MCP (done locally, not yet pushed)
- [x] MessagingService: immutable hash-bound drafts, owner-only approval, single-use approvals, idempotency, kill switch, hourly limit, UNKNOWN handling, ack monotonicity, reconciliation
- [x] 10 MCP tools with correct annotations and per-token scope checks (media tools arrive in Phase 4)
- [x] Embedded oidc-provider: DCR, CIMD (allow-listed), PKCE S256, RFC 8707 audience, revocation; discovery + RFC 9728 metadata
- [x] Owner setup (token -> TOTP), login (TOTP; passkey code written), step-up, lockout, CSRF, consent + approval pages
- [x] End-to-end tests: full OAuth flow -> MCP -> approval -> send; 67 tests pass
- [ ] Passkey (WebAuthn) flow is implemented but untested in a real browser/authenticator
- [ ] Verify with real clients (Claude, Claude Code, Codex) after deployment

## Phase 4 — Media (done locally, not yet pushed)
- [x] Content-sniffing validation, encrypted media store, TTL cleanup, integrity checks
- [x] SSRF-safe URL import (unit-tested blocklist, rebinding-safe lookup, redirect re-validation, size/time limits)
- [x] Single-use upload links + owner-authenticated upload page; owner direct upload endpoint
- [x] MCP tools: create_upload_session, import_media_from_url, list_media (13 tools total)
- [x] Image (with caption), PDF and image-as-document sending verified end-to-end with the mock transport; approval page shows exact attachment preview; 116 tests pass
- [ ] Live send of image/PDF to a real WhatsApp account (needs pairing)
- [ ] Google Drive import, video/audio (deferred)

## Phase 5 — Dashboard (done locally, not yet pushed)
- [x] Owner JSON API (overview, pairing QR/code, connect/reconnect/disconnect/reset, contacts+aliases, media, approvals, settings, clients, audit) with CSRF + fresh-auth rules
- [x] SPA: Overview, Pairing, Contacts, Media, Approvals, Settings (kill switch, retention, limits, client revocation, audit); verified in a real browser at desktop and 375px mobile widths, no horizontal overflow
- [x] Bugs found by real-browser run and fixed: Origin: null under no-referrer; TOTP enrolment window; Tailwind scanner
- [x] 135 tests pass
- [ ] Passkey registration/login still untested with a real authenticator
- [ ] Encrypted backups + restore script (Phase 6)

## Phase 6 — Deployment artefacts (done locally; NOT yet pushed or deployed)
- [x] Encrypted daily backups (VACUUM INTO + AES-GCM, keep 7) and restore CLI, tested (wrong key, tamper, non-db, overwrite refusal)
- [x] Dockerfile (multi-stage, non-root, healthcheck, exec-form CMD), docker-compose + Caddy for VPS, railway.toml, .dockerignore
- [x] CI: typecheck, lint, tests, build, dashboard build, npm audit, gitleaks, container smoke test; Dependabot
- [x] Production Host guard (421) so OAuth metadata can only use the configured domain
- [x] README: setup, env vars, Railway + VPS deploy, backups, troubleshooting, limitations
- [x] Fixed: .gitignore `media/` had excluded src/media from every commit; patterns now anchored
- [x] Pushed to private repo github.com/thesamueljohn/whatsapp-mcp-agent (owner-approved). CI green on main: Linux install, typecheck, lint, 140 tests, dashboard build, audits, gitleaks, Docker build + container smoke test incl. clean SIGTERM exit
- [x] CI initially failed on invalid flow-style YAML (`${{ }}` inside {}); fixed
- [ ] Railway provisioning (needs owner cost approval)

## Blockers / needs owner
- GitHub repo creation, Railway provisioning (cost approval), WhatsApp pairing, passkey enrollment, any real send.
