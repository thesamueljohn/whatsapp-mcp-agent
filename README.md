# WhatsApp Agent

A **private, single-user** WhatsApp connector for AI assistants (Claude, Claude Code, ChatGPT, Codex and any MCP client). You say "send John a message asking if he's free"; the assistant finds the contact, drafts the message, **you approve the exact text in your own browser**, and only then is it sent. Text, images and documents are supported.

It is not a bot, a marketing tool or a multi-user service. No LLM API is used: your AI assistant supplies the intelligence, this server supplies deterministic tools.

> **Unofficial integration.** It uses [Baileys](https://github.com/WhiskeySockets/Baileys), a reverse-engineered WhatsApp Web client. WhatsApp can change its protocol (breaking the connector) and may restrict accounts that it considers automated. Keep usage personal and low-volume. There is no bulk messaging, scraping or evasion functionality, and none will be added. You use this at your own risk.

## How sending stays safe

By default every message needs your approval. In **Dashboard > Settings > Message approval** you can turn approval **off** for hands-off sending: when you ask your assistant to send something, it is prepared and sent without a confirmation step. Turning it off needs a recent sign-in; turning it back on is always immediate. The kill switch, hourly limit, audit log and content-hash check still apply. The trade-off: if your assistant reads a malicious message or file, it could be tricked into sending something you did not ask for. The list below describes the default (approval on).

1. `prepare_message` creates an immutable draft. It **sends nothing**.
2. Only **you**, signed in with a passkey or authenticator code, can approve it, on a page that shows the recipient, text and attachment.
3. The approval is bound to the exact recipient, text and file hashes, is single-use, and expires in 10 minutes. Nothing the AI sends (such as `approved: true`) can authorise a message; the AI's token cannot reach the approval route.
4. `send_approved_message` re-verifies everything inside a database transaction. Repeated calls never send twice. If an outcome is unknown it is reported as `UNKNOWN` and **never retried**.
5. A kill switch in the dashboard blocks all sending instantly.

## Tools exposed over MCP (`https://<your-domain>/mcp`)

`get_connection_status`, `search_contacts`, `search_chats`, `list_recent_chats`, `get_recent_messages`, `search_messages`, `prepare_message`, `send_approved_message`, `get_message_status`, `get_send_history`, `create_upload_session`, `import_media_from_url`, `list_media`. Read-only tools are annotated read-only. Message contents are returned as untrusted data.

OAuth scopes: `whatsapp:read`, `whatsapp:send`, `media:upload`. Administration (pairing, settings, approvals) is **only** available to your signed-in browser session, never to an AI client.

## Local development

Requires Node 24.

```powershell
npm ci --ignore-scripts
npm --prefix dashboard ci --ignore-scripts
copy .env.example .env      # then set DATA_ENCRYPTION_KEY and OWNER_SETUP_TOKEN (see below)
npm run build:all
npm start
```

Generate secrets:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # DATA_ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))" # OWNER_SETUP_TOKEN
```

Useful commands: `npm run typecheck`, `npm run lint`, `npm test`, `npm run dev`. For UI work without touching WhatsApp set `DEV_MOCK_WHATSAPP=1` (refused in production).

## Environment variables

| Variable | Required | Meaning |
|---|---|---|
| `PUBLIC_BASE_URL` | yes | Public origin, e.g. `https://agent.up.railway.app` (must be `https` in production) |
| `DATA_ENCRYPTION_KEY` | yes | 32 random bytes, base64. Encrypts the WhatsApp session, messages, media, OAuth records and backups. **Losing it makes all stored data and backups unreadable.** Keep a copy in a password manager. |
| `OWNER_SETUP_TOKEN` | first run | >= 24 chars. Lets you enrol your authenticator on `/setup`. Ignored after enrolment; you may delete it. |
| `DATA_DIR` | no | Persistent directory (default `./data`; `/data` in Docker) |
| `PORT` | no | Default 3000 |
| `CIMD_ALLOWED_HOSTS` | no | Hosts allowed to supply OAuth client metadata (default `claude.ai,claude.com`) |
| `MAX_UPLOAD_MB` | no | Default 16 |
| `LOG_LEVEL` | no | Default `info` |

Never commit `.env`, `data/`, databases, media, QR codes or tokens (they are git-ignored; CI runs secret scanning).

## Deploy on Railway

Requirements: one **always-on** service and a **persistent volume** at `/data`. Do not enable Serverless / App Sleeping, which would disconnect WhatsApp. Estimated cost: about **US$5-8 per month** (Hobby plan $5 including $5 of usage, plus roughly $0.15/GB-month for the volume). Check current pricing before you start.

```powershell
railway login
railway init                                   # create the project
railway volume add --mount-path /data
railway variable set PUBLIC_BASE_URL=https://<your-domain> DATA_ENCRYPTION_KEY=<key> OWNER_SETUP_TOKEN=<token>
railway domain                                 # generates https://<name>.up.railway.app - then set PUBLIC_BASE_URL to it
railway up
```

Then, in the Railway dashboard: confirm the volume is mounted at `/data`, Serverless is **off**, and there is one replica. To avoid two instances briefly holding the same WhatsApp session during a redeploy, set the deployment overlap to 0 (Railway's `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0`; verify the variable name in Railway's docs) and allow a short draining period.

Deploying from GitHub: connect the repo to the service and enable "wait for CI" so `main` deploys only after CI passes.

### First-time setup

1. Open `https://<domain>/setup`, enter `OWNER_SETUP_TOKEN`, scan the QR with an authenticator app, enter the code.
2. Open `/security` and add a passkey (recommended).
3. Dashboard > **Pairing** > Connect. In WhatsApp: *Settings > Linked devices > Link a device*, scan the QR. The session is stored encrypted on the volume and survives restarts and deploys.
4. Add the connector in your AI client (see `docs/CLIENTS.md`).

### Self-hosting on a VPS

`docker-compose.yml` runs the app plus Caddy for automatic HTTPS. Set `DOMAIN` and the variables above in `.env`, then `docker compose up -d --build`.

## Backups and restore

Every 24 hours the server writes an encrypted, consistent snapshot of the database to `DATA_DIR/backups` (newest 2 kept). Backups use `DATA_ENCRYPTION_KEY`. They live on the same volume, so **also copy them off the volume** (e.g. `railway volume files` / `railway ssh`) to survive volume loss. Media files are temporary and not backed up.

Restore (stop the service first):

```powershell
node dist/cli/restore.js                   # newest backup -> DATA_DIR/app.db (refuses to overwrite)
node dist/cli/restore.js <file> --force    # specific backup, replacing the current database
```

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Dashboard says **LOGGED OUT** | You removed the device in WhatsApp, or WhatsApp revoked it. The server will not retry. Pairing > Re-pair. |
| State **ERROR: Session replaced** | Another instance is using the same session (e.g. overlapping deploy or a second copy). Stop the other one, then Reconnect. |
| Stuck **RECONNECTING** | Network or WhatsApp outage; it backs off up to 60 s. Check `lastError` on the Overview. |
| A send shows **UNKNOWN** | The connection dropped mid-send. Check the chat in WhatsApp, then prepare a new message if needed. It is never auto-retried. |
| Cannot sign in after changing domain | Passkeys are bound to the domain. Use your authenticator code, then add a new passkey. |
| 421 Misdirected request | You reached the server by a hostname other than `PUBLIC_BASE_URL`. |
| Connector cannot authenticate | `PUBLIC_BASE_URL` must exactly match the URL you gave the AI client, over `https`. |

## Security summary

- Authenticator/passkey owner login, lockout, CSRF protection, same-origin checks, `__Host-` secure cookies, security headers, rate limits, audit log.
- Embedded OAuth server ([oidc-provider](https://github.com/panva/node-oidc-provider)): PKCE, audience-bound revocable tokens, dynamic client registration, allow-listed client-metadata fetching.
- Everything sensitive is encrypted at rest (AES-256-GCM): WhatsApp session, message history (opt-in, bounded), uploaded files, OAuth records, backups.
- Uploads: content-sniffed allow-list, size limits, single-use owner-authenticated links, SSRF-safe URL import (private/metadata addresses blocked, DNS-rebinding safe, redirects re-validated).
- Dependencies are exact-pinned with a committed lockfile; CI runs type checks, lint, tests, audits, secret scanning and a container smoke test; Dependabot opens update PRs.

## Known limitations

- Unofficial WhatsApp access (see the warning at the top). Not suitable for anything business-critical.
- Only messages synced to this server are searchable; message history is **off by default** and is never complete.
- Passkey (WebAuthn) support is implemented but has only been tested with automated tests, not every authenticator.
- Google Drive import, video and audio sending are not implemented.
- Single instance and SQLite by design; the storage and WhatsApp layers sit behind interfaces so PostgreSQL or the official WhatsApp API could replace them.

See `docs/ARCHITECTURE.md` for design decisions and `docs/PROGRESS.md` for status.

## Groups, media, scheduling and bulk sends

Ask your assistant in plain words, for example:

- "Send *Rehearsal is at 5* to the Choir group."
- "Send this audio to Tolu as a voice note." (audio, video and documents are uploaded first; non-Opus audio needs `ffmpeg`)
- "Send the choir group this reminder every Saturday at 7am." Manage it under **Scheduled**. It sends only while the server is running; more than 30 minutes late counts as missed.
- "Send *Hi {first_name}, don't forget Sunday* to Ada, Bola and Chi." You must always confirm the list under **Bulk**. Messages go out 30-90 s apart, within the hourly and daily limits; anyone who replies "stop" is skipped.

### Inbox

With history storage on (Settings; encrypted, deleted after the retention period), ask "who is waiting for my reply?". Voice notes in one-to-one chats are transcribed on your computer. Only messages received while it is on are included.

### Drafts and follow-ups

"Draft replies to everyone waiting for me" saves them under **Drafts** in the dashboard, where you edit, send or discard them. "If Tolu has not replied by 5pm, nudge her" sends the nudge only if there is no reply; without a nudge it shows as due. For reminders to yourself use your calendar: WhatsApp does not notify you about your own messages.

### Lists, templates and routines

Save a list ("save Mum, Dad and Tolu as family") or a template, then "send the reminder template to family"; bulk sends still need your confirmation in the dashboard. In apps that support MCP prompts there are ready-made commands: daily brief, draft my replies, follow-ups due and end of day.

### Polls

"Ask the choir group: service at 8am or 10am?" sends a WhatsApp poll (2 to 12 options, one or several choices). Polls can be scheduled like any message, including repeating ones. Ask who voted for what, or have the results posted to the same chat at a time you choose. Votes are read on this server, so only polls sent by this agent can be read. See the **Polls** tab.

### Reactions, replies and deleting

Claude can react to a message with an emoji, reply with a real quote (the quoted words show up in WhatsApp), and delete one of its own messages for everyone within about two days. These follow the same approval, kill switch and rate-limit rules as any message. Reactions and quotes in groups need message history on so the sender can be looked up.

### Events

"Invite the choir group to Saturday rehearsal at 4pm" sends the details and a Yes/No/Maybe poll to that one chat, schedules reminders (a day and an hour before by default) and posts a head count from the votes two hours before. If the invitation cannot be sent, nothing is scheduled.

### Birthdays and other dates

Save dates ("Ada's birthday is 30 December"), and the **occasion greetings** command drafts a message for each one coming up into the Drafts tab for you to review. Nothing is sent without you.

### Link previews

A message with an `https` link gets a preview card (title, description and picture). The server fetches the page itself, public addresses only. If that fails the message is sent without a card.

### Status posts

Claude can post text, a photo, a video or a voice note to your status, now or later, and delete it again. Contacts saved by name see it, except those you exclude under **Settings > Status posts**; you can also name just a few people. There is no confirm step while message approval is off. At most 10 posts a day. People only see it if they have your number saved. Posting to thousands of people is heavy for an unofficial client and can get an account restricted.

### Mentions

In group messages Claude can notify people ("@Ada bring the keys"). Membership is checked at send time; if someone named is not in the group nothing is sent.

### Files people sent you

While message history is on, documents, photos, videos and audio that arrive are indexed, not downloaded. Ask for "the PDF Tolu sent on Monday" and it is fetched into your media library. The index follows the history retention period.

### Alerts on your phone

Install the **ntfy** app, subscribe to a long random topic name, and set `NTFY_URL=https://ntfy.sh/<that-name>` on the server. You are told about disconnections over 5 minutes, re-linking, scheduled messages that were not sent, and follow-ups falling due. Alerts contain no names or message text. Anyone who knows the topic name can read them, so keep it secret. A server that is down cannot report itself; point a free uptime monitor at `/healthz` for that.

### Voice

- **Text to voice note:** Claude can speak text with a built-in synthetic voice (Piper) and send or schedule it as a voice note. It is not your own voice and is never presented as a real recording.
- **Voice replies:** in an automated chat Claude can answer a voice note with a voice note.
- **Transcription:** incoming voice notes in one-to-one chats and automated chats become text (whisper.cpp). Switch it off under **Settings > Voice notes** if memory is tight. Clips over about three minutes are skipped, and nothing runs when less than `WHISPER_MIN_FREE_MB` (default 400) of memory is free.
- The Docker image bundles Whisper (tiny model) and one Piper voice. If a download fails during the build, that feature is simply off. Settings: `WHISPER_PATH`, `WHISPER_MODEL`, `WHISPER_LANGUAGE`, `PIPER_PATH`, `PIPER_MODEL`.

### Sending files from Claude

- **On the server's PC:** only the `Documents/WhatsApp Outbox` folder can be sent from (change with `OUTBOX_DIR`). Claude Code can copy a file there when you ask it to send one.
- **Text it writes:** TXT, Markdown, CSV and calendar invites can be created and sent directly. For Word or PDF, use the outbox or an upload.
- **claude.ai:** turn on code execution with network access under Settings > Capabilities and allow your server's domain. Claude can then push an attached file with a single-use link. If that is blocked, it gives you a sign-in upload link instead.

WhatsApp can restrict numbers that send repetitive or unwanted messages. The limits reduce that risk but cannot remove it.

### Automated chats (Claude Code)

"Chat with Tolu until you find out when she arrives." Claude Code replies for you in that one chat while the session stays open. Limits: one person (no groups), 10 messages and 60 minutes by default, one reply per incoming message, and it stops as soon as you type in the chat yourself. Watch or stop it under **Auto chats**.

In these chats, pictures are handed to Claude to look at, and voice notes are transcribed on your own computer. View-once media is never downloaded. Transcripts can be wrong, especially with mixed languages or noise.

Voice-note transcription needs `ffmpeg`, [whisper.cpp](https://github.com/ggml-org/whisper.cpp/releases) and a model file such as `ggml-base.bin`. Put the model at `data/whisper/ggml-base.bin` and point `WHISPER_PATH` at `whisper-cli`. Optional: `WHISPER_MODEL` (another model file), `WHISPER_LANGUAGE` (default `en`, or `auto`).
