# Nexus

[简体中文](README.md) · **English**

[![Version](https://img.shields.io/badge/version-1.10.7-5b5bd6)](https://github.com/lisheng76/nexus/releases)
[![Tests](https://img.shields.io/badge/tests-11%2F11%20passing-1f9d6b)](tests)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.5-339933)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-9.12.3-f69220)](https://pnpm.io)
[![Port](https://img.shields.io/badge/default%20port-8091-blue)](apps/gateway/src/main.ts)

Nexus is a **Cordis-based**, multi-agent, multi-user collaboration workspace and chat platform. It bundles direct and group chat, CLI/remote agents, LLM providers with per-agent model selection, TTS playback, per-user workspaces with version snapshots, friends and external channels, third-party plugin installation, and a desktop/mobile responsive web UI.

---

## Table of Contents

- [Highlights](#highlights)
- [Architecture](#architecture)
- [Repository Layout](#repository-layout)
- [Quick Start](#quick-start)
- [Environment Variables](#environment-variables)
- [Data Directory](#data-directory)
- [Agent Adapters](#agent-adapters)
- [Message Rendering & Actions](#message-rendering--actions)
- [Responsive Web UI](#responsive-web-ui)
- [API Overview](#api-overview)
- [Plugin System](#plugin-system)
- [Development & Testing](#development--testing)
- [Security Notes](#security-notes)
- [Release History](#release-history)
- [Known Limitations](#known-limitations)

---

## Highlights

**[li agent handbook (Chinese)](docs/li-agent.md)** · [Release notes](CHANGELOG.md)

Select **li agent** in a new chat and choose a model that supports tool calls. Ask it to inspect files, split independent tasks, verify outputs and save reusable procedures. Each request gets up to five relevant skill summaries. The agent loads full instructions on demand. Open `li-library.md` in your personal workspace to review usage and maintenance results.

### Accounts, RBAC & Security
- Local accounts with Argon2id password hashing, HttpOnly session cookies, and personal API tokens (`nx_…`, shown once)
- `superadmin` / `user` roles and per-user agent grants
- `system` vs `user` resource scopes (agents, LLM providers, plugin settings, etc.)
- Admin-controlled self-registration switch and optional registration approval
- Audit log for sign-ins and administrative operations
- Provider keys and other secrets encrypted at rest with **AES-256-GCM**

### Direct Chat
- Create/rename/delete sessions; SSE streaming for thinking, text, and tool calls; abort runs
- Attachments (images, audio, video, HTML, PDF, CSV, JSON, text, …)
- **`#` workspace-file context**: pick files from the current workspace; server-validated content is inlined into the prompt
- **`/` slash menu**: lists available agents and commands (`/new`, `/stop`, `/clear`, `/help`), with instant agent switching for the current session
- **Long-running tasks**: agent adapters have **no default run timeout** (no more `nexus timeout`); set `config.timeoutSeconds` explicitly to enable a limit (unset/0 means unlimited). Running sessions show a blue blinking dot next to the title instead of text.
- **Mobile polish**: more compact bottom navigation buttons; the remove `×` button on group member chips (including agents) is always visible and tappable on phones; single-row horizontally scrolling session strips.
- **Switch agent in the current session**: picking another agent in the direct-chat dropdown (or `/agent`) keeps existing messages; the next message carries prior user/assistant turns as context into the new agent
- Send follow-ups to a running li task without losing completed steps. Other adapters queue messages.
- Generated/changed workspace files are attached to assistant replies as `file` blocks and rendered inline

### Group Chat
- Members can be agents, friend users, or external channel contacts
- **Sequential / parallel mode** dropdown beside the group title; any group member can switch it and the change applies immediately
- Shared context toggle, SSE streaming
- **`@` member picker** in the composer
- `#` selects shared files from a dedicated group workspace. Generated files sync to members without overwriting existing personal files.
- Group rollback and branch restore. The initiator can address `@li` alone to update the current task.

### Agents & Models
- Built-in adapters: `echo`, `prime-agent`, `dsh`, `opencode`, `gemini`, `claude`, `workbuddy`, `codex`, `openai` (OpenAI-compatible HTTP), `generic` (custom CLI)
- Native session resume: `prime-agent --resume`, `dsh --session-id`, `claude --resume`, `gemini --resume`, `opencode --session`, `codex exec resume`
- **LLM providers**: system/user CRUD, connection test, dynamic model discovery, default model, edit and refresh
- **Per-agent default LLM**: choose a `provider → model` from a dropdown; used by both direct and group chat
  - `openai` adapter uses the provider Base URL, decrypted API key, and model directly
  - CLI/generic adapters receive `--model` / `{{model}}` plus `NEXUS_LLM_*` and `OPENAI_*` environment variables
  - **Prime Agent**: Nexus materializes an isolated coding-agent directory under `data/agent-envs/prime-agent/<providerId>/` (`models.json` + `settings.json`) and runs Prime Agent with `PRIME_AGENT_CODING_AGENT_DIR`, making any OpenAI-compatible provider/model work. Sessions and runtime leases are isolated in that directory; orphan Nexus Prime Agent workers are cleaned up on gateway startup/before resume, and lease conflicts are retried once automatically.
- **Remote agents**: create an agent with kind `remote`, pick a friend and one of the friend's usable agents; execution delegates to that friend agent's adapter/model/provider configuration
- Built-in **li agent** (ID `li`) is available to all users by default. Its OpenAI-compatible adapter sends model requests to the configured provider.
- **Shared agent management for admins and regular users (same UI/API, permissions differ)**:
  - Unified APIs `GET/POST /api/v1/agents/manage`, `PATCH/DELETE /api/v1/agents/manage/:id`: admins manage all agents; regular users manage their own personal agents and configure granted shared agents
  - Regular users get the same Settings › Agents interface as admins: create **local or remote personal agents** (remote picks a friend and their usable agent), choose default LLM, enable/disable, view config JSON, delete. User-created agents are forced to `scope=user` with `owner=self` and work in both direct and group chat (including user-created remote agents)
  - Shared agents do not expose internal config; regular users can set a personal default LLM override from the table dropdown and a custom instruction (max 2000 chars) via the expanded personal settings panel, or reset
  - Per-user settings are stored per `user + agent` in `user_agent_settings` (migration v6) via `GET /api/v1/agents/settings`, `PUT/DELETE /api/v1/agents/settings/:agentId`; grants and provider ownership are validated (other users' personal providers rejected)
  - Personal model overrides take precedence. Only direct chat includes personal instructions, memories, skills and MCP tools.

### Workspaces & Version Management
- Isolated per-user workspace `data/workspaces/<userId>/` with traversal and symlink-escape protection
- Browse, upload, edit text, download, move, delete, snapshots
- Content-addressed snapshots (`sha256` objects) with restore support
- Non-destructive rollback: history is retained, target and later messages are hidden, workspace is restored to the pre-reply snapshot, and the original branch can be restored from a rollback point

### Friends & Channels
- Friend search, requests/accept/reject/remove, invite links, channel contacts
- External channels: generic webhook, QQ official bot, WeCom (inbound parsing, token verification, external group bindings, best-effort outbound callback)
- Channel contacts become group members and can trigger agent replies

### Voice & Message Actions
- TTS: `edge-tts` and OpenAI-compatible `/audio/speech`, voice list, MP3 cache, system configuration
- Assistant reply actions:
  - **🔊 Speaker**: click while playing to stop and show 🔇; click again to resume playback and restore 🔊
  - **📋 Copy** the full reply
  - **⑂ Fork**: create a new session/group chat from that message (direct chat copies history up to the message; group chat copies members and messages up to the message)
  - **↩ Rollback** (owner/group owner)
  - Message timestamp at the far right (`HH:mm:ss` for today, date included for older messages)

### Message Rendering
- Markdown (GFM tables, lists, task lists, blockquotes, strikethrough, links)
- Code blocks with language badge, syntax highlighting, and copy button
- Math: KaTeX (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`)
- Chemistry: mhchem (`\ce{...}` / `\pu{...}`, bare or inside math)
- Mermaid diagrams (` ```mermaid `), lazily rendered to SVG
- Inline file previews: images, audio, video, HTML (sandboxed iframe), PDF, CSV/TSV tables, pretty JSON, Markdown/code text, with download links

### Plugin System
- The gateway is a Cordis host; business features are built-in Cordis plugins, while the gateway only handles auth/routing/scheduling/plugin hosting/API
- Admins can enable/disable built-in plugins and configure them
- Third-party plugin installation: upload a module (`.mjs`/`.js`), local directory, URL, or npm package (`--ignore-scripts`)
- Runtime `loader.create/remove`; routes are tied to plugin lifetime via `ctx.effect`
- External plugins persist in SQLite and reload on startup; example: `examples/plugins/hello-nexus`

---

## Architecture

```text
┌──────────────────────────────┐
│  apps/web                    │  React 19 + Vite 6 + TypeScript
│  SPA: Chat / Group / Files   │  Markdown + KaTeX/mhchem + Mermaid + media previews
└──────────────┬───────────────┘
               │ REST + SSE (/api/v1, Cookie / Bearer nx_…)
┌──────────────▼───────────────┐
│  apps/gateway                │  Cordis 4 host + Loader
│  HttpServer / OpenAPI / SSE  │  packages/core, packages/contracts
└──────────────┬───────────────┘
               │ built-in Cordis plugins (plugins/*)
┌──────────────▼─────────────────────────────────────────────────────┐
│ storage-sqlite │ auth-users │ rbac │ settings │ audit              │
│ providers │ agents │ chat │ group-chat │ files │ rollback          │
│ tts │ friends │ channels │ plugin-manager                          │
│ memory / mcp / skills / tools (reserved placeholders)              │
└────────────────────────────────────────────────────────────────────┘
               │
        SQLite (WAL) + filesystem (data/)
```

## Repository Layout

```text
apps/
  gateway/          Cordis gateway entry, OpenAPI, health endpoint
  web/              React + Vite frontend (responsive UI, Markdown, previews)
packages/
  contracts/        Shared TypeScript API types
  core/             HttpServer, errors, crypto, ID/time helpers, version constants
  cli/              `nexus` launcher
plugins/            Built-in Cordis plugins (20 directories)
examples/
  plugins/hello-nexus/  Example third-party plugin
tests/              integration tests
scripts/            Windows service launcher/guard example
```

## Quick Start

### Requirements
- **Node.js ≥ 22.5** (uses built-in `node:sqlite`; tested on Node 25)
- **pnpm 9.x** (`packageManager` pins `pnpm@9.12.3`)
- Optional CLI agents (`prime-agent`, `dsh`, `opencode`, `gemini`, `claude`, `codebuddy`, `codex`); missing CLIs do not block other features
- Optional `edge-tts` (`pip install edge-tts`) for the default TTS provider

### Install & Run

```bash
git clone https://github.com/lisheng76/nexus.git
cd nexus
pnpm install

cp .env.example .env       # set NEXUS_ADMIN_PASSWORD etc.
pnpm build                 # build frontend + typecheck gateway

# Option 1: start the gateway (default http://0.0.0.0:8091)
pnpm start

# Option 2: CLI launcher
pnpm nexus

# Development (two terminals)
pnpm dev:gateway           # gateway on 8091 (tsx watch)
pnpm dev:web               # Vite 5173 with /api proxy to 8091
```

On first start (empty `users` table), the superadmin account is bootstrapped from `NEXUS_ADMIN_USER` / `NEXUS_ADMIN_PASSWORD`. Open `http://localhost:8091/` after starting.

- Check `ok`, `name`, `version` and `time` at `GET /api/v1/health`.
- OpenAPI: `GET /api/v1/openapi.json`
- Default port: **8091**

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `NEXUS_PORT` | `8091` | HTTP listen port |
| `NEXUS_EXA_PROXY` | optional | Proxy for Exa MCP and other supported external search providers. |
| `NEXUS_EXA_API_KEY` | optional | Exa key. Falls back to `EXA_API_KEY` and then anonymous access. |
| `NEXUS_SEARXNG_URL` | optional | Base URL of a JSON-enabled SearXNG instance. The gateway connects directly. |
| `NEXUS_HOST` | `0.0.0.0` | HTTP listen host |
| `NEXUS_DATA_DIR` | `./data` | Data directory |
| `NEXUS_WEB_DIST` | `apps/web/dist` | Built frontend directory |
| `NEXUS_ADMIN_USER` | `admin` | Bootstrap superadmin username |
| `NEXUS_ADMIN_PASSWORD` | random, logged once | Bootstrap superadmin password |
| `NEXUS_SECRET` | auto file `data/.nexus-secret` | AES-256-GCM master key (64-char hex or 32-byte base64) |
| `NEXUS_TTS_PROXY` | `http://127.0.0.1:7897` | Proxy for `edge-tts` (also editable in Settings › Voice) |
| `PRIME_AGENT_BASE_DIR` | `~/.prime/agent` | Source coding-agent dir mirrored when materializing Prime Agent provider config |

## Data Directory

```text
data/
  nexus.db                  SQLite database (WAL)
  .nexus-secret             AES-256-GCM master key (generated when NEXUS_SECRET is unset)
  workspaces/<userId>/      Per-user workspace
  snapshots/<userId>/objects/<sha256>   Content-addressed snapshot objects
  plugins/                  Third-party plugins (installed/, node_modules/, package.json)
  agent-envs/prime-agent/<providerId>/  Isolated Prime Agent model config dir
  tts-cache/                Cached synthesized audio
```

## Agent Adapters

| Adapter | Type | Description | Native resume | Steer |
| --- | --- | --- | --- | --- |
| `echo` | built-in | Echoes input for chat/group testing | session id | ✅ |
| `prime-agent` | CLI | Prime Agent (RLM Harness, stream JSON) | `--resume` | queue |
| `dsh` | CLI | DeepSeek Harness (headless JSON) | `--session-id` | queue |
| `opencode` | CLI | OpenCode (`run --format json`) | `--session` | queue |
| `gemini` | CLI | Gemini CLI (non-interactive `-p`) | `--resume` | queue |
| `claude` | CLI | Claude Code (`stream-json`) | `--resume` | queue |
| `workbuddy` | CLI | Tencent CodeBuddy CLI (`stream-json`) | `--resume` | queue |
| `codex` | CLI | Codex CLI (`exec --json`) | `exec resume` | queue |
| `openai` | HTTP | OpenAI-compatible `/chat/completions` (SSE) | — | ✅ |
| `generic` | custom CLI | `command` + `args`, `{{session_id}}`/`{{model}}` placeholders, stdin/arg, text/jsonl | via `continueArgs` | configurable |

> li interrupts generation for follow-ups and waits for in-flight tools to finish. Personal strategies and skill revisions are evaluated on subsequent tasks. See the [operations guide](docs/li-agent.md).

## Message Rendering & Actions

- Rich text: Markdown/GFM, code highlighting + copy, KaTeX, mhchem, Mermaid
- Inline file blocks: `image/*`, `audio/*`, `video/*`, `text/html` (`sandbox=""` iframe), `application/pdf`, CSV/TSV tables, pretty JSON, Markdown/code text
- Generated/changed files are attached to assistant replies as `file` blocks (`id: ws:<path>`)
- Composer helpers:
  - Direct chat: `/` agents + commands; `#` workspace-file context
  - Group chat uses `@` for members and `#` for shared group files.
- Reply actions: 🔊 speak/stop/resume, 📋 copy, ⑂ fork session/group, ↩ rollback, timestamp

## Responsive Web UI

- Uses `100dvh`, `viewport-fit=cover`, safe-area insets, `interactive-widget=resizes-content`
- On phones:
  - Sidebar becomes an icon bottom tab bar
  - Sessions become a single-row horizontally scrollable strip; the group header compacts to title + always-visible mode select + `＋成员`
  - Forms collapse to one column with `minmax(0, 1fr)` and 16px inputs (prevents iOS focus zoom)
  - File list becomes card-style rows
  - Touch targets ≥32–44px; attachment/context chips scroll horizontally; composer auto-grows
- Short landscape phones (height ≤560px) hide non-essential strips to prioritise the conversation
- Desktop retains the sidebar and two-column layouts

## API Overview

All endpoints live under `/api/v1`; authenticate with the session cookie or `Authorization: Bearer nx_…`. See `/api/v1/openapi.json` for the machine-readable spec.

| Area | Main endpoints |
| --- | --- |
| Health/meta | `GET /health`, `GET /meta`, `GET /openapi.json` |
| Auth | `POST /auth/login`, `POST /auth/register`, `POST /auth/logout`, `GET /auth/me`, `GET /auth/setup`, `GET/POST /auth/tokens`, `DELETE /auth/tokens/:id` |
| Settings | `GET /settings`, `GET /settings/public`, `PUT /settings/profile`, `PUT /settings/preferences`, `PUT /admin/settings` |
| Users/RBAC | `GET/POST /users`, `PATCH/DELETE /users/:id`, `GET/PUT /users/:id/agents`, `GET /admin/audit` |
| Agents | `GET /agents`, `GET/POST /agents/manage`, `PATCH/DELETE /agents/manage/:id`, `GET /agents/settings`, `PUT/DELETE /agents/settings/:agentId`, `GET/POST /admin/agents`, `PATCH/DELETE /admin/agents/:id`, `GET /friends/:userId/agents` |
| LLM providers | `GET/POST /providers`, `PATCH/DELETE /providers/:id`, `POST /providers/models`, `POST /providers/:id/test` |
| Direct chat | `GET/POST /chat/sessions`, `GET/PATCH/DELETE /chat/sessions/:id`, `GET /chat/sessions/:id/events`, `POST /chat/sessions/:id/messages`, `POST /chat/sessions/:id/attachments`, `POST /chat/sessions/:id/abort`, `POST /chat/sessions/:id/fork` |
| Group chat | `GET/POST /groups`, `GET/PATCH/DELETE /groups/:id`, `POST/DELETE /groups/:id/members`, `GET/POST /groups/:id/messages`, `GET /groups/:id/events`, `POST /groups/:id/abort`, `POST /groups/:id/attachments`, `POST /groups/:id/fork`, `GET /groups/:id/files`, `GET /groups/:id/files/raw` |
| Rollback | `GET /chat/sessions/:id/rollbacks`, `POST /chat/sessions/:id/messages/:messageId/rollback`, `POST /chat/sessions/:id/rollbacks/:rollbackId/restore`, equivalent `/groups/.../rollbacks` |
| Files | `GET /files`, `GET /files/all`, `GET /files/read`, `GET /files/raw`, `POST /files/write`, `mkdir`, `delete`, `move`, `upload`, `GET /files/snapshots` |
| Friends/channels | `GET /friends`, `GET /friends/search`, `POST /friends/requests`, `POST /friends/requests/:id/respond`, `DELETE /friends/:userId`, `POST/GET /friends/invites`, `POST /friends/invites/:code/accept`, `GET /channel-contacts`, `GET/POST /channels`, `POST /channels/:id/webhook?token=…`, `POST /channels/:id/bindings` |
| TTS | `GET /tts/voices`, `POST /tts/synthesize`, `GET/PUT /admin/tts` |
| Plugins | `GET /plugins`, `GET /admin/plugins/external`, `POST /admin/plugins/install`, `PATCH/DELETE /admin/plugins/:id` |

## Plugin System

Built-in plugins live in `plugins/*` and are loaded by `apps/gateway/src/main.ts` through the Cordis Loader. Business plugins collaborate through Cordis services (`db`, `http`, `auth`, `rbac`, `agents`, `files`, `providers`, `audit`, …) instead of coupling to the gateway.

Third-party installation (admin only):

| Source | Request body | Notes |
| --- | --- | --- |
| Upload/paste | `{ source: "upload", id, name?, version?, description?, code, config? }` | Single `.mjs`/`.js` module |
| Local directory | `{ source: "local", path, id?, config? }` | Reads `nexus-plugin.json` or `package.json`; copied to `data/plugins/installed/<id>` |
| URL | `{ source: "url", url, id?, name?, version?, description?, config? }` | Fetches a single module (≤500KB, 20s timeout) |
| npm package | `{ source: "npm", package, id?, config? }` | `npm install --prefix data/plugins --no-save --ignore-scripts` |

A plugin default-exports a Cordis plugin (function/class/object). Example: [`examples/plugins/hello-nexus`](examples/plugins/hello-nexus/index.mjs):

```js
export default {
  name: "hello-nexus",
  inject: ["http"],
  apply(ctx) {
    ctx.http.get("/api/v1/hello-nexus", (rc) => {
      rc.sendJson(200, { ok: true, greeting: "Hello from an external Nexus plugin!" });
    });
  },
};
```

## Development & Testing

```bash
pnpm typecheck     # TypeScript checks across the workspace
pnpm build         # Vite frontend build + gateway check
pnpm test          # run all integration tests
```

Tests use temporary data directories and local mocks. Coverage includes: gateway/auth/RBAC/plugins, streaming chat/attachments/adapters/isolation, friends/group chat/channels/providers/TTS/rollback/steer, third-party plugin install and persistence, provider default models and remote agents, group generated-file sync, workspace context/media file blocks, session/group fork, group mode switching, agent switching that carries conversation context, per-user agent settings isolation, and shared agent management with user-created local/remote agents in direct and group chat.

## Security Notes

- Passwords hashed with Argon2id; session tokens stored hashed
- API tokens use the `nx_` prefix and are shown once; provider keys are encrypted with AES-256-GCM (master key in `data/.nexus-secret` or `NEXUS_SECRET`)
- Workspace paths are normalized and checked against traversal/symlink escapes
- Interactive web previews in Files allow scripts and pointer lock in an opaque-origin iframe. Preview trusted projects only and keep credentials outside preview directories.
- li file tools restrict paths by default. Shell commands run with the gateway account's OS permissions. Isolate untrusted code in a low-privilege account or container.
- Third-party plugins run in-process with gateway privileges — install only trusted plugins
- npm plugin installation disables lifecycle scripts (`--ignore-scripts`)

## Release History

### v1.10.7 — 2027-01-02

- Role-scoped settings with precedence user > local system administrator > superadmin global for web search, LLM providers, skills, MCP servers, memories and learned experience. Higher-level writes propagate as lower defaults, and settings pages show the effective source and shadowed resources.
- Web search adds write-only Exa API keys, editable Exa URL, compact mobile source rows and a per-user web_search toggle. Sources run strictly in configured order and stop at the first usable result; Bing MCP, Chinese source parsers and fallbacks are improved.
- Add local administrator-scope LLM providers; new providers, skills, MCP servers and memories default to the current role's scope.
- Fix `skill_revise` availability, retry-evidence matching across renamed files, explicit user-requested skill optimization and same-turn restore.
- Reject multi-line Windows `run_command` calls and direct multi-line scripts to `write_file` plus a single-line execution, preventing silent `cmd.exe` no-ops while keeping the isolated per-session workspace.

### v1.10.6 — 2027-01-02

- Add per-user host command permission and password reset, managed by superadmins; resetting a password revokes existing sessions.
- Allow ordinary users to use authorized HTTP and stdio MCP servers; system-level stdio MCPs remain managed by superadmins.
- Improve search fallback: SearXNG takes over when Exa is limited, add more Chinese search sources, and return actionable replies when sources are unavailable.
- Make the users and permissions table compact with horizontal action buttons and full mobile/tablet visibility without horizontal scrolling.
- Improve learning metrics, adjacent follow-up edits, verified method reuse and artifact checks.

### v1.10.5 — 2027-01-01

- Li tracks newly verified goals separately from repeated evidence and combines duplicate reads within a batch.
- Follow-up searches retain place and date constraints. Personal reports separate model time from tool batch time.
- Workspace preparation copies independent files concurrently. See the [Li guide](docs/li-agent.md) for details.

### v1.10.4 — 2026-12-31

- Configure personal search providers and request 1–50 results per search, with a default of 20.
- li tries enabled search sources strictly in the order configured by the user and uses the first usable result. It combines pages, removes duplicates and checks locations and prices to reduce repeated searches.

### v1.10.3 — 2026-12-31

- li tracks failures and verified repairs during a task, preserves checked outputs and can extend the default round budget after new progress.
- In private local administrator chats, recurring technical errors can trigger a lookup of official documentation. Repairs still require local verification. See the [li guide](docs/li-agent.md).

### v1.10.2 — 2026-12-31

- li checks newly generated files and requested skill invocations. Simple file tasks can return a receipt immediately after verification.
- Personal recommendations reuse verified steps across tasks. Search filters empty results and adapts query strategies using past outcomes. See the [li guide](docs/li-agent.md).

### v1.10.1 — 2026-12-31

- [li Agent](docs/li-agent.md) can recover sourced excerpts across searches, track individual deliverables and review gaps earlier after repeated omissions. See `li-rsi.md` for coverage and recovery counts.

### v1.10.0 — 2026-12-30

- [li agent](docs/li-agent.md) accepts updates during active runs and checks outstanding deliverables. Personal RSI uses recent outcomes, recovery steps and timings to suggest tool choices. See `li-rsi.md` in your workspace.
- Search tries public Exa MCP first without an API key and can switch providers or refine weak queries. This release also improves file verification, MCP authorization checks and group workspace isolation.

### v1.9.0 — 2026-12-30

- [li agent](docs/li-agent.md) adds parallel delegation, search failover, tool feedback, skill revision and restore, incremental indexing and idle maintenance.
- Files adds interactive web previews, recursive search and cross-device copy and cut. Voice updates refine call cues and reduce new CosyVoice2 downloads.
- Back up the data directory and secret before upgrading. Reuse the directory and restart the gateway. Skill statistics initialize during idle time. See the [full changelog](CHANGELOG.md).

### v1.7.55 — 2026-12-27
- Three-tier access model (superadmin/admin/user), with admins managing admin-level modules and superadmins retaining system settings, users/roles, system plugins and global providers.
- Full Skills, MCP Servers and Memory modules (CRUD, scopes/grants, SKILL.md files, encrypted MCP secrets, connection test/tool list, runtime prompt injection).
- Plugin tiers, per-user plugin preferences and tiered audit visibility.
- Host/device file manager: admins access all local files except the Nexus installation directory; superadmins access all local files and all paired Federation devices' files (audited), with new Files tabs and Skills/MCP/Memory settings pages.

### v1.7.54 — 2026-12-26
- Server 8 public endpoint `https://82.157.11.229:8098/` now also uses the trusted Let's Encrypt IP certificate, so both HTTP and HTTPS work in WeChat; the renewal script deploys to both 8090 and 8098 and restarts only the gateway whose certificate changed.

### v1.7.53 — 2026-12-26
- Public `https://82.157.11.229:8090/` now uses a trusted Let's Encrypt IP certificate (SAN `IP:82.157.11.229`), so both `http://` and `https://` work in WeChat; added `scripts/renew-public-tls.py` and daily task `NexusTlsRenew` to renew/deploy/restart automatically.

### v1.7.52 — 2026-12-26
- Workspace file management and `#` file pickers now sort by modification time, newest first, so newly generated/modified files appear at the top.

### v1.7.51 — 2026-12-26
- Faster single/group chat: server batches stream deltas (50 ms / 256 chars, cutting SQLite `chat_events` writes and SSE frames), client batches live updates every 50 ms and memoizes message rows; pre-run snapshots run concurrently with agents (one shared snapshot per group run) so first token is not blocked; chat/group history and file context are trimmed (16k/12k chars) and load the latest messages correctly; `run_end` no longer refetches session detail, rollbacks, workspace files and session list every run.

### v1.7.50 — 2026-12-26
- Fixed WeChat rendering of generated files: native voice messages now send correctly (`uploadvoice` parses `BaseResponse` from field 10; failures fall back to a file message); bridge `/send-file` body limit raised from 1 MB to 45 MB and Nexus forwarding limit to 20 MB so larger images/videos/audio are not dropped; Markdown links/images in replies now forward referenced workspace files (e.g. reused `sine.png`) to WeChat.

### v1.7.49 — 2026-12-26
- Under the WeChat "direct" binding, all private messages (both from other people and the user's own outgoing phone messages in File Transfer Helper/friend chats) are only recorded in the bound Nexus group and never trigger agents or auto-replies. Agents reply only in bound WeChat group chats.

### v1.7.48 — 2026-12-26
- Fixed the WeChat "direct" binding auto-replying to private messages that other people send to the logged-in account: incoming private messages are now only recorded in the bound Nexus group without triggering agents; group chats still reply normally (including @-mentions), and the user's own outgoing private messages (File Transfer Helper/friends) still work as direct input.

### v1.7.47 — 2026-12-26
- Fixed the single-chat speaker button returning `internal server error` when the user's TTS provider was `cosyvoice` but CosyVoice was not installed/downloaded: synthesis now falls back to edge-tts (then Baidu fallback), and unexpected TTS errors return structured JSON errors instead of a generic 500.

### v1.7.46 — 2026-12-26
- Fixed Prime Agent hanging on "waiting for agent response" in group chats: its 32k-context local model (`deepseek-v4-pro-4b`) overflowed on the shared group history, failed compaction, and stayed alive. Shared group history is now capped at 8,000 chars (newest first), and a failed overflow compaction stops the hung process and retries once with a fresh session.

### v1.7.45 — 2026-12-26
- Fixed the WeChat bridge official-account filter: `gh_*` accounts were treated as normal contacts and still leaked broadcasts into the Nexus group; both the `gh_` prefix and `verify_flag & 8` are now filtered, and group-announcement echo messages no longer trigger agents.
- Files and images sent into a WeChat group are downloaded by the bridge into the group owner's workspace as message file blocks so Nexus agents can detect and read them; files sent from the user's phone in the group trigger agents like text.

### v1.7.44 — 2026-12-26
- WeChat groups now display the Nexus group roster: binding/entering posts a member list (agents + user members) and pins it as the WeChat group announcement; adding/removing agents or user members refreshes the announcement and posts an update.
- `@member` selection in WeChat works for agents and user members: `@AgentName` runs only that agent, `@UserName` addresses that user without triggering agents, and no `@` lets all agents reply per the group mode.
- Nexus user member messages are mirrored to the bound WeChat group with a `[UserName] ` prefix (agent replies keep `[AgentName] `).

### v1.7.43 — 2026-12-26
- Fixed the personal WeChat direct binding forwarding official/service-account broadcasts (People's Daily, CCTV News, etc.) into the Nexus group as members: the bridge now filters official accounts by `verify_flag & 8` / `gh_` prefix, and stray official-account members and placeholder messages were removed from the bound group.

### v1.7.42 — 2026-12-26
- WeChat group ↔ Nexus group improvements: agent replies always carry an `[agent name] ` prefix; binding/entering a same-name WeChat group posts a welcome message listing the group's agents and how to `@agent` to address one.
- Generated files are forwarded to WeChat as file messages; images are sent as native WeChat image messages and render inline.

### v1.7.41 — 2026-12-26
- "进入同名微信群" in the personal WeChat channel: pick a Nexus group and the bridge finds or creates a same-name WeChat group (face-to-face group creation + rename) and binds it; messages sent in that WeChat group from the phone or other members trigger the Nexus agents and replies are posted back into the group.
- WeChat group list (`rooms`) lists recent groups with names and Nexus-created groups first.

### v1.7.40 — 2026-12-26
- Personal WeChat channel can bind directly to a Nexus group ("直接进入 Nexus 群") without selecting a WeChat group: private WeChat chats (文件传输助手 or any friend chat, including messages sent from the phone) are routed into the Nexus group and agent replies go back to the same conversation.
- WeChat bridge switched from WeChatFerry/WeChat 3.9 (rejected as too old) to the native tablet/iPad protocol via `kevmo314/wechat-cli`; added a `directory` command to list contacts and group names.

### v1.7.39 — 2026-12-26
- Fixed the WeChat QR login image being clipped on displays with DPI scaling (e.g. 150%): the bridge captures the login window DPI-aware in full physical pixels.

### v1.7.38 — 2026-12-26
- Channel settings: new personal WeChat type with QR-code login, login status/logout, WeChat group list and binding to Nexus group chats.
- WeChat group → Nexus group: messages appear as channel contacts; native @ of the logged-in account triggers all agents, plain-text `@agent` mentions trigger only that agent, other messages are recorded without replies; media is recorded as placeholders.
- Nexus → WeChat: only completed agent text replies are forwarded (Markdown stripped, `[agent] ` prefix for multi-agent groups, split into ~1500-char chunks); human messages, errors and files are not forwarded.
- Channel settings: enable/disable, edit name/config, unbind, copyable webhook URL; auto-generated webhook token for WeChat channels.
- Local WeChat bridge process (`tools/wechat-bridge/`, WeChatFerry + WeChat 3.9.12.51) shared by local and 8号 Nexus; see its README.

### v1.7.37 — 2026-12-26
- Fixed the gateway crashing during realtime calls when a local speech recognition / synthesis worker exited: only that request fails now, the unusable worker is stopped and a fresh one is started for the next request.

### v1.7.36 — 2026-12-25
- Two or more people can meet without an agent. Online members can accept invitations on any page and enable video after joining.
- Group calls stream live audio and timestamped video. Human-only meetings skip transcription and agent replies.

### v1.7.35 — 2026-12-25
- Fixed noise-triggered false recognition and false barge-in in continuous single/group calls:
  - Barge-in while speaking only ducks playback until ASR confirms real speech; noise resumes playback
  - Utterances with too few voiced frames are dropped locally and raise the adaptive noise floor
  - Stricter barge-in threshold while replying; server rejects filler-only / hallucinated transcripts

### v1.7.34 — 2026-12-25
- Distinct completion cue after each agent voice reply ends (single chat and each group agent reply):
  - A two-note descending triangle chime (`dong-da`), clearly different from the existing single high recognition-finished `ding`
  - Plays once per agent reply after its audio finishes naturally; group calls play it between agents
  - Not played on barge-in, stop playback or audio cancellation

### v1.7.33 — 2026-12-25
- Fixed Prime Agent `No session found matching '…'`:
  - When the stored native session is missing (for example an id emitted by a failed run or a deleted session), Nexus now retries with a fresh session in the current workspace and persists the new session id
  - Cleared the stale Prime Agent session config in the current group
  - Integration tests cover both cross-project session and missing session recovery
- Hangup now releases the microphone immediately and closes the call UI right away without waiting for the end/leave request; the request is sent in the background with `keepalive`

### v1.7.32 — 2026-12-25
- Call UI now shows which agent is currently speaking:
  - The hint left of the hangup button shows `正在语音回复：AgentName` while audio is playing
  - The reply bubble of the speaking agent shows an animated small speaker icon next to its name
  - Works for group calls per reply and for single-chat voice calls

### v1.7.31 — 2026-12-25
- Fixed Prime Agent in group chat failing with "session ... belongs to a different project":
  - When a stored Prime Agent native session comes from another workspace/project (for example copied from a direct chat), Nexus now retries with a fresh session in the current workspace and persists the new session id
  - Cleared the stale cross-project Prime Agent session configuration in the current group
  - Integration test covers Prime Agent cross-project session recovery

### v1.7.30 — 2026-12-25
- Group realtime voice/video call improvements:
  - No agent selection needed for group calls: all group agents run in the group's configured sequential or parallel mode; the group call reuses the single-chat call UI (voice and video)
  - Speech follows the actual group reply order (member order for sequential, completion order for parallel); call transcript shows separate reply bubbles per agent
  - Barge-in works like single chat: any group participant speaking interrupts all active agent replies and speech and immediately starts a new turn
  - Multi-user group calls: other group members join the same call with their own microphone (speaker names on turns) and camera; participant voice audio and camera frames are relayed to other participants
  - Per-user utterance sequence and pending frame keys prevent participants from dropping each other's inputs or mixing up frames

### v1.7.29 — 2026-12-25
- Continuous voice-call stability and smoothness:
  - Smoother voice playback: first chunk still splits early for low latency, later chunks use longer clauses (comma 12 chars, buffer 48) to reduce TTS round-trips; client pre-decodes upcoming audio in parallel with current playback to remove inter-chunk decode gaps
  - Fixed "等待智能体响应 flashes without reply": while the agent is only thinking (no audio), new speech no longer interrupts immediately—waits for ASR confirmation; server no longer unconditionally interrupts old turn when a new utterance arrives; error turns show errors even with empty text
  - Latest-input priority seq drops stale ASR; aborted turns cancel in-flight TTS via AbortSignal
  - Silence thresholds: 260ms replying, 380ms voice mode, 520ms camera mode to avoid splitting continuous speech
  - Playback end fallback timeout prevents stuck state; noise_ignored restores thinking/speaking stage correctly
  - Integration test covers consecutive voice inputs (latest wins, stale ASR dropped)

### v1.7.28 — 2026-12-24
- Faster replies for consecutive voice inputs in a call:
  - Client attaches incrementing `seq` to each utterance; server processes only the latest input and drops stale ASR results so older inputs never overwrite newer replies
  - Newer utterance immediately aborts the current reply/turn without waiting for old ASR or old response to finish
  - In-flight TTS for aborted turns is cancelled via AbortSignal (kills edge-tts child / aborts HTTP requests), freeing resources for the newest reply
  - Combined with latest-input priority, 4-way parallel TTS and early clause splitting, consecutive inputs always get the fastest reply to the newest content

### v1.7.27 — 2026-12-24
- Call transcript now renders with the same RichText pipeline as chat (Markdown, code blocks/highlight/copy, tables, lists, links, math, Mermaid) for both user and assistant bubbles; streaming empty replies show "等待智能体响应…"

### v1.7.26 — 2026-12-24
- Added a per-user "Voice recognition sensitivity" slider (0-100, default 50 = current default behavior) in Voice settings:
  - Higher values lower onset thresholds, relax periodicity/spectral gates and reduce confirmation frames for easier barge-in
  - Lower values raise thresholds, tighten gates and require more confirmation frames to resist ambient noise
  - Persisted as `voiceSensitivity` per user and applied when a call starts; default 50 preserves previous behavior exactly

### v1.7.25 — 2026-12-24
- Fixed Edge TTS + fallback TTS failing on server 8 without internet/DNS:
  - Added LAN proxy forwarder `scripts/clash-forwarder.mjs` (0.0.0.0:17897 → 127.0.0.1:7897) guarded by `scripts/run-nexus.ps1` so LAN servers can share this machine's Clash egress
  - Configured server 8 Edge TTS proxy to `http://10.144.144.3:17897`; synthesis verified (~2s per segment)
- Cleaned server 8 Wi-Fi/default route state to avoid routing via a non-internet hotspot

### v1.7.24 — 2026-12-24
- Fixed 8th server agents stuck waiting: switched default remote agents to reachable `mymagpie_easytier` gateway (`http://10.144.144.144:3425/v1`) with `auto/deepseek-v4.1-flash`; switched local agents from slow/timing-out `auto/deepseek-v4.1-flash-free` to `auto/deepseek-v4.1-flash` and configured the generic LLM agent provider
- Maximum reply speed tuning:
  - Earlier TTS clause splitting (3-char comma/、 clauses, buffer threshold 48→24) and 4-way parallel TTS synthesis
  - Shorter silence thresholds: 240ms replying, 280ms voice mode, 400ms camera mode
  - Fixed remote 502/fetch failed caused by unreachable 82.157.11.229:3425

### v1.7.23 — 2026-12-24
- Release microphone immediately on hangup: synchronously stop mic tracks/disconnect audio source before cleanup/network calls; cleanup also disconnects mic/recording nodes and closes AudioContext
- More sensitive and reliable barge-in:
  - Lower periodicity threshold (0.22→0.15), relaxed reply-time spectral gate (0.14/0.95), strong voice triggers on 1 frame
  - Lower reply-time threshold, capped echo gate and bounded echo-factor learning so transient noise/echo probes can't raise the threshold permanently
  - Speech onset counter decays per frame instead of resetting immediately; probe confirmation shortened to 300ms with relaxed level-ratio requirement
  - Echo calibration shortened to 6 frames (~300ms); noise floor capped and decays faster when quiet

### v1.7.22 — 2026-12-24
- Play a short "ding" cue (~0.13s, C6) when human voice is recognized and the agent starts working, then immediately speak the reply to confirm the call pipeline is working
- Synthesized locally with Web Audio (no network/audio asset dependency), played once on each new `turn_start` without blocking TTS synthesis/playback

### v1.7.21 — 2026-12-24
- Better mobile screen-lock/background call handling:
  - Automatically requests Screen Wake Lock during calls, reacquires when visible, releases on hangup/end; screen-awake button and unsupported/failed warning added
  - WebSocket heartbeat every 20s and auto-reconnect with turn/state resync; AudioContext resumes and WS reconnects immediately when the page becomes visible
  - Mobile `pagehide` (screen lock/background) no longer ends the call; returning unlocks and resumes, abandoned calls are cleaned by server idle timeout
  - Browser limitation: physical screen-off suspends web mic/playback; web can only prevent it by keeping the screen awake. True locked-screen background calls require a native app (Android foreground service / iOS CallKit audio background)

### v1.7.20 — 2026-12-24
- Fixed mobile false barge-in from ambient noise:
  - Added pitch periodicity (autocorrelation) validation to onset detection so fans/AC/white noise/keyboard etc. with no voiced periodicity are rejected
  - Silent probe now counts periodic voiced frames and requires at least 2 before treating speech as human; persistent aperiodic noise is treated as ambient noise, does not barge in, and raises the noise floor to suppress repeats
  - Tightened reply-time spectral gate and locked the utterance audibility floor at onset to prevent noise from cutting speech early

### v1.7.19 — 2026-12-24
- Hardened mobile echo-tail handling: longer onset confirmation after playback ends and silent probe confirmation even before echo calibration completes, preventing trailing echo from being treated as a new utterance

### v1.7.18 — 2026-12-24
- Completely fixed mobile self-interruption by the assistant's own voice:
  - Output reference now uses a rolling max window covering mobile audio latency, TTS pauses and echo tail after playback ends
  - On mobile / detected echo, a silent probe confirms suspicions: playback ducks to near-zero for ~0.3s; echo disappears -> resume playback without barge, while persistent human voice triggers barge (pre-roll extended to 0.7s to keep utterance onset)
  - Confirmed echo updates the echo coefficient so later replies are filtered without repeated probes
  - PC with good echo cancellation still barges instantly with no added latency

### v1.7.17 — 2026-12-24
- Fixed tool agents (e.g. OpenCode) occasionally speaking chain-of-thought:
  - OpenCode CLI now runs with `--thinking` so model reasoning stays in separate `reasoning` events instead of leaking into text
  - Realtime tool-agent speech filters leaked meta-reasoning paragraphs (e.g. "The user is saying… / I should… / Let me…") and `<think>` blocks before TTS while keeping normal Chinese/English answers intact

### v1.7.16 — 2026-12-24
- Fixed mobile calls where the assistant's own voice interrupted its reply:
  - Added output-reference echo gating: measures live playback level, calibrates the mic/playback echo ratio on first assistant audio, then raises the barge onset threshold by expected echo × safety factor during replies so phone speaker echo no longer triggers false barge-in
  - PC with good echo cancellation calibrates near zero and keeps full barge sensitivity; with real speaker echo only self-echo is gated while normal near-field human voice still triggers
  - Microphone fallback constraints keep echoCancellation / noiseSuppression / autoGainControl enabled

### v1.7.15 — 2026-12-23
- Fixed gateway crashes causing login failures when browsers/proxies abort connections (unhandled `ECONNRESET` during TLS handshake or mid-request): raw sockets in the HTTP/HTTPS multiplexer now get an error handler, HTTP/TLS servers handle client errors, and request/response streams ignore client aborts
- 8th server now runs the gateway under a restart loop so it comes back automatically if the process exits

### v1.7.14 — 2026-12-23
- Fixed "TTS failed" on servers where connections to `speech.platform.bing.com` are intermittently reset by peer: when all Edge TTS retries fail, automatically fall back to Baidu Translate TTS over HTTPS (returns MP3 directly, supports long text chunking) so replies stay voiced
- Empty/punctuation-only fragments are skipped silently instead of showing "没有可朗读的文本" warnings

### v1.7.13 — 2026-12-23
- Made barge-in during assistant replies more reliable:
  - Lower adaptive onset threshold and relaxed spectral gate while replying so quiet/AEC-attenuated human voice triggers reliably
  - End-of-speech "audible" detection now uses the same sensitivity as onset detection, preventing quiet speech from being cut off as silence
  - Fixed `audioPlayingRef` clearing between queued audio chunks and `turn_end`/`status idle` marking the stage idle while audio was still playing (which caused missed barge triggers)
  - Barge-in now marks all active/playing/queued turn ids as ignored, preventing stale audio from leaking back
- Local model downloads with non-empty temp folders are treated as incomplete

### v1.7.12 — 2026-12-23
- Reworked barge-in during assistant replies:
  - Faster client VAD (50ms polling, lower spectral smoothing); while the assistant is thinking/speaking the noise floor is frozen instead of raising the threshold, and strong human voice triggers barge-in on the first frame (~50ms); old audio is stopped and discarded immediately and a barge signal is sent
  - Server interrupts immediately by finalizing the old turn and cancelling its TTS without waiting for the old agent process to exit; chat/group realtime messages supersede the previous run (old run aborted and its events dropped by runId) so new replies start right away without `RUN_IN_PROGRESS` errors or multi-second blocking
  - Shorter silence thresholds: ~0.3s while replying, ~0.32s voice mode, ~0.5s with camera
- Integration test covers immediate next-turn start after barge, aborted status and output isolation from the old turn

### v1.7.11 — 2026-12-23
- Fixed TTS preview and speech-recognition test on servers (Windows/Linux):
  - Edge TTS probes whether the configured proxy is actually listening and falls back to direct connections; resolves the CLI from PATH, the managed venv or `python -m edge_tts`, with retries and direct fallback
  - Removed the hardcoded Windows proxy default (`127.0.0.1:7897`) on non-Windows hosts; model downloads also skip unreachable proxies automatically
  - Local voice runtime now auto-creates the Python venv and installs requirements on first model download / local transcription / synthesis (picks a base Python with existing heavy deps and includes `edge-tts` in requirements)
  - Hidden downloader temp folders (`._____temp`) are no longer misreported as downloaded models; undownloaded models show true status and can be downloaded again
  - Settings shows runtime readiness and Python path; TTS preview shows busy state and clean error messages, STT test errors are clearer

### v1.7.10 — 2026-12-23
- edge-tts now retries automatically with backoff and fallback voices, reducing intermittent `IncompleteAudio`/connection-closed (code 1006) TTS failures
- During an active reply, human-voice detection immediately stops local playback and sends a barge signal; onset confirmation is 2 frames (~0.12s), VAD polling is 60ms, and reply silence thresholds are shortened to 0.25s (0.35s voice mode, 0.6s video mode) for the fastest new reply

### v1.7.9 — 2026-12-23
- Faster replies after speech recognition: local ASR models are warmed up in the background on gateway startup, model download completion and engine switching to avoid cold-start latency
- Local ASR defaults to downloaded SenseVoice when available (otherwise Faster Whisper); voice-mode silence detection shortened to ~0.4s and onset confirmation frames reduced for quicker utterance submission
- During an active reply, high-confidence human voice triggers an early barge signal to stop old playback and abort the old Agent run; silence detection during replies is shortened to ~0.3s for faster new responses
- Realtime TTS parallel synthesis concurrency raised to 3 for faster first/multi-sentence playback

### v1.7.8 — 2026-12-23
- Fixed selecting SenseVoice still using the faster-whisper model directory and crashing the local worker: local ASR models are now validated/filtered by engine (auto-fallback to that engine's default), and missing local ASR models auto-start downloading with a clear message
- Improved Voice Recognition Test in settings: tests the currently selected provider/model without saving first, shows live recording timer with "Stop and recognize", supports audio file upload, and displays actual provider/model/latency/errors
- Realtime calls now start in voice mode with the camera off by default and do not request camera permission; clicking "开启摄像头" enables the camera and vision

### v1.7.7 — 2026-12-23
- Improved realtime human-voice detection: spectral voice-band ratio (100–4000Hz), spectral flatness, adaptive background noise floor and sustained-frame confirmation reject noise such as fans, taps and ambient sounds
- Only a server-side ASR-confirmed meaningful transcript interrupts the current reply and starts a new turn; unrecognized noise is ignored and playback volume is restored
- Speech detection ducks Agent playback volume instead of aborting immediately, then cancels the previous audio and replies once real speech is recognized

### v1.7.6 — 2026-12-23
- Removed the top "Realtime Voice & Video · Agent · Enter Call" info bar from direct and group chats
- Moved the call button to the right of Send and renamed it to "通话" (Call)

### v1.7.5 — 2026-12-23
- Realtime call transcript now auto-scrolls to the newest content as user transcript, streaming assistant text, status and warnings update
- Clicking Hang Up now stops media immediately, closes the call panel and returns directly to the main chat/group view

### v1.7.4 — 2026-12-23
- Fixed intermittent `edge-tts` `NoAudioReceived`/empty-audio failures: sanitize unpronounceable symbols (℃/℉/emoji), retry with fallback voices, skip symbol-only chunks, and never read `<think>`/`<thinking>` blocks
- Fixed tool-using agents (OpenCode, WorkBuddy, etc.) reading their thinking process aloud: pre-tool process text is not spoken, pending audio is cancelled on tool start, and only the final answer after tool completion is voiced
- Force Simplified Chinese output for faster-whisper/SenseVoice (`zhconv` dependency added) and add a Simplified Chinese initial prompt
- Fixed the first word of user speech being dropped: capture continuous PCM with ~0.5s pre-roll before VAD trigger and send 16k mono WAV utterances

### v1.7.3 — 2026-12-23
- Realtime call TTS now synthesizes up to two sentence chunks concurrently and emits them in order, cutting total voice wait time for longer replies; interrupted turns drop pending audio immediately

### v1.7.2 — 2026-12-23
- Fixed OpenAI-compatible TTS 404 when the configured Base URL already ends with `/audio/speech` by normalizing Base URLs on read/save/request; auto TTS selection now respects the configured default provider (Edge TTS by default), and realtime TTS falls back to Edge TTS on failure so voice remains available
- Faster voice replies: TTS chunking now starts earlier at commas/short phrases and splits non-streaming agent replies into short chunks; turning the camera off switches to "Voice Mode", stopping video capture/vision, shortening silence detection to ~0.55s and compacting the call UI
- Added a "Switch Camera" button in realtime calls for front/rear camera switching on mobile and cycling multiple cameras on desktop; front camera preview is mirrored while rear preview is not

### v1.7.1 — 2026-12-23
- Gateway now multiplexes HTTP and HTTPS on the same listening port by default: auto-generates a self-signed certificate in `<data>/tls` with SANs for localhost and current machine IPs/hostname, so `https://<current host>:<NEXUS_PORT>/` works without an extra port or reverse proxy; custom certificates can be supplied via `NEXUS_TLS_CERT`/`NEXUS_TLS_KEY` and `NEXUS_TLS_DISABLED=1` disables HTTPS
- Fixed microphone/camera being unavailable when accessing via plain HTTP: the realtime call panel detects insecure contexts and shows a clear message plus an "Open HTTPS URL" button; after trusting the self-signed certificate (or using a valid HTTPS proxy) mic/camera permission works normally
- Public port forwarding or reverse proxies work with TCP passthrough or HTTPS termination; WebSocket automatically uses `wss://` over HTTPS

### v1.7.0 — 2026-12-23
- Added the built-in Realtime Voice & Video plugin: browser-to-agent real-time calls in direct and group chats with VAD hands-free turns, barge-in interruption, streaming text plus sentence-chunked TTS; group calls target one selected agent, lock the conversation while active and persist transcripts/artifacts to the original chat/group
- Same-origin WebSocket transport (no WebRTC/TURN) with automatic HTTP streaming fallback; all API/WebSocket URLs derive from the current origin so any HTTPS reverse proxy works without hardcoded host/port, including mobile browsers
- Video: local camera preview, automatic current-frame attachment per utterance and a "look now" action; vision understanding follows the called agent's Nexus LLM configuration and is injected before the agent prompt, degrading with a clear warning without blocking voice
- The Voice Models settings tab is now visible to all signed-in users: personal section for TTS provider/voice, personal OpenAI-compatible TTS/STT APIs, recording toggle, default mic/camera; admin section for global TTS/STT APIs, realtime duration/idle limits, recording policy, model directory/proxy/Python path
- Local voice engines: one-click Python dependency installation, download/delete for Faster Whisper (base/small/medium), SenseVoice and CosyVoice2 models, persistent local workers; Faster Whisper small is the default local ASR, with personal API > admin global API > built-in priority
- Call recording: personal auto-save setting default off, admin can force-disable; when enabled saves camera video plus mixed user+agent audio as WebM/MP4 depending on browser support, private to the initiator; raw audio/video is not stored by default

### v1.6.12 — 2026-12-23
- Refined the LLM provider list layout: tighter desktop table rows and action buttons, single-line action buttons, and ellipsis for long Base URLs
- Automatically switches to compact cards on narrow screens and mobile to avoid horizontal scrolling, keeping default model, model count, scope/Key, and actions readable

### v1.6.11 — 2026-12-23
- Fixed OpenCode showing `Model unavailable` with a custom Nexus provider/model by running an isolated standalone OpenCode process with a private config directory so the injected provider config is applied
- Fixed WorkBuddy (CodeBuddy CLI) rejecting custom Nexus provider/model by injecting a project-local `.codebuddy/models.json` custom OpenAI-compatible model mapping
- Provider connection test now performs a real `chat/completions` request with the selected default model instead of only checking `/models`

### v1.6.10 — 2026-12-23
- Fixed slow agent responses and long no-reply waits: removed whole-run workspace serialization; each chat session/group now runs in an isolated execution workspace and merges generated files back to the user workspace
- Remote agent workspaces are isolated per session instead of serialized per device
- Snapshot/file scans skip Python virtualenvs (including custom `.venv_*` names), `node_modules`, and similar dependency dirs; added hash caching and switched generated-file detection to fast metadata scans
- Session workspace mirroring links virtualenv directories via junctions so scripts keep working without scanning them
- Streaming messages left by a restart are marked as interrupted errors
- Added `phase24` test for fast replies and hung-session isolation

### v1.6.9 — 2026-12-23
- Fixed concurrent chat/group sessions leaking generated images/files into each other's replies: agent runs, generated-file scans, snapshots and rollbacks for a shared user workspace are now serialized; remote agent calls are serialized per target device to avoid remote workspace cross-contamination
- Removed development-stage labels: Phase 1/2/3 UI labels, plugin stage column, API `phase` fields and `NEXUS_PHASE`; renamed `SettingsPhase2.tsx` to `SettingsSections.tsx`
- Added `phase23` integration test for concurrent workspace isolation

### v1.6.8 — 2026-12-23
- Superadmin user management now covers users across all connected Nexus devices: the user list has a new first column "Device Name" and supports creating users, changing role/status, deleting, and assigning agent permissions on remote devices
- Fixed the agent-permission modal squeezing/hiding checkboxes for remote agents with long IDs, so they can be selected and saved on mobile
- Verified and added tests: superadmin can assign remote agents directly to normal users; admins can assign manually added remote agents to users

### v1.6.7 — 2026-12-23
- Fixed stale offline/test devices piling up in the Device Federation list: the embedded relay expires devices that stop heartbeating, and local sync now removes expired relay devices along with their proxy agents and mirrored global providers
- Test processes no longer register with the production embedded relay by default, preventing test devices from polluting the device list
- Added `phase22` integration test for relay expiry and local device list cleanup

### v1.6.6 — 2026-12-22
- Fixed Claude Code returning an empty reply when configured with a global LLM provider: if the local bridge yields no content, Nexus falls back to a direct reply through the configured global provider

### v1.6.5 — 2026-12-22
- Claude Code and OpenCode agents configured with a default global LLM provider now call that Nexus provider directly instead of relying on their CLI's own account/model config
- Added a built-in Anthropic-compatible bridge and OpenCode custom-provider config injection; failed CLI runs now surface clear error details instead of blank replies
- Added `phase21` integration test covering Claude/OpenCode replies through a Nexus global provider

### v1.6.4 — 2026-12-22
- Global (system-scope) LLM providers automatically sync to other connected Nexus devices, so cross-device agents can select and use them directly
- Provider enabled/disabled state, models, base URL, API key changes and deletion propagate; cross-device providers show their source device
- Integration test covers federated global provider auth call, sync, disable and delete propagation

### v1.6.3 — 2026-12-22
- Fixed mobile agent-selection dropdown not scrolling: scrolling inside the menu no longer closes it, with touch scrolling enabled

### v1.6.2 — 2026-12-22
- Any Nexus instance now embeds optional relay endpoints (`/api/register`, `/api/devices`, `/api/forward`, `/api/inbox`, `/health`), so it can act as a relay hub without running a separate service
- Default relay URL updated to `http://82.157.11.229:8090/`
- Automatically cleans up inactive LAN-discovered test devices older than 60 seconds

### v1.6.1 — 2026-12-22
- Fixed LAN discovery address selection and prevented manual device addresses from being overwritten; prefer 10.x LAN addresses
- Cross-device file sync now syncs only files referenced by the current message and supports chunked/batched transfer for large files, reducing cross-machine latency
- Fixed large workspace sync hitting the 4MB request limit and timing out remote agent calls

### v1.6.0 — 2026-12-22
- Added `apps/relay` (lightweight WebSocket/HTTP relay, no content persistence; default `http://82.157.11.229:40963/`, configurable) and a "Device Federation" settings page with device token view/reset/revoke and manual address+token/invite direct connect
- Nexus devices on the same relay auto-discover and interconnect with device signatures and end-to-end encrypted forwarding; LAN discovery, cached direct links and manual-token direct connections keep working when the relay is offline
- Added three-tier roles (superadmin / admin / user); superadmin manages agents across all connected devices by selecting device first, with create/edit/delete/toggle/default model/alias and streaming single/group calls
- Bidirectional file sync for cross-device single/group chats with conflict copies; clear errors when a remote device is offline
- Kept and extended friends: cross-device invite strings and "select device then search users" friend requests, two-way sync/offline retry, and binding remote agents to cross-device friends
- Added integration test `phase20` covering relay discovery, remote management, remote runs and file sync, relay-offline direct connections, manual token, role grants and cross-device friends

### v1.5.5 — 2026-12-22
- While a group chat is running, a blinking blue running indicator is shown next to the group name (same as direct chat); it disappears when the run ends

### v1.5.4 — 2026-12-22
- Group chat "顺序发言 / 并行回答" dropdown now uses the same compact custom dropdown menu as "选择成员", instead of the oversized native mobile picker

### v1.5.3 — 2026-12-22
- Group mode dropdown ("顺序发言 / 并行回答") font size now matches the adjacent "＋成员" button
- In group chat, `@mentioned` agents reply when mentions are used; without any `@mention`, all agents reply according to the sequential/parallel mode

### v1.5.2 — 2026-12-22
- While chat or group chat is running, the icon of the corresponding "聊天" / "群聊" navigation button blinks; blinking stops automatically when the run finishes

### v1.5.1 — 2026-12-22
- Fixed images and other attachments not rendering in anonymously shared conversations; shared pages now load and render referenced files anonymously (images, audio/video, PDF, HTML, text preview and download)
- The public share file endpoint only serves files actually referenced by messages in the shared session; unreferenced files remain inaccessible, and revoking/deleting invalidates file links too

### v1.5.0 — 2026-12-22
- Direct-chat history sessions now have an action menu: pin, share, rename, archive, delete
- Toggle between active and archived sessions; archived sessions can be restored
- Shared sessions get an anonymous read-only link `/share/chat/<token>`; copy the link or revoke sharing so the link stops working immediately

### v1.4.9 — 2026-12-22
- General & personal settings now include a toggle for direct-chat prompt suggestions (recommended questions shown when the composer is focused)
- Configurable number of displayed suggestions (1–5), default 1

### v1.4.8 — 2026-12-22
- Agent (local/remote) list: removed the "别名" action button and added an "别名" column right after "名称"; entering an alias saves automatically on blur or Enter
- Saved aliases are preferred everywhere in the UI: direct chat, group chat, member lists, @ mentions, agent dropdowns and the admin grant list
- Compact Agent list table; on mobile each row becomes a compact card so all columns are fully visible without horizontal scrolling

### v1.4.7 — 2026-12-22
- Group chat "成员已添加" (member added) notice now auto-dismisses after 5 seconds

### v1.4.6 — 2026-12-22
- Replaced the direct-chat agent select and group add-member selects with custom compact dropdown menus instead of the oversized native mobile picker
- Menu rows are about 28px tall with 13px text in a small rounded popup, scroll inside when needed, close on outside click/Esc, and open upward/downward automatically

### v1.4.5 — 2026-12-22
- Based on v1.4.2, reverting the v1.4.3/v1.4.4 DeepSeek Harness plugin market features
- Compact agent-selection dropdowns and candidate lists: direct-chat agent select, group add-member selects, and direct `/` / group `@` agent suggestion menus (smaller font, padding and height)

### v1.4.2 — 2026-12-22
- Direct/group chat copy button now copies only the current agent reply text (excluding thinking/tool calls and other messages); improved mobile non-secure HTTP fallback (fixed 1px transparent textarea + `execCommand('copy')`)
- Removed broken auto-discovery entries (GitHub Copilot CLI, Open Interpreter) and automatically cleans up previously discovered agents with those ids (delete when unused, disable when sessions exist)
- Verified working local agents: Echo, Prime Agent, Pi, Aider, DeepSeek Harness, OpenCode, Gemini CLI, Claude Code, WorkBuddy Code, Codex

### v1.4.1 — 2026-12-22
- Fixed Aider on Windows crashing with `UnicodeEncodeError` on `►`/GBK stdout by forcing `PYTHONIOENCODING=utf-8`, `PYTHONUTF8=1` and `TERM=xterm-256color`
- Aider now runs under a temporary `subst` drive root mapping the workspace (so GitPython cannot discover the parent Nexus `.git`); its history files go to temp paths and are cleaned up
- Filtered Aider startup lines and thinking block, emitting only the content after `ANSWER`
- Fixed copy buttons next to the speaker in direct and group chat: new `clipboard.ts` falls back to a hidden textarea + `execCommand('copy')` in non-secure HTTP contexts, with copied/failed status feedback

### v1.4.0 — 2026-12-22
- Agent alias setting (per current user) in the agent settings panel: the alias takes precedence in the direct-chat agent selector, session list, `/agent` suggestions, message sender headers, group member chips, `@` completion and group reply sender names
- Group `@mention` matching accepts the current user's alias for an agent
- Superadmin project name setting in Settings → System (default `Nexus`), synced to the top bar, login page and browser title
- Automatic local agent discovery: new Pi and Aider adapters, plus common install-directory search outside PATH (`~/.local/bin`, `~/.pi/agent/bin`, `~/.bun/bin`, `~/.cargo/bin`, AppData npm, pipx, Python Scripts, WinGet Links, etc.); rescan every 30s discovers newly installed common agents (Pi, Aider, Qwen Code, Crush, Cursor Agent, Copilot CLI, Open Interpreter, …), and admins can click "扫描本机智能体" or call `POST /api/v1/admin/agents/discover`
- New `user_agent_settings.alias` column (auto-migration), `tests/phase16.integration.test.mjs` and `tests/phase17.integration.test.mjs`

### v1.3.9 — 2026-12-22
- Group chat: only agents explicitly `@mentioned` in the message reply; no automatic replies when no agent is mentioned
- Mentions match agent display names (including whitespace-stripped names inserted by the UI `@` completer) or agent IDs; mentioning multiple agents makes all of them reply
- Group composer placeholder updated to "发送群消息（@ 智能体才会回复，# 文件）"
- Added `tests/phase15.integration.test.mjs`

### v1.3.8 — 2026-12-22
- Direct-chat prompt suggestion interaction: clicking the right `→` arrow sends that suggestion immediately; clicking the suggestion text fills the input box for editing
- Message actions in direct and group chat: fork `⑂` and rollback `↩` icons moved below the user's input message, with a new copy icon for user messages; assistant/agent replies keep TTS and copy
- Rollback now supports user messages: rolling back a user message hides that input and following replies, restores workspace files to before that turn, and can be restored from the rollback point
- Added `tests/phase14.integration.test.mjs`

### v1.3.7 — 2026-12-22
- Direct-chat prompt suggestions only appear while the input box is focused and hide when it loses focus

### v1.3.6 — 2026-12-22
- Fixed direct-chat prompt suggestion arrow: clicking `→` now only fills the input box (never auto-sends), with event default/propagation prevented and Enter ignored for 600ms after filling to avoid accidental mobile-keyboard sends

### v1.3.5 — 2026-12-22
- Faster TTS playback: long replies are split into sentence chunks, with the first chunk played as soon as it is ready and next chunks prefetched while playing
- Spoken text is cleaned of Markdown/rich formatting (`#`, `*`, backticks, `>`, `|`, `~`, `$`, list markers, link URLs, code blocks, LaTeX commands, emoji, etc.) on both client and server; TTS provider and cache use the cleaned text
- Added `apps/web/src/speech-text.ts` and `tests/phase13.integration.test.mjs`

### v1.3.4 — 2026-12-22
- Superadmins can check for updates in Settings → System (current/latest version, commits, release page and change list) and upgrade to the latest version in one click (fetch latest Git tag, install deps when needed, build frontend, auto-restart)
- Superadmins can restart the Nexus service in Settings → System (brief interruption, then automatic recovery)
- New endpoints `GET /api/v1/admin/system/update`, `POST /api/v1/admin/system/upgrade`, `POST /api/v1/admin/system/restart` and integration test `tests/phase12.integration.test.mjs`

### v1.3.3 — 2026-12-22
- Smaller direct-chat input font and placeholder text; unified mobile direct-chat composer controls at 38px height (textarea still auto-grows for multi-line input)
- Compact mobile top session strip: agent selector, 新会话 button and session title cards all 38px high
- Context-aware follow-up suggestions above the composer (3 prompts; LLM-generated when a provider is configured, heuristic fallback otherwise); each has a `→` arrow button that fills the input without sending; users can type freely without clicking

### v1.3.2 — 2026-12-22
- The "switched agent" notice banner in direct chat now auto-dismisses after 10 seconds (still dismissible manually).

### v1.3.1 — 2026-12-22
- Removed the default 600-second agent adapter timeout (`nexus timeout`); long tasks can run indefinitely unless `config.timeoutSeconds` is explicitly configured
- Running sessions show a blue blinking dot beside the title instead of the "运行中" text
- Smaller mobile bottom navigation buttons; group member chip remove `×` buttons (including agents) stay visible and tappable on phones
- All 11 integration test files pass

### v1.3.0 — 2026-12-22
- Shared agent management UI (`AgentsTab`) and unified `/api/v1/agents/manage` APIs for both admins and regular users; behavior differs only by permissions
- Regular users can create local/remote personal agents (remote via friend + friend's agent), edit name/default model/enable/disable/config/delete their own agents; shared agents support only personal model override and custom instructions
- User-created remote agents work in direct and group chat; personal agent deletion now cleans related sessions, group memberships and state
- Admin `/api/v1/admin/agents` remains compatible; per-user settings APIs unchanged
- Added `tests/phase10.integration.test.mjs`; all 11 test files pass

### v1.2.0 — 2026-12-22
- Regular users get Settings › Agents: per-user default LLM (system or personal provider) and custom instruction for granted agents, effective only for that user
- Runtime applies the personal model override and custom instruction in direct and group chat; new `user_agent_settings` table (migration v6) and `GET/PUT/DELETE /api/v1/agents/settings` APIs
- Settings responses omit internal agent config; grant and provider ownership are validated (other users' personal providers rejected)
- Added `tests/phase9.integration.test.mjs`; all 10 test files pass

### v1.1.1 — 2026-12-22
- Direct-chat agent switching (top dropdown or `/` menu) keeps the current session and carries prior user/assistant turns as context into the new agent; fixed user messages missing from history
- Prime Agent sessions/leases isolated under `data/agent-envs/prime-agent/<providerId>/` with one-time migration; orphan Nexus workers cleaned on startup/before resume; lease conflicts retried after removing the Nexus holder
- Added `tests/phase8.integration.test.mjs`; all 9 test files pass

### v1.1.0 — 2026-12-22
- Comprehensive responsive web UI overhaul: mobile bottom navigation, single-row session strips, always-visible group mode select, auto-growing composer, fixed mobile form overflow, card-style file table, landscape layout
- Rich message rendering: Markdown/GFM, syntax-highlighted code + copy, KaTeX, mhchem, Mermaid, inline image/audio/video/HTML/PDF/text previews
- Composer & actions: `/` agents & commands, `#` workspace-file context, `@` group member picker, TTS play/stop/resume toggle, copy/fork/rollback/timestamp
- LLM provider default models and per-agent model selection; Prime Agent provider config materialization
- Remote agents bound to a friend's agent, delegating execution
- Group-generated files synced to every user member's workspace with version snapshots
- Instant group mode switching; session/group fork APIs; workspace and group file access APIs
- Added `phase7` integration tests; all 8 test files pass

### v1.0.0 — 2026-12-21
- Cordis gateway, SQLite WAL, auth/RBAC, settings, audit, plugin manager, OpenAPI, base web UI
- Direct chat SSE, attachments, workspace files and snapshots, agent adapters
- Friends, group chat, channel webhooks, TTS, LLM providers, steer/queue, non-destructive rollback
- Third-party Cordis plugin install/enable/uninstall with runtime route lifecycle

## Known Limitations

- `memory`, `mcp`, and `skills` are fully implemented with scopes/UI/runtime injection; `tools` remains a reserved placeholder
- Outbound channel messages are best-effort callbacks; personal-account reverse-engineered connectors are out of scope
- Whether a CLI agent can use an arbitrary OpenAI-compatible provider depends on that CLI; the `openai` adapter, built-in `li` agent, and Prime Agent are fully wired by Nexus
- Group rollback restores the group owner's workspace snapshot; member workspace snapshots created by file sync are visible in the Files page
