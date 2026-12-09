# Progress

## Phase 1 — Foundation (done locally, not yet pushed)
- [x] Repo init, strict TS 6.0, ESLint 10, Vitest 5, exact-pinned deps + lockfile
- [x] Env validation (Zod), AES-256-GCM cipher, redacting pino logger
- [x] SQLite WAL + migrations (full schema)
- [x] `/mcp` spike (tool `ping`) verified with a 2025-era client over HTTP; `/healthz`, `/readyz`
- [ ] Verify the 2026-07-28 (modern, stateless) request path and MCP Inspector / Claude Code against the spike
- [ ] CI workflow, Dockerfile (Docker is not installed locally; verified in CI)

## Blockers / needs owner
- GitHub repo creation, Railway provisioning (cost approval), WhatsApp pairing, passkey enrollment, any real send.
