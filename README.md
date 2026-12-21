# Nexus

Cordis-based multi-agent, multi-user workspace and chat platform.

## Phase 0 (completed)

- `apps/gateway` — Cordis host, HTTP API (`/api/v1`), OpenAPI, auth/RBAC, plugin loader, SQLite (WAL)
- `apps/web` — React + Vite + TypeScript frontend (login/register, admin users/agents/plugins/settings)
- `packages/contracts` — shared API types
- `packages/core` — shared backend helpers
- `plugins/*` — built-in Cordis plugins
- `packages/cli` — `nexus` launcher

## Phase 1 (current)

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
