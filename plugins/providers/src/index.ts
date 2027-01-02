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

type ProviderScope = "system" | "admin" | "user";
function normScope(v: unknown): ProviderScope { return v === "system" || v === "admin" ? v : "user"; }
function scopeRank(scope: unknown): number { const s = normScope(scope); return s === "user" ? 0 : s === "admin" ? 1 : 2; }
function parseModels(modelsJson: string | null | undefined): string[] {
  let models: string[] = [];
  try {
    const parsed = JSON.parse(modelsJson || "[]");
    if (Array.isArray(parsed)) models = parsed.map(String).map((s) => s.trim()).filter(Boolean);
  } catch {
    models = [];
  }
  return models;
}

function publicProvider(r: any) {
  const models = parseModels(r.models_json);
  const defaultModel = String(r.default_model || "").trim();
  return {
    id: String(r.id),
    name: String(r.name),
    kind: String(r.kind || "openai-compatible"),
    baseUrl: String(r.base_url || ""),
    models,
    defaultModel: defaultModel || models[0] || "",
    scope: normScope(r.scope),
    ownerUserId: r.owner_user_id ?? null,
    enabled: Number(r.enabled) !== 0,
    apiKeySet: !!r.api_key_encrypted,
    federationDeviceId: String(r.federation_device_id || ""),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export interface ProviderRunConfig {
  providerId: string;
  providerName: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  models: string[];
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
      const rows = this.db.all<any>("SELECT * FROM llm_providers")
        .filter((row) => {
          if (user.role === "superadmin") return true;
          const scope = normScope(row.scope);
          return scope === "system" || scope === "admin" || row.owner_user_id === user.id;
        })
        .sort((a, b) => scopeRank(a.scope) - scopeRank(b.scope) || String(a.name || "").localeCompare(String(b.name || "")));
      rc.sendJson(200, {
        providers: rows.map((row) => {
          const p = publicProvider(row);
          if (p.federationDeviceId) {
            const dev = this.db.get<any>("SELECT name FROM devices WHERE id = ?", p.federationDeviceId);
            return { ...p, deviceName: String(dev?.name || p.federationDeviceId) };
          }
          return p;
        }),
      });
    });
    http.post("/api/v1/providers", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const requestedScope = normScope(body.scope);
      if (requestedScope === "system" && user.role !== "superadmin") throw new HttpError(403, "FORBIDDEN", "Only superadmin can manage system providers");
      if (requestedScope === "admin" && user.role === "user") throw new HttpError(403, "FORBIDDEN", "Administrator scope requires an administrator");
      const ownerUserId = requestedScope === "system"
        ? null
        : requestedScope === "admin"
          ? user.id
          : (typeof body.ownerUserId === "string" && body.ownerUserId && user.role === "superadmin" ? body.ownerUserId : user.id);
      const created = this.createProvider(user, { ...body, scope: requestedScope, ownerUserId });
      this.audit?.log(user, "provider.create", "llm_provider", created.id, { name: created.name, scope: created.scope });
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
    http.post("/api/v1/providers/models", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
      let baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim().replace(/\/+$/, "") : "";
      let apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      if (providerId) {
        const row = this.db.get<any>("SELECT * FROM llm_providers WHERE id = ?", providerId);
        if (!row) throw new HttpError(404, "PROVIDER_NOT_FOUND", "Provider not found");
        this.assertCanManage(user, row);
        if (!baseUrl) baseUrl = String(row.base_url || "").replace(/\/+$/, "");
        if (!apiKey) apiKey = this.decryptKey(row.api_key_encrypted);
      }
      if (!baseUrl) { rc.sendJson(200, { ok: false, error: "请先填写 Base URL", models: [] }); return; }
      let parsed: URL;
      try { parsed = new URL(baseUrl); } catch { rc.sendJson(200, { ok: false, error: "Base URL 格式无效", models: [] }); return; }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") { rc.sendJson(200, { ok: false, error: "仅支持 http/https Base URL", models: [] }); return; }
      try {
        const res = await fetch(`${baseUrl}/models`, {
          headers: { ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
          signal: AbortSignal.timeout(12000),
        });
        const text = await res.text();
        if (!res.ok) {
          rc.sendJson(200, { ok: false, status: res.status, error: (text || `HTTP ${res.status}`).slice(0, 300), models: [] });
          return;
        }
        let rawList: unknown[] = [];
        try {
          const j: any = JSON.parse(text);
          if (Array.isArray(j?.data)) rawList = j.data;
          else if (Array.isArray(j?.models)) rawList = j.models;
          else if (Array.isArray(j)) rawList = j;
        } catch { /* ignore parse errors, return empty list */ }
        const models = Array.from(new Set(
          rawList.map((x: any) => (typeof x === "string" ? x : (typeof x?.id === "string" ? x.id : (typeof x?.name === "string" ? x.name : ""))))
            .map((s) => String(s).trim()).filter(Boolean),
        )).sort();
        rc.sendJson(200, { ok: true, status: res.status, models, count: models.length });
      } catch (e) {
        rc.sendJson(200, { ok: false, error: String((e as Error)?.message || e), models: [] });
      }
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
        if (!res.ok) {
          rc.sendJson(200, { ok: false, status: res.status, modelCount, error: text.slice(0, 300) });
          return;
        }
        const body = await rc.readJson().catch(() => ({}));
        const requested = isRecord(body) && typeof body.model === "string" ? body.model.trim() : "";
        const models = parseModels(row.models_json);
        const testModel = requested || String(row.default_model || "").trim() || models[0] || "";
        if (!testModel) {
          rc.sendJson(200, { ok: true, status: res.status, modelCount, error: "" });
          return;
        }
        const chatRes = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify({ model: testModel, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
          signal: AbortSignal.timeout(20000),
        });
        const chatText = await chatRes.text();
        if (!chatRes.ok) {
          rc.sendJson(200, { ok: false, status: chatRes.status, modelCount, model: testModel, error: chatText.slice(0, 500) });
          return;
        }
        rc.sendJson(200, { ok: true, status: chatRes.status, modelCount, model: testModel, error: "" });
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
    const scope = normScope(row.scope);
    if (scope === "system") throw new HttpError(403, "FORBIDDEN", "You can only manage your own providers");
    if (scope === "admin") {
      if (user.role !== "admin") throw new HttpError(403, "FORBIDDEN", "You can only manage your own providers");
      return;
    }
    if (row.owner_user_id !== user.id) throw new HttpError(403, "FORBIDDEN", "You can only manage your own providers");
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
    if (Array.isArray(value)) return Array.from(new Set(value.map((x) => String(x).trim()).filter(Boolean)));
    if (typeof value === "string") return Array.from(new Set(value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean)));
    return [];
  }

  /** Global (system) providers owned by this device, including decrypted API keys, for trusted peer sync. */
  listGlobalProviderSecrets() {
    const rows = this.db.all<any>("SELECT * FROM llm_providers WHERE scope = 'system' AND federation_device_id = '' ORDER BY name ASC");
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      kind: String(r.kind || "openai-compatible"),
      baseUrl: String(r.base_url || ""),
      apiKey: this.decryptKey(r.api_key_encrypted),
      models: parseModels(r.models_json),
      defaultModel: String(r.default_model || "").trim(),
      enabled: Number(r.enabled) !== 0,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  /** Create/update a local mirror of another Nexus device's global provider. */
  upsertFederatedProvider(deviceId: string, p: any): void {
    if (!deviceId || !p || typeof p.id !== "string" || !p.id.trim()) return;
    const id = p.id.trim();
    const existing = this.db.get<any>("SELECT * FROM llm_providers WHERE id = ?", id);
    if (existing && existing.federation_device_id !== deviceId) return; // never overwrite local/another device provider
    const models = this.normalizeModels(p.models);
    let defaultModel = typeof p.defaultModel === "string" ? p.defaultModel.trim() : "";
    if (defaultModel && !models.includes(defaultModel)) models.push(defaultModel);
    if (!defaultModel && models.length) defaultModel = models[0];
    const name = asString(p.name, "name", { min: 1, max: 80 });
    const kind = typeof p.kind === "string" && p.kind.trim() ? p.kind.trim().slice(0, 40) : "openai-compatible";
    const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl.trim().replace(/\/+$/, "") : "";
    const apiKey = typeof p.apiKey === "string" ? p.apiKey : "";
    const encrypted = apiKey ? encryptSecret(apiKey, this.masterKey) : "";
    const enabled = p.enabled === undefined ? true : !!p.enabled;
    const now = nowIso();
    const createdAt = typeof p.createdAt === "string" && p.createdAt ? p.createdAt : now;
    const updatedAt = typeof p.updatedAt === "string" && p.updatedAt ? p.updatedAt : now;
    if (existing) {
      this.db.run(
        "UPDATE llm_providers SET name = ?, kind = ?, base_url = ?, api_key_encrypted = ?, models_json = ?, default_model = ?, scope = 'system', owner_user_id = NULL, enabled = ?, updated_at = ? WHERE id = ?",
        name, kind, baseUrl, encrypted, JSON.stringify(models), defaultModel, enabled ? 1 : 0, updatedAt, id,
      );
    } else {
      this.db.run(
        "INSERT INTO llm_providers (id, name, kind, base_url, api_key_encrypted, models_json, default_model, scope, owner_user_id, enabled, created_at, updated_at, federation_device_id) VALUES (?, ?, ?, ?, ?, ?, ?, 'system', NULL, ?, ?, ?, ?)",
        id, name, kind, baseUrl, encrypted, JSON.stringify(models), defaultModel, enabled ? 1 : 0, createdAt, updatedAt, deviceId,
      );
    }
  }

  removeFederatedProviders(deviceId: string, keepIds?: string[]): void {
    const rows = this.db.all<any>("SELECT id FROM llm_providers WHERE federation_device_id = ?", deviceId);
    const keep = keepIds ? new Set(keepIds) : null;
    for (const row of rows) {
      const id = String(row.id);
      if (keep && keep.has(id)) continue;
      this.db.run("DELETE FROM llm_providers WHERE id = ? AND federation_device_id = ?", id, deviceId);
    }
  }

  /** Load a provider row as public data (no API key), or null when missing. */
  getProviderById(id: string): ReturnType<typeof publicProvider> | null {
    const row = this.db.get<any>("SELECT * FROM llm_providers WHERE id = ?", id);
    return row ? publicProvider(row) : null;
  }

  /** Resolve provider connection + model for an agent run. Returns null if missing/disabled. */
  resolveRunConfig(providerId: string, modelOverride?: string): ProviderRunConfig | null {
    const row = this.db.get<any>("SELECT * FROM llm_providers WHERE id = ?", providerId);
    if (!row || Number(row.enabled) === 0) return null;
    const p = publicProvider(row);
    const model = String(modelOverride || "").trim() || p.defaultModel || p.models[0] || "";
    return {
      providerId: p.id,
      providerName: p.name,
      baseUrl: p.baseUrl,
      apiKey: this.decryptKey(row.api_key_encrypted),
      model,
      models: p.models,
    };
  }

  createProvider(user: UserPublic, body: Record<string, unknown>) {
    const name = asString(body.name, "name", { min: 1, max: 80 });
    const kind = body.kind === undefined ? "openai-compatible" : asString(body.kind, "kind", { min: 1, max: 40 });
    const baseUrl = asString(body.baseUrl, "baseUrl", { min: 1, max: 500 }).replace(/\/+$/, "");
    const models = this.normalizeModels(body.models);
    let defaultModel = typeof body.defaultModel === "string" ? body.defaultModel.trim() : "";
    if (defaultModel && !models.includes(defaultModel)) models.push(defaultModel);
    if (!defaultModel && models.length) defaultModel = models[0];
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    const encrypted = apiKey ? encryptSecret(apiKey, this.masterKey) : "";
    const scope = normScope(body.scope);
    const ownerUserId = scope === "system" ? null : (typeof body.ownerUserId === "string" && body.ownerUserId ? body.ownerUserId : user.id);
    const enabled = body.enabled === undefined ? true : !!body.enabled;
    const id = newId("prv");
    const now = nowIso();
    this.db.run(
      "INSERT INTO llm_providers (id, name, kind, base_url, api_key_encrypted, models_json, default_model, scope, owner_user_id, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, name, kind, baseUrl, encrypted, JSON.stringify(models), defaultModel, scope, ownerUserId, enabled ? 1 : 0, now, now,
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
    if (patch.models !== undefined || patch.defaultModel !== undefined) {
      const models = this.normalizeModels(patch.models !== undefined ? patch.models : parseModels(row.models_json));
      let defaultModel = patch.defaultModel !== undefined
        ? (typeof patch.defaultModel === "string" ? patch.defaultModel.trim() : "")
        : String(row.default_model || "").trim();
      if (defaultModel && !models.includes(defaultModel)) models.push(defaultModel);
      if (!defaultModel && (patch.defaultModel !== undefined) && models.length) defaultModel = models[0];
      sets.push("models_json = ?", "default_model = ?");
      params.push(JSON.stringify(models), defaultModel);
    }
    if (patch.apiKey !== undefined) {
      if (typeof patch.apiKey !== "string") throw new HttpError(400, "VALIDATION_ERROR", "apiKey must be a string");
      sets.push("api_key_encrypted = ?");
      params.push(patch.apiKey.trim() ? encryptSecret(patch.apiKey.trim(), this.masterKey) : "");
    }
    if (patch.scope !== undefined) {
      if (patch.scope !== "system" && patch.scope !== "admin" && patch.scope !== "user") throw new HttpError(400, "VALIDATION_ERROR", "scope must be system, admin or user");
      const currentScope = normScope(row.scope);
      const nextScope = normScope(patch.scope);
      if (user.role !== "superadmin") {
        if (currentScope === "system" || nextScope === "system") throw new HttpError(403, "FORBIDDEN", "Only superadmin can change system scope");
        if (user.role === "user" && nextScope !== currentScope) throw new HttpError(403, "FORBIDDEN", "Cannot change provider scope");
      }
      sets.push("scope = ?");
      params.push(nextScope);
      if (nextScope === "system") { sets.push("owner_user_id = ?"); params.push(null); }
      else if (nextScope === "admin") { sets.push("owner_user_id = ?"); params.push(user.role === "admin" ? user.id : (row.owner_user_id ?? user.id)); }
      else if (currentScope !== "user") { sets.push("owner_user_id = ?"); params.push(user.role === "admin" || user.role === "user" ? user.id : (row.owner_user_id ?? user.id)); }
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
