import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import Loader from "@deepseek-ai/cordis-plugin-loader";
import type { HealthResponse } from "@nexus/contracts";
import { HttpServer, NEXUS_VERSION, errorBody, resolveTlsMaterial } from "@nexus/core";
import type { CatalogEntry } from "@nexus/plugin-manager";
import { registerSystemRoutes } from "./system";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "../../..");

const DATA_DIR = resolve(process.env.NEXUS_DATA_DIR || join(REPO_ROOT, "data"));
const PORT = Number(process.env.NEXUS_PORT || 8091);
const HOST = process.env.NEXUS_HOST || "0.0.0.0";
const WEB_DIST = resolve(process.env.NEXUS_WEB_DIST || join(REPO_ROOT, "apps/web/dist"));
const ADMIN_USER = process.env.NEXUS_ADMIN_USER || "admin";
const ADMIN_PASSWORD = process.env.NEXUS_ADMIN_PASSWORD || "";

if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });

export const CATALOG: CatalogEntry[] = [
  { id: "storage-sqlite", name: "SQLite Storage", version: "0.1.0", description: "SQLite (WAL) storage, schema migrations and data access", scope: "system", kind: "core", requires: [], enabled: true, configurable: false, module: "@nexus/plugin-storage-sqlite", core: true },
  { id: "auth-users", name: "Authentication & Users", version: "0.1.0", description: "Local accounts, Argon2id passwords, sessions, API tokens and registration", scope: "system", kind: "core", requires: ["storage-sqlite"], enabled: true, configurable: false, module: "@nexus/plugin-auth-users", core: true },
  { id: "settings", name: "Settings", version: "0.1.0", description: "System settings and per-user preferences", scope: "system", kind: "builtin", requires: ["storage-sqlite", "auth-users"], enabled: true, configurable: true, module: "@nexus/plugin-settings", core: false },
  { id: "audit", name: "Audit Log", version: "0.1.0", description: "Administrative audit trail", scope: "system", kind: "builtin", requires: ["storage-sqlite", "auth-users"], enabled: true, configurable: false, module: "@nexus/plugin-audit", core: false },
  { id: "rbac", name: "RBAC & Agent Grants", version: "0.1.0", description: "Roles, per-user agent grants and effective agent access", scope: "system", kind: "core", requires: ["storage-sqlite", "auth-users"], enabled: true, configurable: false, module: "@nexus/plugin-rbac", core: true },
  { id: "agents", name: "Agent Registry", version: "0.1.0", description: "Local and remote agent definitions and administration", scope: "system", kind: "builtin", requires: ["storage-sqlite", "rbac"], enabled: true, configurable: true, module: "@nexus/plugin-agents", core: false },
  { id: "plugin-manager", name: "Plugin Manager", version: "0.1.0", description: "Built-in plugin catalog, enable/disable and configuration", scope: "system", kind: "core", requires: ["storage-sqlite", "auth-users", "loader"], enabled: true, configurable: false, module: "@nexus/plugin-manager", core: true },
  { id: "chat", name: "Chat", version: "0.1.0", description: "Chat sessions, messages, streaming and steering", scope: "admin", kind: "builtin", requires: ["auth-users", "rbac", "agents"], enabled: true, configurable: true, module: "@nexus/plugin-chat", core: false },
  { id: "files", name: "Files & Workspaces", version: "0.1.0", description: "Per-user workspaces, uploads, previews and file versions", scope: "admin", kind: "builtin", requires: ["auth-users"], enabled: true, configurable: true, module: "@nexus/plugin-files", core: false },
  { id: "group-chat", name: "Group Chat", version: "0.1.0", description: "Multi-agent and multi-user group conversations", scope: "admin", kind: "builtin", requires: ["chat", "friends"], enabled: true, configurable: true, module: "@nexus/plugin-group-chat", core: false },
  { id: "friends", name: "Friends", version: "0.1.0", description: "Friend requests, invite links and contact identities", scope: "admin", kind: "builtin", requires: ["auth-users"], enabled: true, configurable: true, module: "@nexus/plugin-friends", core: false },
  { id: "channels", name: "Channels", version: "0.1.0", description: "WeChat / QQ / WeCom webhook channel adapters", scope: "admin", kind: "builtin", requires: ["group-chat"], enabled: true, configurable: true, module: "@nexus/plugin-channels", core: false },
  { id: "tts", name: "Voice & TTS", version: "0.1.0", description: "Speech synthesis providers and playback cache", scope: "admin", kind: "builtin", requires: ["auth-users"], enabled: true, configurable: true, module: "@nexus/plugin-tts", core: false },
  { id: "realtime", name: "Realtime Voice & Video", version: "0.1.0", description: "Real-time voice/video calls with agents, local ASR/TTS models and call recording", scope: "admin", kind: "builtin", requires: ["auth-users", "agents", "chat", "group-chat", "tts", "files"], enabled: true, configurable: true, module: "@nexus/plugin-realtime", core: false },
  { id: "rollback", name: "Rollback & Snapshots", version: "0.1.0", description: "Non-destructive conversation and workspace rollback", scope: "admin", kind: "builtin", requires: ["chat", "files"], enabled: true, configurable: true, module: "@nexus/plugin-rollback", core: false },
  { id: "memory", name: "Memory", version: "0.1.0", description: "System/user memory resources", scope: "admin", kind: "builtin", requires: ["auth-users"], enabled: true, configurable: true, module: "@nexus/plugin-memory", core: false },
  { id: "mcp", name: "MCP", version: "0.1.0", description: "Model Context Protocol server management", scope: "admin", kind: "builtin", requires: ["auth-users"], enabled: true, configurable: true, module: "@nexus/plugin-mcp", core: false },
  { id: "skills", name: "Skills", version: "0.1.0", description: "System/user skills registry", scope: "admin", kind: "builtin", requires: ["auth-users"], enabled: true, configurable: true, module: "@nexus/plugin-skills", core: false },
  { id: "tools", name: "Tools", version: "0.1.0", description: "System/user tool registry", scope: "admin", kind: "builtin", requires: ["auth-users"], enabled: true, configurable: true, module: "@nexus/plugin-tools", core: false },
  { id: "providers", name: "LLM Providers", version: "0.1.0", description: "LLM provider and API key management", scope: "system", kind: "builtin", requires: ["auth-users"], enabled: true, configurable: true, module: "@nexus/plugin-providers", core: false },
  { id: "federation", name: "Device Federation", version: "0.1.0", description: "Cross-device relay, P2P discovery, remote agents, file sync and remote friends", scope: "system", kind: "builtin", requires: ["storage-sqlite", "auth-users", "agents", "files", "friends"], enabled: true, configurable: true, module: "@nexus/plugin-federation", core: false },
];

const PLACEHOLDER_IDS = ["files", "chat", "group-chat", "friends", "channels", "tts", "rollback", "memory", "mcp", "skills", "tools"];

function openApiDocument(port: number): Record<string, unknown> {
  const json = (schema: Record<string, unknown>) => ({ "application/json": { schema } });
  const ok = { description: "OK", content: json({ type: "object" }) };
  const auth = [{ cookieAuth: [] }, { bearerAuth: [] }];
  return {
    openapi: "3.1.0",
    info: {
      title: "Nexus API",
      version: NEXUS_VERSION,
      description: "Nexus gateway API. Authentication: HttpOnly session cookie or personal API token (Bearer nx_...).",
    },
    servers: [{ url: `http://localhost:${port}` }],
    components: {
      securitySchemes: {
        cookieAuth: { type: "apiKey", in: "cookie", name: "nexus_session" },
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "nx_<token>" },
      },
    },
    paths: {
      "/api/v1/health": { get: { summary: "Health check", responses: { "200": ok } } },
      "/api/v1/auth/setup": { get: { summary: "Setup and registration status", responses: { "200": ok } } },
      "/api/v1/auth/login": { post: { summary: "Login with username/password (sets session cookie)", responses: { "200": ok } } },
      "/api/v1/auth/register": { post: { summary: "Self-register when registration is enabled", responses: { "201": ok } } },
      "/api/v1/auth/logout": { post: { summary: "Logout", responses: { "200": ok } } },
      "/api/v1/auth/me": { get: { summary: "Current user", security: auth, responses: { "200": ok } } },
      "/api/v1/auth/tokens": {
        get: { summary: "List personal API tokens", security: auth, responses: { "200": ok } },
        post: { summary: "Create personal API token (returned once)", security: auth, responses: { "201": ok } },
      },
      "/api/v1/auth/tokens/{id}": { delete: { summary: "Delete personal API token", security: auth, responses: { "204": { description: "Deleted" } } } },
      "/api/v1/settings/public": { get: { summary: "Public system settings", responses: { "200": ok } } },
      "/api/v1/settings": { get: { summary: "System settings and personal preferences", security: auth, responses: { "200": ok } } },
      "/api/v1/settings/profile": { put: { summary: "Update own display name / password", security: auth, responses: { "200": ok } } },
      "/api/v1/settings/preferences": { put: { summary: "Update own preferences", security: auth, responses: { "200": ok } } },
      "/api/v1/admin/settings": { put: { summary: "Update system settings (superadmin)", security: auth, responses: { "200": ok } } },
      "/api/v1/agents": { get: { summary: "Agents available to current user", security: auth, responses: { "200": ok } } },
      "/api/v1/admin/agents": {
        get: { summary: "List all agents (superadmin)", security: auth, responses: { "200": ok } },
        post: { summary: "Create agent (superadmin)", security: auth, responses: { "201": ok } },
      },
      "/api/v1/admin/agents/{id}": {
        patch: { summary: "Update agent (superadmin)", security: auth, responses: { "200": ok } },
        delete: { summary: "Delete agent (superadmin)", security: auth, responses: { "204": { description: "Deleted" } } },
      },
      "/api/v1/users": {
        get: { summary: "List users with grants (superadmin)", security: auth, responses: { "200": ok } },
        post: { summary: "Create user (superadmin)", security: auth, responses: { "201": ok } },
      },
      "/api/v1/users/{id}": {
        patch: { summary: "Update user (superadmin)", security: auth, responses: { "200": ok } },
        delete: { summary: "Delete user (superadmin)", security: auth, responses: { "204": { description: "Deleted" } } },
      },
      "/api/v1/users/{id}/agents": {
        get: { summary: "Get user agent grants (superadmin)", security: auth, responses: { "200": ok } },
        put: { summary: "Replace user agent grants (superadmin)", security: auth, responses: { "200": ok } },
      },
      "/api/v1/plugins": { get: { summary: "List built-in plugins (superadmin)", security: auth, responses: { "200": ok } } },
      "/api/v1/admin/plugins/{id}": { patch: { summary: "Enable/disable plugin (superadmin)", security: auth, responses: { "200": ok } } },
      "/api/v1/admin/audit": { get: { summary: "Audit logs (superadmin)", security: auth, responses: { "200": ok } } },
    },
  };
}

async function main(): Promise<void> {
  const root = new Context();
  const tlsDisabled = process.env.NEXUS_TLS_DISABLED === "1" || String(process.env.NEXUS_TLS_DISABLED || "").toLowerCase() === "true";
  const tls = tlsDisabled
    ? null
    : resolveTlsMaterial(DATA_DIR, {
      certPath: process.env.NEXUS_TLS_CERT || "",
      keyPath: process.env.NEXUS_TLS_KEY || "",
      auto: true,
      extraHosts: String(process.env.NEXUS_TLS_HOSTS || "").split(",").map((s) => s.trim()).filter(Boolean),
    });
  await root.plugin(HttpServer, { host: HOST, port: PORT, staticDir: WEB_DIST, ...(tls ? { tls } : {}) });
  const http = root.http;

  http.get("/api/v1/health", (rc) => {
    const body: HealthResponse = { ok: true, name: "nexus", version: NEXUS_VERSION, time: new Date().toISOString() };
    rc.sendJson(200, body);
  });
  http.get("/api/v1/openapi.json", (rc) => {
    rc.sendJson(200, openApiDocument(PORT));
  });
  http.get("/api/v1/meta", (rc) => {
    rc.sendJson(200, { name: "nexus", version: NEXUS_VERSION, docs: "/api/v1/openapi.json", https: http.tlsEnabled });
  });

  await root.plugin(Loader, { baseUrl: import.meta.url });

  const entries: Array<{ id: string; name: string; config: Record<string, unknown> }> = [
    { id: "storage-sqlite", name: "@nexus/plugin-storage-sqlite", config: { dataDir: DATA_DIR } },
    { id: "auth-users", name: "@nexus/plugin-auth-users", config: { adminUser: ADMIN_USER, adminPassword: ADMIN_PASSWORD } },
    { id: "settings", name: "@nexus/plugin-settings", config: {} },
    { id: "audit", name: "@nexus/plugin-audit", config: {} },
    { id: "rbac", name: "@nexus/plugin-rbac", config: {} },
    { id: "providers", name: "@nexus/plugin-providers", config: {} },
    { id: "agents", name: "@nexus/plugin-agents", config: {} },
    { id: "plugin-manager", name: "@nexus/plugin-manager", config: { catalog: CATALOG } },
    ...PLACEHOLDER_IDS.map((id) => ({ id, name: `@nexus/plugin-${id}`, config: {} })),
    { id: "realtime", name: "@nexus/plugin-realtime", config: {} },
    { id: "federation", name: "@nexus/plugin-federation", config: {} },
  ];

  for (const entry of entries) {
    await root.loader.create({ id: entry.id, name: entry.name, config: entry.config } as any);
  }
  await root.loader.await();

  registerSystemRoutes({
    http,
    auth: (root as any).auth as any,
    audit: (root as any).audit || null,
    rootDir: REPO_ROOT,
    repoRoot: REPO_ROOT,
    version: NEXUS_VERSION,
  });

  const address = await http.listen();
  root.logger.info("Nexus gateway listening on http%s://%s:%d (data: %s)", http.tlsEnabled ? "s (and http)" : "", address.host, address.port, DATA_DIR);

  const shutdown = async (signal: string) => {
    root.logger.info("Received %s, shutting down", signal);
    try {
      await root.fiber.dispose();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(errorBody("STARTUP_FAILED", String(err?.stack || err)));
  process.exit(1);
});
