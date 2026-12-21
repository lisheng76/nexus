# Nexus

Cordis-based multi-agent, multi-user workspace and chat platform.

## Phase 0 (completed)

- `apps/gateway` — Cordis host, HTTP API (`/api/v1`), OpenAPI, auth/RBAC, plugin loader, SQLite (WAL)
- `apps/web` — React + Vite + TypeScript frontend (login/register, admin users/agents/plugins/settings)
- `packages/contracts` — shared API types
- `packages/core` — shared backend helpers
- `plugins/*` — built-in Cordis plugins
- `packages/cli` — `nexus` launcher

## Phase 3 (current)

- **Third-party external plugins** (`plugins/plugin-manager` + Settings › Plugins):
  - `POST /api/v1/admin/plugins/install` supports `source: "upload"` (single `.mjs`/`.js` module), `"local"` directory (`nexus-plugin.json` or `package.json`), `"url"` (single module URL) and `"npm"` package (installed under `data/plugins` with `--ignore-scripts`).
  - `DELETE /api/v1/admin/plugins/:id` uninstalls external plugins; `PATCH /api/v1/admin/plugins/:id` enables/disables/configures them (loader creates/removes the plugin at runtime).
  - External plugins persist in SQLite `external_plugins` and are reloaded on gateway startup when enabled.
  - Example plugin: `examples/plugins/hello-nexus` (registers `GET /api/v1/hello-nexus`).
  - Admin UI: Plugins tab has install form (upload/local/url/npm), plugin type column and uninstall button.
- Gateway version `1.0.0` (Phase 3); default port remains **8091** (8090 agent-web is untouched).
- **Responsive web UI**: app shell uses `100dvh` with safe-area insets; on phones the sidebar becomes a bottom tab bar, the top bar compacts, chat/group sessions turn into a horizontal strip, Settings uses a horizontal scrollable tab strip, tables scroll horizontally, and form inputs use 16px text to avoid iOS focus zoom. Desktop layout is unchanged.
- **Default LLM model for providers & agents**:
  - Providers form: after entering Base URL + API Key, `获取模型列表` calls `POST /api/v1/providers/models` (uses the entered or stored key) and fills the `默认模型` dropdown; providers store `defaultModel`, can be edited and can refresh models inline.
  - Agents list: each agent has a `默认大模型` dropdown grouping system/personal providers and their models (stored as `config.llmProviderId` + `config.llmModel`); the create form supports it too.
  - At runtime (`AgentsService.run`) the selected provider's Base URL, decrypted API key and model are injected for the OpenAI-compatible adapter, and model + `NEXUS_LLM_*` / `OPENAI_*` env vars + `{{model}}` placeholder for CLI/generic adapters. Both single chat and group chat use the same resolved model.
  - Prime Agent: Nexus materializes an isolated coding-agent dir under `data/agent-envs/prime-agent/<providerId>/` with a generated `models.json` (provider `nexus`, Base URL, API key, model list) and `PRIME_AGENT_CODING_AGENT_DIR`, and runs `prime-agent --provider nexus --model <selected model>`, so any added OpenAI-compatible provider/model works in Prime Agent chat and group chat.
  - Provider `测试` / `刷新模型` buttons show connection results inline in the provider row as well as in the top banner; the add/edit form has `测试连接并获取模型`.
- **Remote agents from friends**:
  - Creating an agent with `类型 = 远程` shows a `好友名称` dropdown (accepted friends) and a `好友的智能体` dropdown loaded from `GET /api/v1/friends/:userId/agents` (the friend's own agents plus agents shared/granted to them).
  - The stored agent config keeps `remoteUserId` + `remoteAgentId`. Server-side validation requires an accepted friendship and an agent the friend can actually use.
  - At runtime the remote agent delegates to the friend's agent configuration (adapter, model, provider credentials); it works in single chat and group chat. Deleted/disabled targets return a clear error.
- **Group-generated files synced to all member workspaces**:
  - Before a group run, Nexus scans the owner's workspace; after all agents finish it diffs the workspace (path + sha256) and collects newly generated/modified files.
  - Each generated file is copied (preserving relative paths) into every user member's workspace (owner + `user` group members); personal pre-existing files are never copied.
  - A version snapshot is created in every member workspace (label `群聊「…」生成 N 个文件（同步）`) so the generated files are tracked in Files › 快照 version management.
  - Group chat SSE emits `files_synced` and the UI shows a notice listing synced files.
  - Built-in agent `llm`（通用大模型）uses the `openai` adapter and follows its selected provider/model.
- **Rich message rendering & composer helpers**:
  - Markdown (GFM tables/lists/blockquotes), syntax-highlighted code blocks with copy button, KaTeX math (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`) and mhchem chemistry (`\ce{...}` / `\pu{...}`, bare or inside math), Mermaid diagrams (` ```mermaid `).
  - File blocks render inline: images, audio, video, HTML web pages (sandboxed iframe), PDF, and text previews (Markdown, code, JSON pretty-print, CSV/TSV table) with download link. Agent-generated/changed files are attached to replies automatically.
  - Chat/group reply actions: speaker toggle ( 🔊 playing → click stops and shows 🔇 → click resumes and restores 🔊), copy, fork (`⑂` creates a new chat session / new group chat up to that message, or "从此消息创建新会话"), rollback and message timestamp at the far right.
  - Group header mode dropdown (`顺序发言` / `并行回答`, editable by any group member) updates immediately via `PATCH /api/v1/groups/:id`; on phones the header compacts to title + always-visible mode select + `＋成员` toggle, member chips scroll horizontally.
  - Responsive polish: single-row horizontally scrollable session strips, bottom tab bar with icons and safe-area insets, auto-growing composer, stacked mobile forms with `minmax(0,1fr)` (no clipped inputs), card-style mobile file table, touch-sized action buttons, landscape-phone layout that hides non-essential strips, and scrollable tables/previews.
  - Group composer `@` picks any group member from a list; chat/group composer `#` picks workspace files as context (`contextFiles`; content is inlined into the prompt, listed in message blocks and removable chips).
  - Chat composer `/` lists available agents (switch the current conversation via `PATCH /api/v1/chat/sessions/:id { agentId }`) and commands (`/new`, `/stop`, `/clear`, `/help`).
  - New endpoints: `POST /api/v1/chat/sessions/:id/fork`, `POST /api/v1/groups/:id/fork`, `GET /api/v1/files/all`, `GET /api/v1/groups/:id/files`, `GET /api/v1/groups/:id/files/raw`.
  - Built-in agent `llm`（通用大模型）uses the `openai` adapter and follows its selected provider/model.

## Phase 2 (completed)

- **Friends plugin** (`plugins/friends`): friend search/requests/accept/reject/remove, invite codes, channel contact list.
- **Group chat plugin** (`plugins/group-chat`): groups with `agent` / `user` / `channel_contact` members, sequential/parallel agent replies, shared context, SSE streaming, attachments, queued messages, owner/member permissions, snapshot per agent reply.
- **Channels plugin** (`plugins/channels`): admin-managed webhook channels (`generic`, `qq`, `wecom`), token verification, external group bindings, inbound messages to groups, best-effort outbound callback URL.
- **TTS plugin** (`plugins/tts`): `edge-tts` + OpenAI-compatible `/audio/speech`, voice list, MP3 cache, system config (`/api/v1/admin/tts`) and `/api/v1/tts/synthesize`; chat/group assistant replies have a 🔊 button that reads the whole reply.
- **Rollback plugin** (`plugins/rollback`): non-destructive rollback for chat and group agent replies: saves a backup snapshot, hides later messages, restores the workspace snapshot taken before the reply, and lets the owner restore the original branch/file state via rollback points.
- **Providers plugin** (`plugins/providers`): system/user LLM provider management with AES-256-GCM encrypted API keys, masked responses, model list and connection test.
- **Chat steer**: stateless adapters (`echo`, `openai`, `generic`) steer by aborting the current run and restarting with the new message; stateful CLI adapters queue the new message and run it automatically after the current reply finishes.
- **Web UI**: new Group chat view (friends + agents + channel contacts, streaming, speaker/undo, restore branch), Chat speaker/undo/restore buttons, Settings tabs for Friends/Contacts, LLM Providers, TTS and Channels.

## Phase 1 (completed)

- **Chat plugin** (`plugins/chat`):
  - `GET/POST /api/v1/chat/sessions`, `GET/PATCH/DELETE /api/v1/chat/sessions/:id`
  - `GET /api/v1/chat/sessions/:id/messages`, `POST /api/v1/chat/sessions/:id/messages`
  - `POST /api/v1/chat/sessions/:id/attachments` (base64 upload, stored in the user's workspace `uploads/`)
  - `GET /api/v1/chat/sessions/:id/events` (SSE: `run_start`, `thinking_delta`, `text_delta`, `tool_start`, `tool_end`, `message`, `run_end`)
  - `POST /api/v1/chat/sessions/:id/abort`
  - Messages sent while a run is active are stored as `queued` and run automatically after the current reply finishes.
  - Per-user sessions/messages/attachments are isolated in SQLite; snapshots are recorded before each assistant turn.
- **Files plugin** (`plugins/files`):
  - Per-user workspace at `data/workspaces/<userId>/` with path traversal / symlink escape protection.
  - `GET /api/v1/files`, `GET /api/v1/files/read`, `GET /api/v1/files/raw`, `POST /api/v1/files/write`, `mkdir`, `delete`, `move`, `upload`
  - Content-addressed workspace snapshots (`workspace_snapshots`, `workspace_snapshot_files`) and `GET /api/v1/files/snapshots`
- **Agent adapter runtime** (`plugins/agents`):
  - Built-in adapters: `echo`, `prime-agent`, `dsh`, `opencode`, `gemini`, `claude`, `workbuddy`, `codex`, `openai` (OpenAI-compatible remote), `generic` (custom CLI)
  - Built-in system agents are seeded when their command is found on PATH; admins can create/edit/disable agents and grant them to users.
  - Native session resume: prime-agent `--resume`, dsh `--session-id`, claude `--resume`, gemini `--resume`, opencode `--session`, codex `exec resume`.
- **Web UI**:
  - Chat workspace: session list, streaming output (thinking/text/tool cards), attachments, queue/abort.
  - Files workspace: browse, upload, edit text, image preview, download, delete, snapshots.
  - Settings remains for users/agents/plugins/system/audit/profile/API tokens.

## Development

```bash
pnpm install
pnpm build
NEXUS_PORT=8091 NEXUS_ADMIN_USER=admin NEXUS_ADMIN_PASSWORD=... pnpm start
```

Default gateway port is `8091`. Data is stored under `NEXUS_DATA_DIR` (default `./data`):
- `nexus.db` — SQLite (WAL)
- `workspaces/<userId>/` — per-user workspaces (Phase 1+)

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `NEXUS_PORT` | `8091` | HTTP listen port |
| `NEXUS_HOST` | `0.0.0.0` | HTTP listen host |
| `NEXUS_DATA_DIR` | `./data` | Data directory |
| `NEXUS_SECRET` | auto-generated file | AES-256-GCM master key for secrets at rest |
| `NEXUS_ADMIN_USER` | `admin` | Bootstrap superadmin username |
| `NEXUS_ADMIN_PASSWORD` | auto-generated (logged once) | Bootstrap superadmin password |
| `NEXUS_WEB_DIST` | `apps/web/dist` | Built frontend directory |
