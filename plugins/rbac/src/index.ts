import { Context, Service } from "@deepseek-ai/cordis";
import type { AgentDefinition, UserPublic } from "@nexus/contracts";
import type { HttpServer, RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

declare module "@deepseek-ai/cordis" {
  interface Context {
    rbac: RbacService;
  }
}

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
}

export function rowToAgent(r: any): AgentDefinition {
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(r.config_json || "{}");
  } catch {
    config = {};
  }
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description || ""),
    kind: r.kind === "remote" ? "remote" : "local",
    scope: r.scope === "user" ? "user" : "system",
    ownerUserId: r.owner_user_id ?? null,
    enabled: Number(r.enabled) !== 0,
    config,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export class RbacService extends Service {
  static inject = ["db", "http", "auth"] as string[];

  constructor(ctx: Context) {
    super(ctx, "rbac");
    const http = ctx.http as HttpServer;
    http.get("/api/v1/agents", async (rc) => {
      const user = await (ctx.auth as AuthLike).requireUser(rc);
      const agents = this.availableAgents(user).map((a) => {
        const row = this.db.get<any>("SELECT alias FROM user_agent_settings WHERE user_id = ? AND agent_id = ?", user.id, a.id);
        const deviceId = typeof a.config?.federationDeviceId === "string" ? a.config.federationDeviceId : "";
        const remoteAgentId = typeof a.config?.federationAgentId === "string" ? a.config.federationAgentId : "";
        let deviceName = "";
        if (deviceId) {
          const dev = this.db.get<any>("SELECT name FROM devices WHERE id = ?", deviceId);
          deviceName = String(dev?.name || deviceId);
        }
        return { ...a, alias: String(row?.alias || ""), ...(deviceId ? { deviceId, deviceName, remoteAgentId } : {}) };
      });
      rc.sendJson(200, { agents });
    });
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }

  grantedAgentIds(userId: string): string[] {
    return this.db.all<any>("SELECT agent_id FROM agent_grants WHERE user_id = ?", userId).map((r) => String(r.agent_id));
  }

  canUseAgent(user: UserPublic, agentId: string): boolean {
    if (user.role === "superadmin") return true;
    const row = this.db.get<any>("SELECT id, enabled, scope, owner_user_id, config_json FROM agents WHERE id = ?", agentId);
    if (!row || Number(row.enabled) === 0) return false;
    // li is the built-in default agent on every Nexus system: always usable.
    if (agentId === "li") return true;
    if (row.scope === "user" && row.owner_user_id === user.id) return true;
    let isFederationProxy = false;
    try {
      const cfg = JSON.parse(String(row.config_json || "{}"));
      isFederationProxy = typeof cfg?.federationDeviceId === "string" && !!cfg.federationDeviceId;
    } catch { /* ignore */ }
    if (user.role === "admin" && !isFederationProxy) return true;
    const grant = this.db.get<any>("SELECT 1 AS ok FROM agent_grants WHERE user_id = ? AND agent_id = ?", user.id, agentId);
    return !!grant;
  }

  availableAgents(user: UserPublic): AgentDefinition[] {
    const rows = this.db.all<any>("SELECT * FROM agents WHERE enabled = 1 ORDER BY created_at ASC");
    return rows
      .filter((r) => user.role === "superadmin" || this.canUseAgent(user, String(r.id)))
      .map(rowToAgent);
  }
}

export default RbacService;
