import { Context, Service } from "@deepseek-ai/cordis";
import type { UserPublic } from "@nexus/contracts";
import { HttpError, asString, isRecord, newId, nowIso, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

type Scope = "system" | "admin" | "user";
interface AuthLike { requireUser(rc: RouteContext): Promise<UserPublic>; }
interface AuditLike { log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void; }

function normScope(v: unknown): Scope { return v === "system" || v === "admin" ? v : "user"; }
function parseTags(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean).slice(0, 30);
  if (typeof v === "string") return v.split(/[,，\n]+/).map((x) => x.trim()).filter(Boolean).slice(0, 30);
  return [];
}
function canManage(user: UserPublic, row: any): boolean {
  if (user.role === "superadmin") return true;
  const scope = normScope(row.scope);
  if (scope === "system") return false;
  if (scope === "admin") return user.role === "admin";
  return String(row.owner_user_id || "") === user.id;
}
function canSee(user: UserPublic, row: any, grant: number | null): boolean {
  if (canManage(user, row)) return true;
  const scope = normScope(row.scope);
  if (scope === "user") return grant === 1;
  if (Number(row.enabled) === 0) return false;
  if (grant === 0) return false;
  return true;
}
function rowToMemory(r: any, user: UserPublic, grant: number | null) {
  let tags: string[] = [];
  try { tags = JSON.parse(r.tags_json || "[]"); } catch { tags = []; }
  return {
    id: String(r.id), title: String(r.title), content: String(r.content || ""),
    tags: Array.isArray(tags) ? tags : [], scope: normScope(r.scope), ownerUserId: r.owner_user_id ?? null,
    enabled: Number(r.enabled) !== 0, createdAt: String(r.created_at), updatedAt: String(r.updated_at),
    canManage: canManage(user, r), canUse: canSee(user, r, grant),
  };
}

export class MemoryService extends Service {
  static inject = ["db", "http", "auth"] as string[];
  private ctx: Context;
  constructor(ctx: Context) {
    super(ctx, "memory");
    this.ctx = ctx;
    const http = ctx.http as HttpServer;
    const db = this.db;
    db.run(`CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
      scope TEXT NOT NULL DEFAULT 'user', owner_user_id TEXT, enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS resource_grants (
      resource_type TEXT NOT NULL, resource_id TEXT NOT NULL, user_id TEXT NOT NULL,
      granted INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, PRIMARY KEY (resource_type, resource_id, user_id)
    )`);

    http.get("/api/v1/memories", async (rc) => {
      const user = await this.requireUser(rc);
      const scope = rc.query.get("scope") ? normScope(rc.query.get("scope")) : "";
      const q = String(rc.query.get("q") || "").trim().toLowerCase();
      const grants = this.grantMap("memory", user.id);
      const items = db.all<any>("SELECT * FROM memories ORDER BY CASE scope WHEN 'user' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, updated_at DESC, created_at DESC")
        .filter((r) => !scope || normScope(r.scope) === scope)
        .filter((r) => canSee(user, r, grants.get(String(r.id)) ?? null))
        .map((r) => rowToMemory(r, user, grants.get(String(r.id)) ?? null))
        .filter((r) => !q || r.title.toLowerCase().includes(q) || r.content.toLowerCase().includes(q) || r.tags.some((t) => t.toLowerCase().includes(q)));
      rc.sendJson(200, { memories: items });
    });

    http.post("/api/v1/memories", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const scope = this.assertScope(user, normScope(body.scope));
      const title = asString(body.title, "title", { min: 1, max: 160 });
      const content = typeof body.content === "string" ? body.content.slice(0, 50_000) : "";
      const tags = parseTags(body.tags);
      const enabled = body.enabled === undefined ? true : !!body.enabled;
      const id = newId("mem");
      const now = nowIso();
      db.run(
        "INSERT INTO memories (id, title, content, tags_json, scope, owner_user_id, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, title, content, JSON.stringify(tags), scope, scope === "system" ? null : user.id, enabled ? 1 : 0, now, now,
      );
      this.auditLog(user, "memory.create", id, { scope, title });
      const created = db.get<any>("SELECT * FROM memories WHERE id = ?", id);
      this.propagateMemory(created);
      rc.sendJson(201, { memory: rowToMemory(created, user, null) });
    });

    http.get("/api/v1/memories/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireMemory(rc.params.id);
      const grant = this.grantFor("memory", row.id, user.id);
      if (!canSee(user, row, grant)) throw new HttpError(404, "MEMORY_NOT_FOUND", "Memory not found");
      rc.sendJson(200, { memory: rowToMemory(row, user, grant) });
    });

    http.patch("/api/v1/memories/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireMemory(rc.params.id);
      if (!canManage(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this memory");
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const title = body.title !== undefined ? asString(body.title, "title", { min: 1, max: 160 }) : String(row.title);
      const content = body.content !== undefined ? String(body.content).slice(0, 50_000) : String(row.content || "");
      const tags = body.tags !== undefined ? parseTags(body.tags) : (() => { try { return JSON.parse(row.tags_json || "[]"); } catch { return []; } })();
      const scope = body.scope !== undefined ? this.assertScope(user, normScope(body.scope)) : normScope(row.scope);
      const enabled = body.enabled === undefined ? Number(row.enabled) !== 0 : !!body.enabled;
      db.run(
        "UPDATE memories SET title = ?, content = ?, tags_json = ?, scope = ?, enabled = ?, updated_at = ? WHERE id = ?",
        title, content, JSON.stringify(tags), scope, enabled ? 1 : 0, nowIso(), row.id,
      );
      this.auditLog(user, "memory.update", row.id, { scope, title, enabled });
      const updated = db.get<any>("SELECT * FROM memories WHERE id = ?", row.id);
      this.propagateMemory(updated, String(row.title || ""));
      rc.sendJson(200, { memory: rowToMemory(updated, user, null) });
    });

    http.delete("/api/v1/memories/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireMemory(rc.params.id);
      if (!canManage(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this memory");
      db.run("DELETE FROM memories WHERE id = ?", row.id);
      db.run("DELETE FROM resource_grants WHERE resource_type = 'memory' AND resource_id = ?", row.id);
      this.auditLog(user, "memory.delete", row.id, { title: row.title, scope: row.scope });
      rc.sendNoContent();
    });

    http.put("/api/v1/memories/:id/grants", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireMemory(rc.params.id);
      if (!canManage(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this memory");
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const targetUserId = asString(body.userId, "userId", { min: 1, max: 100 });
      if (!db.get<any>("SELECT id FROM users WHERE id = ?", targetUserId)) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
      const granted = body.granted === false ? 0 : 1;
      db.run(
        "INSERT INTO resource_grants (resource_type, resource_id, user_id, granted, updated_at) VALUES ('memory', ?, ?, ?, ?) ON CONFLICT(resource_type, resource_id, user_id) DO UPDATE SET granted = excluded.granted, updated_at = excluded.updated_at",
        row.id, targetUserId, granted, nowIso(),
      );
      this.auditLog(user, "memory.grant", row.id, { userId: targetUserId, granted: !!granted });
      rc.sendJson(200, { ok: true, grants: this.listGrants("memory", row.id) });
    });

    http.delete("/api/v1/memories/:id/grants/:userId", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireMemory(rc.params.id);
      if (!canManage(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this memory");
      db.run("DELETE FROM resource_grants WHERE resource_type = 'memory' AND resource_id = ? AND user_id = ?", row.id, rc.params.userId);
      rc.sendJson(200, { ok: true, grants: this.listGrants("memory", row.id) });
    });
  }

  private get db(): SqliteDatabase { return this.ctx.db as SqliteDatabase; }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }
  private auditLog(user: UserPublic, action: string, id: string, detail: Record<string, unknown>) {
    try { this.audit?.log(user, action, "memory", id, detail); } catch { /* ignore */ }
  }
  private requireUser(rc: RouteContext): Promise<UserPublic> { return (this.ctx as any).auth.requireUser(rc); }
  /** Higher-level memory edits become the new default for lower scopes with the same title. */
  private propagateMemory(source: any, oldTitle?: string): void {
    if (!source) return;
    const sourceScope = normScope(source.scope);
    const targets = sourceScope === "system" ? ["admin", "user"] : sourceScope === "admin" ? ["user"] : [];
    if (!targets.length) return;
    const matchTitle = String(oldTitle ?? source.title ?? "");
    if (!matchTitle) return;
    const lower = this.db.all<any>(
      `SELECT id FROM memories WHERE scope IN (${targets.map(() => "?").join(",")}) AND lower(title) = lower(?) AND id <> ?`,
      ...targets, matchTitle, String(source.id),
    );
    if (!lower.length) return;
    const now = nowIso();
    for (const target of lower) {
      this.db.run(
        "UPDATE memories SET title = ?, content = ?, tags_json = ?, enabled = ?, updated_at = ? WHERE id = ?",
        String(source.title), String(source.content || ""), String(source.tags_json || "[]"), Number(source.enabled) ? 1 : 0, now, String(target.id),
      );
    }
  }
  private requireMemory(id: string): any {
    const row = this.db.get<any>("SELECT * FROM memories WHERE id = ?", id);
    if (!row) throw new HttpError(404, "MEMORY_NOT_FOUND", "Memory not found");
    return row;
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
    if (scope !== "user") throw new HttpError(403, "FORBIDDEN", "Users can only create user-level memories");
    return "user";
  }
}

export default MemoryService;
