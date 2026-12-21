# Nexus

Cordis-based multi-agent, multi-user workspace and chat platform.

## Phase 0

- `apps/gateway` — Cordis host, HTTP API (`/api/v1`), OpenAPI, auth/RBAC, plugin loader, SQLite (WAL)
- `apps/web` — React + Vite + TypeScript frontend (login/register, admin users/agents/plugins/settings)
- `packages/contracts` — shared API types
- `packages/core` — shared backend helpers
- `plugins/*` — built-in Cordis plugins
- `packages/cli` — `nexus` launcher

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
