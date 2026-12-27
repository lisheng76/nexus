import { Context, Service } from "@deepseek-ai/cordis";
import type { AuditLogEntry, UserPublic } from "@nexus/contracts";
import { nowIso } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";
import type { HttpServer, RouteContext } from "@nexus/core";

interface AuthLike {
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
  requireManager(rc: RouteContext): Promise<UserPublic>;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    audit: AuditService;
  }
}

export class AuditService extends Service {
  static inject = ["db", "http", "auth"] as string[];

  constructor(ctx: Context) {
    super(ctx, "audit");
    const http = ctx.http as HttpServer;
    http.get("/api/v1/admin/audit", async (rc: RouteContext) => {
      const actor = await (ctx.auth as AuthLike).requireManager(rc);
      const limit = Math.min(200, Math.max(1, Number(rc.query.get("limit") || 50)));
      const rows = actor.role === "superadmin" ? this.list(limit) : this.listForAdmin(limit);
      rc.sendJson(200, { logs: rows });
    });
  }

  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail: Record<string, unknown> = {}): void {
    const db = this.ctx.db as SqliteDatabase;
    db.run(
      "INSERT INTO audit_log (actor_user_id, actor_username, action, target_type, target_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      actor?.id || null,
      actor?.username || null,
      action,
      targetType,
      targetId,
      JSON.stringify(detail),
      nowIso(),
    );
  }

  listForAdmin(limit = 50): AuditLogEntry[] {
    const db = this.ctx.db as SqliteDatabase;
    const rows = db.all<any>(
      "SELECT a.* FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id WHERE COALESCE(u.role, '') != 'superadmin' ORDER BY a.id DESC LIMIT ?",
      limit,
    );
    return rows.map((r) => ({
      id: Number(r.id), actorUserId: r.actor_user_id ?? null, actorUsername: r.actor_username ?? null,
      action: String(r.action), targetType: String(r.target_type), targetId: String(r.target_id),
      detail: (() => { try { return JSON.parse(r.detail_json || "{}"); } catch { return {}; } })(),
      createdAt: String(r.created_at),
    }));
  }

  list(limit = 50): AuditLogEntry[] {
    const db = this.ctx.db as SqliteDatabase;
    const rows = db.all<any>(
      "SELECT * FROM audit_log ORDER BY id DESC LIMIT ?",
      limit,
    );
    return rows.map((r) => ({
      id: Number(r.id),
      actorUserId: r.actor_user_id ?? null,
      actorUsername: r.actor_username ?? null,
      action: String(r.action),
      targetType: String(r.target_type),
      targetId: String(r.target_id),
      detail: (() => {
        try {
          return JSON.parse(r.detail_json || "{}");
        } catch {
          return {};
        }
      })(),
      createdAt: String(r.created_at),
    }));
  }
}

export default AuditService;
