import { Context, Service } from "@deepseek-ai/cordis";
import type { UserPublic } from "@nexus/contracts";
import {
  HttpError,
  asString,
  decryptSecret,
  encryptSecret,
  isRecord,
  loadMasterKey,
  maskSecret,
  newId,
  nowIso,
  type HttpServer,
  type RouteContext,
} from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

declare module "@deepseek-ai/cordis" {
  interface Context {
    providers: ProvidersService;
  }
}

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}

function publicProvider(r: any) {
  let models: string[] = [];
  try {
    const parsed = JSON.parse(r.models_json || "[]");
    if (Array.isArray(parsed)) models = parsed.map(String);
  } catch {
    models = [];
  }
  return {
    id: String(r.id),
    name: String(r.name),
    kind: String(r.kind || "openai-compatible"),
    baseUrl: String(r.base_url || ""),
    models,
    scope: r.scope === "system" ? "system" : "user",
    ownerUserId: r.owner_user_id ?? null,
    enabled: Number(r.enabled) !== 0,
    apiKeySet: !!r.api_key_encrypted,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export class ProvidersService extends Service {
  static inject = ["db", "http", "auth", "audit"] as string[];
  private readonly masterKey: Buffer;

  constructor(ctx: Context) {
    super(ctx, "providers");
    this.masterKey = loadMasterKey((ctx.db as SqliteDatabase).dataDir);
    const http = ctx.http as HttpServer;
    http.get("/api/v1/providers", async (rc) => {
      const user = await this.requireUser(rc);
      const rows = user.role === "superadmin"
        ? this.db.all<any>("SELECT * FROM llm_providers ORDER BY scope DESC, name ASC")
        : this.db.all<any>("SELECT * FROM llm_providers WHERE scope = 'system' OR owner_user_id = ? ORDER BY scope DESC, name ASC", user.id);
      rc.sendJson(200, { providers: rows.map(publicProvider) });
    });
    http.post("/api/v1/providers", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const scope = body.scope === "system" ? "system" : "user";
      if (scope === "system" && user.role !== "superadmin") throw new HttpError(403, "FORBIDDEN", "Only superadmin can manage system providers");
      const ownerUserId = scope === "system" ? null : (typeof body.ownerUserId === "string" && body.ownerUserId && user.role === "superadmin" ? body.ownerUserId : user.id);
      const created = this.createProvider(user, { ...body, scope, ownerUserId });
      this.audit?.log(user, "provider.create", "llm_provider", created.id, { name: created.name, scope });
      rc.sendJson(201, { provider: created });
    });
    http.patch("/api/v1/providers/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const updated = this.updateProvider(user, rc.params.id, body);
      this.audit?.log(user, "provider.update", "llm_provider", updated.id, { fields: Object.keys(body) });
      rc.sendJson(200, { provider: updated });
    });
    http.delete("/api/v1/providers/:id", async (rc) => {
      const user = await this.requireUser(rc);
      this.deleteProvider(user, rc.params.id);
      this.audit?.log(user, "provider.delete", "llm_provider", rc.params.id);
      rc.sendNoContent();
    });
    http.post("/api/v1/providers/:id/test", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.db.get<any>("SELECT * FROM llm_providers WHERE id = ?", rc.params.id);
      if (!row) throw new HttpError(404, "PROVIDER_NOT_FOUND", "Provider not found");
      this.assertCanManage(user, row);
      const baseUrl = String(row.base_url || "").replace(/\/+$/, "");
      if (!baseUrl) { rc.sendJson(200, { ok: false, error: "baseUrl is empty" }); return; }
      const key = this.decryptKey(row.api_key_encrypted);
      try {
        const res = await fetch(`${baseUrl}/models`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(8000) });
        const text = await res.text();
        let modelCount = 0;
        try {
          const j = JSON.parse(text);
          if (Array.isArray(j.data)) modelCount = j.data.length;
        } catch { /* ignore */ }
        rc.sendJson(200, { ok: res.ok, status: res.status, modelCount, error: res.ok ? "" : text.slice(0, 300) });
      } catch (e) {
        rc.sendJson(200, { ok: false, error: String((e as Error)?.message || e) });
      }
    });
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }
  private requireUser(rc: RouteContext): Promise<UserPublic> {
    return (this.ctx as any).auth.requireUser(rc);
  }
  private assertCanManage(user: UserPublic, row: any): void {
    if (user.role === "superadmin") return;
    if (row.scope !== "user" || row.owner_user_id !== user.id) throw new HttpError(403, "FORBIDDEN", "You can only manage your own providers");
  }
  private decryptKey(encrypted: string): string {
    if (!encrypted) return "";
    try {
      return decryptSecret(encrypted, this.masterKey);
    } catch {
      return "";
    }
  }
  private normalizeModels(value: unknown): string[] {
    if (Array.isArray(value)) return value.map((x) => String(x).trim()).filter(Boolean);
    if (typeof value === "string") return value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    return [];
  }

  createProvider(user: UserPublic, body: Record<string, unknown>) {
    const name = asString(body.name, "name", { min: 1, max: 80 });
    const kind = body.kind === undefined ? "openai-compatible" : asString(body.kind, "kind", { min: 1, max: 40 });
    const baseUrl = asString(body.baseUrl, "baseUrl", { min: 1, max: 500 }).replace(/\/+$/, "");
    const models = this.normalizeModels(body.models);
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    const encrypted = apiKey ? encryptSecret(apiKey, this.masterKey) : "";
    const scope = body.scope === "system" ? "system" : "user";
    const ownerUserId = scope === "system" ? null : (typeof body.ownerUserId === "string" && body.ownerUserId ? body.ownerUserId : user.id);
    const enabled = body.enabled === undefined ? true : !!body.enabled;
    const id = newId("prv");
    const now = nowIso();
    this.db.run(
      "INSERT INTO llm_providers (id, name, kind, base_url, api_key_encrypted, models_json, scope, owner_user_id, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, name, kind, baseUrl, encrypted, JSON.stringify(models), scope, ownerUserId, enabled ? 1 : 0, now, now,
    );
    return publicProvider(this.db.get<any>("SELECT * FROM llm_providers WHERE id = ?", id));
  }

  updateProvider(user: UserPublic, id: string, patch: Record<string, unknown>) {
    const row = this.db.get<any>("SELECT * FROM llm_providers WHERE id = ?", id);
    if (!row) throw new HttpError(404, "PROVIDER_NOT_FOUND", "Provider not found");
    this.assertCanManage(user, row);
    const sets: string[] = [];
    const params: any[] = [];
    if (patch.name !== undefined) { sets.push("name = ?"); params.push(asString(patch.name, "name", { min: 1, max: 80 })); }
    if (patch.kind !== undefined) { sets.push("kind = ?"); params.push(asString(patch.kind, "kind", { min: 1, max: 40 })); }
    if (patch.baseUrl !== undefined) { sets.push("base_url = ?"); params.push(asString(patch.baseUrl, "baseUrl", { min: 1, max: 500 }).replace(/\/+$/, "")); }
    if (patch.models !== undefined) { sets.push("models_json = ?"); params.push(JSON.stringify(this.normalizeModels(patch.models))); }
    if (patch.enabled !== undefined) { sets.push("enabled = ?"); params.push(patch.enabled ? 1 : 0); }
    if (patch.apiKey !== undefined) {
      if (typeof patch.apiKey !== "string") throw new HttpError(400, "VALIDATION_ERROR", "apiKey must be a string");
      sets.push("api_key_encrypted = ?");
      params.push(patch.apiKey.trim() ? encryptSecret(patch.apiKey.trim(), this.masterKey) : "");
    }
    if (patch.scope !== undefined) {
      if (patch.scope !== "system" && patch.scope !== "user") throw new HttpError(400, "VALIDATION_ERROR", "scope must be system or user");
      if (user.role !== "superadmin") throw new HttpError(403, "FORBIDDEN", "Only superadmin can change scope");
      sets.push("scope = ?");
      params.push(patch.scope);
      if (patch.scope === "system") { sets.push("owner_user_id = ?"); params.push(null); }
    }
    if (sets.length) {
      sets.push("updated_at = ?");
      params.push(nowIso(), id);
      this.db.run(`UPDATE llm_providers SET ${sets.join(", ")} WHERE id = ?`, ...params);
    }
    return publicProvider(this.db.get<any>("SELECT * FROM llm_providers WHERE id = ?", id));
  }

  deleteProvider(user: UserPublic, id: string): void {
    const row = this.db.get<any>("SELECT * FROM llm_providers WHERE id = ?", id);
    if (!row) throw new HttpError(404, "PROVIDER_NOT_FOUND", "Provider not found");
    this.assertCanManage(user, row);
    this.db.run("DELETE FROM llm_providers WHERE id = ?", id);
  }
}

export default ProvidersService;
