import { spawn } from "node:child_process";
import { Context, Service } from "@deepseek-ai/cordis";
import type { UserPublic } from "@nexus/contracts";
import { HttpError, asString, decryptSecret, encryptSecret, isRecord, loadMasterKey, newId, nowIso, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";
import { getMcpPool } from "../../agents/src/agentic/mcp-client";

type Scope = "system" | "admin" | "user";
interface AuthLike { requireUser(rc: RouteContext): Promise<UserPublic>; }
interface AuditLike { log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void; }

function normScope(v: unknown): Scope { return v === "system" || v === "admin" ? v : "user"; }
function isFederated(row: any): boolean { return !!String(row?.federation_device_id || ""); }
function canManage(user: UserPublic, row: any): boolean {
  if (isFederated(row)) return false;
  const scope = normScope(row.scope);
  if (scope === "user") return String(row.owner_user_id || "") === user.id;
  if (user.role === "superadmin") return true;
  if (scope === "system") return false;
  if (scope === "admin") return user.role === "admin";
  return false;
}
function canSee(user: UserPublic, row: any, grant: number | null): boolean {
  if (isFederated(row)) {
    if (normScope(row.scope) !== "system" || Number(row.enabled) === 0) return false;
    return true;
  }
  const scope = normScope(row.scope);
  if (scope === "user") return String(row.owner_user_id || "") === user.id;
  if (canManage(user, row)) return true;
  if (Number(row.enabled) === 0) return false;
  if (grant === 0) return false;
  return true;
}
function canManageGrants(user: UserPublic, row: any): boolean {
  if (isFederated(row)) return false;
  const scope = normScope(row.scope);
  if (scope === "user") return false;
  if (user.role === "superadmin") return true;
  return scope === "admin" && user.role === "admin";
}
function parseArgs(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") { try { const p = JSON.parse(v); return Array.isArray(p) ? p.map(String) : []; } catch { return []; } }
  return [];
}
function parseTools(v: unknown): any[] {
  if (typeof v !== "string" || !v) return [];
  try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
}
function maskRecord(obj: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(obj || {})) out[k] = "***";
  return out;
}
function stringRecord(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isRecord(v)) for (const [k, val] of Object.entries(v)) if (val !== undefined && val !== null) out[String(k)] = String(val);
  return out;
}

async function testMcp(server: any, env: Record<string, string>, headers: Record<string, string>): Promise<{ tools: any[]; serverInfo?: any }> {
  if (server.transport === "http") {
    const url = String(server.url || "").trim();
    if (!url) throw new Error("URL is required for HTTP MCP server");
    const rpc = async (id: number, method: string, params: unknown) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(12000),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      const ct = String(res.headers.get("content-type") || "");
      if (ct.includes("text/event-stream")) {
        for (const line of text.split(/\r?\n/)) {
          const m = /^data:\s*(.*)$/.exec(line.trim());
          if (!m) continue;
          try { const obj = JSON.parse(m[1]); if (obj.id === id) return obj; } catch { /* ignore */ }
        }
        throw new Error("MCP HTTP SSE response missing JSON-RPC result");
      }
      return JSON.parse(text);
    };
    const init = await rpc(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "nexus", version: "1.0.0" } });
    if (init?.error) throw new Error(String(init.error.message || "initialize failed"));
    const list = await rpc(2, "tools/list", {});
    if (list?.error) throw new Error(String(list.error.message || "tools/list failed"));
    return { tools: Array.isArray(list?.result?.tools) ? list.result.tools : [], serverInfo: init?.result?.serverInfo || null };
  }
  const command = String(server.command || "").trim();
  if (!command) throw new Error("command is required for stdio MCP server");
  const args = parseArgs(server.args_json);
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(path|pathext|systemroot|comspec|temp|tmp|tmpdir|lang|prefix|ld_library_path)$/i.test(key))), ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let buffer = "";
    let stderr = "";
    let initialized = false;
    let settled = false;
    let tools: any[] = [];
    let serverInfo: any = null;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ignore */ }
      if (err) reject(err); else resolve({ tools, serverInfo });
    };
    const send = (obj: unknown) => { try { child.stdin.write(JSON.stringify(obj) + "\n"); } catch { /* ignore */ } };
    const handleMessage = (obj: any) => {
      if (!obj || typeof obj !== "object") return;
      if (obj.id === 1) {
        if (obj.error) { finish(new Error(String(obj.error.message || "initialize failed"))); return; }
        serverInfo = obj.result?.serverInfo || null;
        initialized = true;
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      } else if (obj.id === 2) {
        if (obj.error) { finish(new Error(String(obj.error.message || "tools/list failed"))); return; }
        tools = Array.isArray(obj.result?.tools) ? obj.result.tools : [];
        finish();
      }
    };
    const parseBuffer = () => {
      for (;;) {
        const idx = buffer.indexOf("\n");
        if (idx < 0) break;
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        if (line.startsWith("{")) {
          try { handleMessage(JSON.parse(line)); } catch { /* ignore non-JSON */ }
        }
      }
    };
    child.stdout.on("data", (d) => { buffer += d.toString("utf8"); parseBuffer(); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); if (stderr.length > 4000) stderr = stderr.slice(-4000); });
    child.on("error", (e) => finish(new Error(`spawn failed: ${e.message}`)));
    child.on("exit", (code) => { if (!settled) finish(new Error(`MCP server exited (${code ?? "?"}): ${stderr.trim().slice(-300)}`)); });
    const timer = setTimeout(() => finish(new Error(`MCP test timeout: ${stderr.trim().slice(-300) || "no response"}`)), 12000);
    timer.unref?.();
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "nexus", version: "1.0.0" } } });
    // Some servers need initialized notification immediately after initialize response; handled in handleMessage.
    void initialized;
  });
}

export class McpService extends Service {
  static inject = ["db", "http", "auth"] as string[];
  private ctx: Context;
  private readonly masterKey: Buffer;
  constructor(ctx: Context) {
    super(ctx, "mcp");
    this.ctx = ctx;
    this.masterKey = loadMasterKey(this.db.dataDir);
    const http = ctx.http as HttpServer;
    const db = this.db;
    db.run(`CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      transport TEXT NOT NULL DEFAULT 'stdio', command TEXT NOT NULL DEFAULT '', args_json TEXT NOT NULL DEFAULT '[]',
      env_encrypted TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', headers_encrypted TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT 'user', owner_user_id TEXT, enabled INTEGER NOT NULL DEFAULT 1,
      tools_json TEXT NOT NULL DEFAULT '[]', last_status TEXT NOT NULL DEFAULT '', last_error TEXT NOT NULL DEFAULT '',
      last_checked_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS resource_grants (
      resource_type TEXT NOT NULL, resource_id TEXT NOT NULL, user_id TEXT NOT NULL,
      granted INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, PRIMARY KEY (resource_type, resource_id, user_id)
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS mcp_user_settings (
      user_id TEXT NOT NULL, server_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL, PRIMARY KEY (user_id, server_id)
    )`);
    try { db.run("ALTER TABLE mcp_servers ADD COLUMN federation_device_id TEXT NOT NULL DEFAULT ''"); } catch { /* already present */ }
    try { db.run("ALTER TABLE mcp_servers ADD COLUMN federation_device_name TEXT NOT NULL DEFAULT ''"); } catch { /* already present */ }

    http.get("/api/v1/mcp/servers", async (rc) => {
      const user = await this.requireUser(rc);
      const scope = rc.query.get("scope") ? normScope(rc.query.get("scope")) : "";
      const grants = this.grantMap("mcp", user.id);
      const uses = this.useMap(user.id);
      const servers = db.all<any>("SELECT * FROM mcp_servers ORDER BY CASE scope WHEN 'user' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, updated_at DESC, created_at DESC")
        .filter((r) => !scope || normScope(r.scope) === scope)
        .filter((r) => canSee(user, r, grants.get(String(r.id)) ?? null))
        .map((r) => this.rowToServer(r, user, grants.get(String(r.id)) ?? null, uses.get(String(r.id)) ?? true));
      rc.sendJson(200, { servers });
    });

    http.post("/api/v1/mcp/servers", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const scope = this.assertScope(user, normScope(body.scope));
      const name = asString(body.name, "name", { min: 1, max: 120 });
      const transport = body.transport === "http" ? "http" : "stdio";
      const command = typeof body.command === "string" ? body.command.trim().slice(0, 500) : "";
      const args = parseArgs(body.args);
      const url = typeof body.url === "string" ? body.url.trim().slice(0, 1000) : "";
      const env = stringRecord(body.env);
      const headers = stringRecord(body.headers);
      if (transport === "stdio" && !command) throw new HttpError(400, "VALIDATION_ERROR", "command is required for stdio transport");
      if (transport === "http" && !url) throw new HttpError(400, "VALIDATION_ERROR", "url is required for http transport");
      const id = newId("mcp");
      const now = nowIso();
      db.run(
        `INSERT INTO mcp_servers (id, name, description, transport, command, args_json, env_encrypted, url, headers_encrypted, scope, owner_user_id, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, name, typeof body.description === "string" ? body.description.slice(0, 1000) : "", transport, command, JSON.stringify(args),
        env && Object.keys(env).length ? encryptSecret(JSON.stringify(env), this.masterKey) : "", url,
        headers && Object.keys(headers).length ? encryptSecret(JSON.stringify(headers), this.masterKey) : "",
        scope, scope === "system" ? null : user.id, body.enabled === false ? 0 : 1, now, now,
      );
      this.auditLog(user, "mcp.create", id, { scope, name, transport });
      this.notifyPeers();
      const created = db.get<any>("SELECT * FROM mcp_servers WHERE id = ?", id);
      this.propagateMcp(created);
      rc.sendJson(201, { server: this.rowToServer(created, user, null, true) });
    });

    http.get("/api/v1/mcp/servers/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireServer(rc.params.id);
      const grant = this.grantFor("mcp", row.id, user.id);
      if (!canSee(user, row, grant)) throw new HttpError(404, "MCP_NOT_FOUND", "MCP server not found");
      rc.sendJson(200, { server: this.rowToServer(row, user, grant, this.userSetting(user.id, row.id)) });
    });

    http.patch("/api/v1/mcp/servers/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireServer(rc.params.id);
      if (!canManage(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this MCP server");
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const scope = body.scope !== undefined ? this.assertScope(user, normScope(body.scope)) : normScope(row.scope);
      const transport = body.transport !== undefined ? (body.transport === "http" ? "http" : "stdio") : String(row.transport || "stdio");
      const command = body.command !== undefined ? String(body.command).trim().slice(0, 500) : String(row.command || "");
      const args = body.args !== undefined ? parseArgs(body.args) : parseArgs(row.args_json);
      const url = body.url !== undefined ? String(body.url).trim().slice(0, 1000) : String(row.url || "");
      const envEnc = body.env !== undefined ? this.encryptRecord(body.env) : String(row.env_encrypted || "");
      const headersEnc = body.headers !== undefined ? this.encryptRecord(body.headers) : String(row.headers_encrypted || "");
      const name = body.name !== undefined ? asString(body.name, "name", { min: 1, max: 120 }) : String(row.name);
      const description = body.description !== undefined ? String(body.description).slice(0, 1000) : String(row.description || "");
      const enabled = body.enabled === undefined ? Number(row.enabled) !== 0 : !!body.enabled;
      db.run(
        `UPDATE mcp_servers SET name = ?, description = ?, transport = ?, command = ?, args_json = ?, env_encrypted = ?, url = ?, headers_encrypted = ?, scope = ?, enabled = ?, updated_at = ? WHERE id = ?`,
        name, description, transport, command, JSON.stringify(args), envEnc, url, headersEnc, scope, enabled ? 1 : 0, nowIso(), row.id,
      );
      this.auditLog(user, "mcp.update", row.id, { scope, name, transport, enabled });
      this.notifyPeers();
      const updated = db.get<any>("SELECT * FROM mcp_servers WHERE id = ?", row.id);
      this.propagateMcp(updated, String(row.name || ""));
      rc.sendJson(200, { server: this.rowToServer(updated, user, null, this.userSetting(user.id, row.id)) });
    });

    http.delete("/api/v1/mcp/servers/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireServer(rc.params.id);
      if (!canManage(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this MCP server");
      db.run("DELETE FROM mcp_servers WHERE id = ?", row.id);
      db.run("DELETE FROM resource_grants WHERE resource_type = 'mcp' AND resource_id = ?", row.id);
      db.run("DELETE FROM mcp_user_settings WHERE server_id = ?", row.id);
      this.auditLog(user, "mcp.delete", row.id, { name: row.name, scope: row.scope });
      this.notifyPeers();
      rc.sendNoContent();
    });

    http.post("/api/v1/mcp/servers/:id/test", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireServer(rc.params.id);
      if (!canManage(user, row) || (row.transport!=='http' && user.role!=='superadmin')) throw new HttpError(403, "FORBIDDEN", "Cannot test this MCP server");
      try {
        const env = this.decryptRecord(row.env_encrypted);
        const headers = this.decryptRecord(row.headers_encrypted);
        const result = await testMcp(row, env, headers);
        const now = nowIso();
        db.run("UPDATE mcp_servers SET tools_json = ?, last_status = 'ok', last_error = '', last_checked_at = ?, updated_at = ? WHERE id = ?", JSON.stringify(result.tools), now, now, row.id);
        this.auditLog(user, "mcp.test", row.id, { tools: result.tools.length });
        this.notifyPeers();
        this.propagateMcp(db.get<any>("SELECT * FROM mcp_servers WHERE id = ?", row.id), String(row.name || ""));
        rc.sendJson(200, { ok: true, tools: result.tools, serverInfo: result.serverInfo || null });
      } catch (e) {
        const msg = String((e as Error)?.message || e);
        const now = nowIso();
        db.run("UPDATE mcp_servers SET last_status = 'error', last_error = ?, last_checked_at = ?, updated_at = ? WHERE id = ?", msg.slice(0, 1000), now, now, row.id);
        this.auditLog(user, "mcp.test", row.id, { ok: false, error: msg.slice(0, 300) });
        this.propagateMcp(db.get<any>("SELECT * FROM mcp_servers WHERE id = ?", row.id), String(row.name || ""));
        rc.sendJson(200, { ok: false, error: msg, tools: [] });
      }
    });

    http.put("/api/v1/mcp/servers/:id/use", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireServer(rc.params.id);
      const grant = this.grantFor("mcp", row.id, user.id);
      if (!canSee(user, row, grant)) throw new HttpError(404, "MCP_NOT_FOUND", "MCP server not found");
      const body = await rc.readJson();
      if (!isRecord(body) || typeof body.enabled !== "boolean") throw new HttpError(400, "VALIDATION_ERROR", "enabled must be a boolean");
      const enabled = body.enabled ? 1 : 0;
      db.run(
        "INSERT INTO mcp_user_settings (user_id, server_id, enabled, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, server_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at",
        user.id, row.id, enabled, nowIso(),
      );
      this.auditLog(user, "mcp.use", row.id, { enabled: !!enabled });
      rc.sendJson(200, { ok: true, server: this.rowToServer(row, user, grant, !!enabled) });
    });

    http.get("/api/v1/mcp/servers/:id/grants", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireServer(rc.params.id);
      if (!canManageGrants(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this MCP server");
      rc.sendJson(200, { grants: this.listGrants("mcp", row.id) });
    });

    http.put("/api/v1/mcp/servers/:id/grants", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireServer(rc.params.id);
      if (normScope(row.scope) === "user") {
        if (String(row.owner_user_id || "") !== user.id) throw new HttpError(403, "FORBIDDEN", "Cannot manage this MCP server");
        throw new HttpError(400, "VALIDATION_ERROR", "用户级 MCP 仅本人可用，不能共享");
      }
      if (!canManageGrants(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this MCP server");
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const targetUserId = asString(body.userId, "userId", { min: 1, max: 100 });
      if (!db.get<any>("SELECT id FROM users WHERE id = ?", targetUserId)) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
      const granted = body.granted === false ? 0 : 1;
      db.run(
        "INSERT INTO resource_grants (resource_type, resource_id, user_id, granted, updated_at) VALUES ('mcp', ?, ?, ?, ?) ON CONFLICT(resource_type, resource_id, user_id) DO UPDATE SET granted = excluded.granted, updated_at = excluded.updated_at",
        row.id, targetUserId, granted, nowIso(),
      );
      this.auditLog(user, "mcp.grant", row.id, { userId: targetUserId, granted: !!granted });
      rc.sendJson(200, { ok: true, grants: this.listGrants("mcp", row.id) });
    });

    http.delete("/api/v1/mcp/servers/:id/grants/:userId", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireServer(rc.params.id);
      if (!canManageGrants(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this MCP server");
      db.run("DELETE FROM resource_grants WHERE resource_type = 'mcp' AND resource_id = ? AND user_id = ?", row.id, rc.params.userId);
      rc.sendJson(200, { ok: true, grants: this.listGrants("mcp", row.id) });
    });
  }

  private get db(): SqliteDatabase { return this.ctx.db as SqliteDatabase; }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }
  private auditLog(user: UserPublic, action: string, id: string, detail: Record<string, unknown>) {
    try { this.audit?.log(user, action, "mcp_server", id, detail); } catch { /* ignore */ }
  }
  private notifyPeers() {
    try {
      const fed = (this.ctx as any).get?.("federation");
      if (fed && typeof fed.syncDevicesNow === "function") void fed.syncDevicesNow();
    } catch { /* ignore */ }
  }
  listSystemForPeer() {
    const rows = this.db.all<any>("SELECT * FROM mcp_servers WHERE scope = 'system' AND coalesce(federation_device_id, '') = '' ORDER BY name ASC");
    return rows.map((r) => ({
      id: String(r.id), name: String(r.name), description: String(r.description || ""),
      transport: String(r.transport || "stdio"), tools: parseTools(r.tools_json),
      enabled: Number(r.enabled) !== 0, lastStatus: String(r.last_status || ""),
      lastError: String(r.last_error || ""), lastCheckedAt: r.last_checked_at ?? null,
      createdAt: String(r.created_at), updatedAt: String(r.updated_at),
    }));
  }
  upsertFederatedMcp(deviceId: string, deviceName: string, p: any): void {
    if (!deviceId || !p || typeof p.id !== "string" || !p.id.trim()) return;
    const id = p.id.trim();
    const existing = this.db.get<any>("SELECT * FROM mcp_servers WHERE id = ?", id);
    if (existing && String(existing.federation_device_id || "") !== deviceId) return;
    const name = asString(p.name, "name", { min: 1, max: 120 });
    const description = typeof p.description === "string" ? p.description.slice(0, 1000) : "";
    const transport = p.transport === "http" ? "http" : "stdio";
    const tools = Array.isArray(p.tools) ? p.tools : [];
    const enabled = p.enabled === undefined ? true : !!p.enabled;
    const now = nowIso();
    const createdAt = typeof p.createdAt === "string" && p.createdAt ? p.createdAt : now;
    const updatedAt = typeof p.updatedAt === "string" && p.updatedAt ? p.updatedAt : now;
    const lastStatus = typeof p.lastStatus === "string" ? p.lastStatus.slice(0, 40) : "";
    const lastError = typeof p.lastError === "string" ? p.lastError.slice(0, 1000) : "";
    const lastCheckedAt = typeof p.lastCheckedAt === "string" && p.lastCheckedAt ? p.lastCheckedAt : null;
    const devName = String(deviceName || deviceId);
    if (existing) {
      this.db.run(
        `UPDATE mcp_servers SET name = ?, description = ?, transport = ?, command = '', args_json = '[]',
          env_encrypted = '', url = '', headers_encrypted = '', scope = 'system', owner_user_id = NULL,
          enabled = ?, tools_json = ?, last_status = ?, last_error = ?, last_checked_at = ?,
          federation_device_id = ?, federation_device_name = ?, updated_at = ? WHERE id = ?`,
        name, description, transport, enabled ? 1 : 0, JSON.stringify(tools), lastStatus, lastError,
        lastCheckedAt, deviceId, devName, updatedAt, id,
      );
    } else {
      this.db.run(
        `INSERT INTO mcp_servers (id, name, description, transport, command, args_json, env_encrypted, url, headers_encrypted,
          scope, owner_user_id, enabled, tools_json, last_status, last_error, last_checked_at,
          federation_device_id, federation_device_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, '', '[]', '', '', '', 'system', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, name, description, transport, enabled ? 1 : 0, JSON.stringify(tools), lastStatus, lastError,
        lastCheckedAt, deviceId, devName, createdAt, updatedAt,
      );
    }
    this.db.run("DELETE FROM resource_grants WHERE resource_type = 'mcp' AND resource_id = ?", id);
  }
  removeFederatedMcp(deviceId: string, keepIds?: string[]): void {
    const rows = this.db.all<any>("SELECT id FROM mcp_servers WHERE federation_device_id = ?", deviceId);
    const keep = keepIds ? new Set(keepIds) : null;
    for (const row of rows) {
      const id = String(row.id);
      if (keep && keep.has(id)) continue;
      this.db.run("DELETE FROM mcp_servers WHERE id = ? AND federation_device_id = ?", id, deviceId);
      this.db.run("DELETE FROM resource_grants WHERE resource_type = 'mcp' AND resource_id = ?", id);
      this.db.run("DELETE FROM mcp_user_settings WHERE server_id = ?", id);
    }
  }
  async callSystemForPeer(id: string, toolName: string, args: Record<string, unknown>): Promise<{ text: string }> {
    const row = this.db.get<any>("SELECT * FROM mcp_servers WHERE id = ?", id);
    if (!row || normScope(row.scope) !== "system" || isFederated(row) || Number(row.enabled) === 0) {
      throw new HttpError(404, "MCP_NOT_FOUND", "MCP server not found");
    }
    const spec = {
      principal: "peer", resource: String(row.id), revision: String(row.updated_at), name: String(row.name),
      transport: String(row.transport || "stdio"), command: String(row.command || ""), args: parseArgs(row.args_json),
      env: this.decryptRecord(row.env_encrypted), url: String(row.url || ""), headers: this.decryptRecord(row.headers_encrypted),
    };
    const text = await getMcpPool().callTool(spec, toolName, args, 120000);
    return { text };
  }
  private requireUser(rc: RouteContext): Promise<UserPublic> { return (this.ctx as any).auth.requireUser(rc); }
  /** Higher-level MCP changes become the new default for lower scopes with the same name. */
  private propagateMcp(source: any, oldName?: string): void {
    if (!source) return;
    const sourceScope = normScope(source.scope);
    const targets = sourceScope === "system" ? ["admin", "user"] : sourceScope === "admin" ? ["user"] : [];
    if (!targets.length) return;
    const matchName = String(oldName ?? source.name ?? "");
    if (!matchName) return;
    const lower = this.db.all<any>(
      `SELECT id FROM mcp_servers WHERE scope IN (${targets.map(() => "?").join(",")}) AND lower(name) = lower(?) AND id <> ? AND coalesce(federation_device_id, '') = ''`,
      ...targets, matchName, String(source.id),
    );
    if (!lower.length) return;
    const now = nowIso();
    for (const target of lower) {
      this.db.run(
        `UPDATE mcp_servers SET name = ?, description = ?, transport = ?, command = ?, args_json = ?, env_encrypted = ?, url = ?, headers_encrypted = ?, enabled = ?, tools_json = ?, last_status = ?, last_error = ?, last_checked_at = ?, updated_at = ? WHERE id = ?`,
        String(source.name), String(source.description || ""), String(source.transport || "stdio"), String(source.command || ""),
        String(source.args_json || "[]"), String(source.env_encrypted || ""), String(source.url || ""), String(source.headers_encrypted || ""),
        Number(source.enabled) ? 1 : 0, String(source.tools_json || "[]"), String(source.last_status || ""), String(source.last_error || ""),
        source.last_checked_at ?? null, now, String(target.id),
      );
    }
  }
  private requireServer(id: string): any {
    const row = this.db.get<any>("SELECT * FROM mcp_servers WHERE id = ?", id);
    if (!row) throw new HttpError(404, "MCP_NOT_FOUND", "MCP server not found");
    return row;
  }
  private encryptRecord(v: unknown): string {
    const rec = stringRecord(v);
    return Object.keys(rec).length ? encryptSecret(JSON.stringify(rec), this.masterKey) : "";
  }
  private decryptRecord(enc: string): Record<string, string> {
    if (!enc) return {};
    try { const obj = JSON.parse(decryptSecret(enc, this.masterKey)); return isRecord(obj) ? stringRecord(obj) : {}; } catch { return {}; }
  }
  private rowToServer(r: any, user: UserPublic, grant: number | null, userEnabled = true) {
    const env = this.decryptRecord(r.env_encrypted);
    const headers = this.decryptRecord(r.headers_encrypted);
    const scope = normScope(r.scope);
    const visible = canSee(user, r, grant);
    const serverEnabled = Number(r.enabled) !== 0;
    const permission = scope === "user" ? String(r.owner_user_id || "") === user.id : (isFederated(r) || grant !== 0);
    const canToggleUse = visible && serverEnabled && permission;
    return {
      id: String(r.id), name: String(r.name), description: String(r.description || ""), transport: String(r.transport || "stdio"),
      command: String(r.command || ""), args: parseArgs(r.args_json), url: String(r.url || ""),
      envKeys: Object.keys(env), envMasked: maskRecord(env), headerKeys: Object.keys(headers), headersMasked: maskRecord(headers),
      scope, ownerUserId: r.owner_user_id ?? null, enabled: serverEnabled,
      tools: parseTools(r.tools_json), lastStatus: String(r.last_status || ""), lastError: String(r.last_error || ""),
      lastCheckedAt: r.last_checked_at ?? null, createdAt: String(r.created_at), updatedAt: String(r.updated_at),
      federationDeviceId: String(r.federation_device_id || ""), federationDeviceName: String(r.federation_device_name || ""),
      remote: isFederated(r), canManage: canManage(user, r), canManageGrants: canManageGrants(user, r),
      userEnabled, canToggleUse, canUse: canToggleUse && userEnabled,
    };
  }
  private useMap(userId: string): Map<string, boolean> {
    return new Map(this.db.all<any>("SELECT server_id, enabled FROM mcp_user_settings WHERE user_id = ?", userId).map((r) => [String(r.server_id), Number(r.enabled) !== 0]));
  }
  private userSetting(userId: string, serverId: string): boolean {
    const r = this.db.get<any>("SELECT enabled FROM mcp_user_settings WHERE user_id = ? AND server_id = ?", userId, serverId);
    return r ? Number(r.enabled) !== 0 : true;
  }
  private grantMap(type: string, userId: string): Map<string, number> {
    return new Map(this.db.all<any>("SELECT resource_id, granted FROM resource_grants WHERE resource_type = ? AND user_id = ?", type, userId).map((r) => [String(r.resource_id), Number(r.granted)]));
  }
  private grantFor(type: string, id: string, userId: string): number | null {
    const r = this.db.get<any>("SELECT granted FROM resource_grants WHERE resource_type = ? AND resource_id = ? AND user_id = ?", type, id, userId);
    return r ? Number(r.granted) : null;
  }
  private listGrants(type: string, id: string) {
    return this.db.all<any>("SELECT user_id AS userId, granted, updated_at AS updatedAt FROM resource_grants WHERE resource_type = ? AND resource_id = ? ORDER BY user_id", type, id)
      .map((r) => ({ userId: String(r.userId), granted: Number(r.granted) !== 0, updatedAt: String(r.updatedAt) }));
  }
  private assertScope(user: UserPublic, scope: Scope): Scope {
    if (user.role === "superadmin") return scope;
    if (user.role === "admin") {
      if (scope === "system") throw new HttpError(403, "FORBIDDEN", "System scope requires superadmin");
      return scope;
    }
    if (scope !== "user") throw new HttpError(403, "FORBIDDEN", "Users can only create user-level MCP servers");
    return "user";
  }
}

export default McpService;
