import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Context, Service } from "@deepseek-ai/cordis";
import type { AgentDefinition, UserPublic } from "@nexus/contracts";
import {
  HttpError,
  asBoolean,
  asString,
  isRecord,
  newId,
  nowIso,
  type HttpServer,
  type RouteContext,
} from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

import { adapterFor, runAgentAdapter, resolveBin, type AgentRunInput, type AgentRunResult } from "./adapters";

interface AuthLike {
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
  requireUser(rc: RouteContext): Promise<UserPublic>;
  getUser(id: string): UserPublic | null;
}
interface RbacLike {
  grantedAgentIds(userId: string): string[];
  canUseAgent(user: UserPublic, agentId: string): boolean;
  availableAgents(user: UserPublic): AgentDefinition[];
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}
interface ProviderInfo {
  id: string;
  name: string;
  baseUrl: string;
  models: string[];
  defaultModel: string;
  enabled: boolean;
}
interface ProvidersLike {
  getProviderById(id: string): ProviderInfo | null;
  resolveRunConfig(providerId: string, modelOverride?: string): { providerId: string; providerName: string; baseUrl: string; apiKey: string; model: string; models: string[] } | null;
}

function rowToAgent(r: any): AgentDefinition {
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

const BUILTIN_AGENTS: Array<{ id: string; name: string; description: string; kind: "local" | "remote"; config: Record<string, unknown>; command?: string }> = [
  { id: "llm", name: "通用大模型", description: "调用已添加的 LLM 供应商（OpenAI 兼容 API），请在智能体列表中为它选择默认大模型", kind: "remote", config: { adapter: "openai" } },
  { id: "echo", name: "Echo（内置测试）", description: "回显用户输入，用于测试聊天/群聊链路", kind: "local", config: { adapter: "echo" } },
  { id: "prime-agent", name: "Prime Agent", description: "Prime Agent CLI（RLM Harness，流式 JSON）", kind: "local", command: "prime-agent", config: { adapter: "prime-agent", command: "prime-agent" } },
  { id: "dsh", name: "DeepSeek Harness", description: "DeepSeek Harness CLI（dsh headless JSON）", kind: "local", command: "dsh", config: { adapter: "dsh", command: "dsh" } },
  { id: "opencode", name: "OpenCode", description: "OpenCode CLI（run --format json）", kind: "local", command: "opencode", config: { adapter: "opencode", command: "opencode" } },
  { id: "gemini", name: "Gemini CLI", description: "Gemini CLI（-p 非交互）", kind: "local", command: "gemini", config: { adapter: "gemini", command: "gemini" } },
  { id: "claude", name: "Claude Code", description: "Claude Code CLI（stream-json）", kind: "local", command: "claude", config: { adapter: "claude", command: "claude" } },
  { id: "workbuddy", name: "WorkBuddy Code", description: "腾讯 CodeBuddy CLI（stream-json）", kind: "local", command: "codebuddy", config: { adapter: "workbuddy", command: "codebuddy" } },
  { id: "codex", name: "Codex", description: "Codex CLI（exec --json）", kind: "local", command: "codex", config: { adapter: "codex", command: "codex" } },
];

export class AgentsService extends Service {
  static inject = ["db", "http", "auth", "rbac", "audit", "providers"] as string[];

  constructor(ctx: Context) {
    super(ctx, "agents");
    this.seedBuiltins();
    const http = ctx.http as HttpServer;
    http.get("/api/v1/admin/agents", async (rc) => {
      await this.requireAdmin(rc);
      rc.sendJson(200, { agents: this.listAll() });
    });
    http.post("/api/v1/admin/agents", async (rc) => {
      const actor = await this.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const agent = this.create(body, actor);
      this.audit?.log(actor, "agent.create", "agent", agent.id, { name: agent.name, kind: agent.kind, scope: agent.scope, remoteUserId: agent.config.remoteUserId, remoteAgentId: agent.config.remoteAgentId });
      rc.sendJson(201, { agent });
    });
    http.patch("/api/v1/admin/agents/:id", async (rc) => {
      const actor = await this.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const agent = this.update(rc.params.id, body, actor);
      this.audit?.log(actor, "agent.update", "agent", agent.id, { fields: Object.keys(body) });
      rc.sendJson(200, { agent });
    });
    http.delete("/api/v1/admin/agents/:id", async (rc) => {
      const actor = await this.requireAdmin(rc);
      this.delete(rc.params.id);
      this.audit?.log(actor, "agent.delete", "agent", rc.params.id);
      rc.sendNoContent();
    });

    // Agents available to a friend, used when creating a remote agent bound to a friend's agent.
    http.get("/api/v1/friends/:userId/agents", async (rc) => {
      const actor = await ((this.ctx as any).auth as AuthLike).requireUser(rc);
      const friendId = rc.params.userId;
      const isFriend = !!this.db.get<any>("SELECT 1 AS ok FROM friendships WHERE user_id = ? AND friend_user_id = ?", actor.id, friendId);
      if (!isFriend) throw new HttpError(403, "NOT_FRIENDS", "只能查看好友的智能体");
      const friend = this.auth.getUser(friendId);
      if (!friend) throw new HttpError(404, "USER_NOT_FOUND", "Friend not found");
      const agents = this.rbac.availableAgents(friend)
        .map((a) => ({
          ...a,
          owned: a.scope === "user" && a.ownerUserId === friendId,
          source: a.scope === "user" && a.ownerUserId === friendId ? "owned" : "shared",
        }));
      rc.sendJson(200, {
        friend: { id: friend.id, username: friend.username, displayName: friend.displayName },
        agents,
      });
    });
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private get auth(): AuthLike {
    return this.ctx.auth as unknown as AuthLike;
  }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }
  private get providers(): ProvidersLike {
    return (this.ctx as any).providers as ProvidersLike;
  }
  private get rbac(): RbacLike {
    return (this.ctx as any).rbac as RbacLike;
  }
  private requireAdmin(rc: RouteContext): Promise<UserPublic> {
    return this.auth.requireAdmin(rc);
  }

  listAll(): AgentDefinition[] {
    return this.db.all<any>("SELECT * FROM agents ORDER BY created_at ASC").map(rowToAgent);
  }

  getAgent(id: string): AgentDefinition | null {
    const row = this.db.get<any>("SELECT * FROM agents WHERE id = ?", id);
    return row ? rowToAgent(row) : null;
  }

  private seedBuiltins(): void {
    const now = nowIso();
    for (const b of BUILTIN_AGENTS) {
      const existing = this.db.get<any>("SELECT id FROM agents WHERE id = ?", b.id);
      if (existing) continue;
      if (b.command && !resolveBin(b.command)) continue;
      this.db.run(
        "INSERT OR IGNORE INTO agents (id, name, description, kind, scope, owner_user_id, enabled, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'system', NULL, 1, ?, ?, ?)",
        b.id, b.name, b.description, b.kind, JSON.stringify(b.config), now, now,
      );
    }
  }

  private validateLlmConfig(config: Record<string, unknown>): void {
    const pid = typeof config.llmProviderId === "string" ? config.llmProviderId.trim() : "";
    const model = typeof config.llmModel === "string" ? config.llmModel.trim() : "";
    if (!pid && !model) return;
    if (!pid) throw new HttpError(400, "LLM_PROVIDER_REQUIRED", "请选择 LLM 供应商");
    if (!model) throw new HttpError(400, "LLM_MODEL_REQUIRED", "请选择默认大模型");
    const provider = this.providers.getProviderById(pid);
    if (!provider) throw new HttpError(400, "UNKNOWN_PROVIDER", "LLM 供应商不存在");
    if (provider.models.length && !provider.models.includes(model) && provider.defaultModel !== model) {
      throw new HttpError(400, "UNKNOWN_MODEL", "所选模型不在该供应商的模型列表中");
    }
  }

  /** Materialize a Prime Agent coding-agent dir that advertises the selected Nexus LLM provider. */
  private preparePrimeAgentEnv(resolved: { providerId: string; baseUrl: string; apiKey: string; model: string; models: string[] }): string {
    const baseDir = process.env.PRIME_AGENT_BASE_DIR || join(homedir(), ".prime", "agent");
    const safeId = resolved.providerId.replace(/[^a-zA-Z0-9_.-]/g, "_");
    const target = join(this.db.dataDir, "agent-envs", "prime-agent", safeId);
    mkdirSync(target, { recursive: true });
    if (existsSync(baseDir)) {
      for (const ent of readdirSync(baseDir)) {
        if (ent === "models.json" || ent === "settings.json" || ent === "auth.json") continue;
        const src = join(baseDir, ent);
        const dst = join(target, ent);
        if (existsSync(dst)) continue;
        try {
          if (statSync(src).isDirectory()) symlinkSync(src, dst, "junction");
          else copyFileSync(src, dst);
        } catch { /* best-effort mirror of kernel/harness dirs */ }
      }
    }
    for (const d of ["sessions", "session-artifacts", "session-leases", "harness"]) {
      try { mkdirSync(join(target, d), { recursive: true }); } catch { /* ignore */ }
    }
    const modelIds = Array.from(new Set([...(resolved.models || []), resolved.model].filter(Boolean)));
    const modelsJson = {
      providers: {
        nexus: {
          name: "nexus",
          baseUrl: resolved.baseUrl,
          api: "openai-completions",
          apiKey: resolved.apiKey,
          models: modelIds.map((id) => ({ id, name: id, contextWindow: 128000, maxTokens: 32000, input: ["text"] })),
        },
      },
    };
    writeFileSync(join(target, "models.json"), JSON.stringify(modelsJson, null, 2), "utf8");
    let settings: Record<string, unknown> = {};
    const baseSettings = join(baseDir, "settings.json");
    if (existsSync(baseSettings)) {
      try { settings = JSON.parse(readFileSync(baseSettings, "utf8")); } catch { settings = {}; }
    }
    settings.defaultProvider = "nexus";
    settings.defaultModel = resolved.model;
    writeFileSync(join(target, "settings.json"), JSON.stringify(settings, null, 2), "utf8");
    const baseAuth = join(baseDir, "auth.json");
    try {
      if (existsSync(baseAuth)) copyFileSync(baseAuth, join(target, "auth.json"));
      else writeFileSync(join(target, "auth.json"), "{}", "utf8");
    } catch { /* ignore */ }
    return target;
  }

  private validateRemoteConfig(config: Record<string, unknown>, actor?: UserPublic | null): void {
    const rawAgent = typeof config.remoteAgentId === "string" ? config.remoteAgentId.trim() : "";
    const rawUser = typeof config.remoteUserId === "string" ? config.remoteUserId.trim() : "";
    if (!rawAgent && !rawUser) return;
    if (!rawAgent || !rawUser) throw new HttpError(400, "VALIDATION_ERROR", "remoteUserId and remoteAgentId must be provided together");
    if (actor) {
      const isFriend = !!this.db.get<any>("SELECT 1 AS ok FROM friendships WHERE user_id = ? AND friend_user_id = ?", actor.id, rawUser);
      if (!isFriend) throw new HttpError(400, "NOT_FRIENDS", "只能选择好友的智能体");
    }
    const friend = this.auth.getUser(rawUser);
    if (!friend) throw new HttpError(400, "UNKNOWN_USER", "好友用户不存在");
    const target = this.getAgent(rawAgent);
    if (!target) throw new HttpError(400, "REMOTE_AGENT_NOT_FOUND", "所选好友的智能体不存在");
    if (!target.enabled) throw new HttpError(400, "REMOTE_AGENT_DISABLED", "所选好友的智能体已禁用");
    if (!this.rbac.canUseAgent(friend, rawAgent)) throw new HttpError(400, "REMOTE_AGENT_FORBIDDEN", "该好友无法使用所选智能体");
  }

  async run(agent: AgentDefinition, input: AgentRunInput): Promise<AgentRunResult> {
    // Resolve remote agents: a remote agent bound to a friend's agent delegates to that
    // friend's agent configuration (the creator's optional LLM selection overrides it).
    let effective = agent;
    let depth = 0;
    const seen = new Set<string>([agent.id]);
    const fail = (error: string): AgentRunResult => ({ nativeSessionId: input.nativeSessionId || null, text: "", thinking: "", stopReason: "error", error });
    while (effective.kind === "remote" && effective.config && typeof effective.config.remoteAgentId === "string" && effective.config.remoteAgentId.trim() && depth < 4) {
      const targetId = String(effective.config.remoteAgentId).trim();
      if (seen.has(targetId)) return fail(`检测到远程智能体循环引用：${targetId}`);
      const target = this.getAgent(targetId);
      if (!target) return fail(`远程智能体不存在：${targetId}`);
      if (!target.enabled) return fail(`远程智能体已禁用：${target.name || targetId}`);
      const friendId = typeof effective.config.remoteUserId === "string" ? effective.config.remoteUserId.trim() : "";
      if (friendId) {
        const friend = this.auth.getUser(friendId);
        if (!friend) return fail(`好友用户不存在：${friendId}`);
        if (!this.rbac.canUseAgent(friend, target.id)) return fail(`好友已无法使用智能体：${target.name || target.id}`);
      }
      seen.add(targetId);
      const mergedCfg: Record<string, unknown> = { ...(target.config || {}) };
      if (typeof effective.config.llmProviderId === "string" && effective.config.llmProviderId.trim()) {
        mergedCfg.llmProviderId = effective.config.llmProviderId;
        mergedCfg.llmModel = effective.config.llmModel;
      }
      effective = { ...target, id: agent.id, name: agent.name, description: agent.description, config: mergedCfg };
      depth++;
    }
    const cfg = { ...(effective.config || {}) } as Record<string, unknown>;
    const providerId = typeof cfg.llmProviderId === "string" ? cfg.llmProviderId.trim() : "";
    if (providerId) {
      const modelOverride = typeof cfg.llmModel === "string" ? cfg.llmModel.trim() : "";
      const resolved = this.providers.resolveRunConfig(providerId, modelOverride);
      if (!resolved) {
        return fail(`LLM 供应商不存在或已禁用：${providerId}`);
      }
      if (!resolved.model) {
        return fail("该 Agent 未选择默认大模型，且 LLM 供应商未设置默认模型");
      }
      const adapter = adapterFor(effective);
      cfg.model = resolved.model;
      cfg._llm = {
        providerId: resolved.providerId,
        providerName: resolved.providerName,
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        model: resolved.model,
      };
      if (adapter === "openai") {
        cfg.baseUrl = resolved.baseUrl;
        cfg.apiKey = resolved.apiKey;
      }
      if (adapter === "prime-agent") {
        try {
          cfg.primeAgentDir = this.preparePrimeAgentEnv(resolved);
          cfg.provider = "nexus";
        } catch (e) {
          return fail(`准备 Prime Agent 模型配置失败：${String((e as Error)?.message || e)}`);
        }
      }
      return await runAgentAdapter({ ...effective, config: cfg }, input);
    }
    return await runAgentAdapter({ ...effective, config: cfg }, input);
  }

  create(body: Record<string, unknown>, actor?: UserPublic | null): AgentDefinition {
    const name = asString(body.name, "name", { min: 1, max: 80 });
    const description = body.description === undefined ? "" : asString(body.description, "description", { max: 500 });
    const kind = body.kind === "remote" ? "remote" : "local";
    if (body.kind !== undefined && body.kind !== "local" && body.kind !== "remote") {
      throw new HttpError(400, "VALIDATION_ERROR", "kind must be local or remote");
    }
    const scope = body.scope === "user" ? "user" : "system";
    if (body.scope !== undefined && body.scope !== "system" && body.scope !== "user") {
      throw new HttpError(400, "VALIDATION_ERROR", "scope must be system or user");
    }
    let ownerUserId: string | null = null;
    if (scope === "user") {
      ownerUserId = asString(body.ownerUserId, "ownerUserId", { min: 1, max: 100 });
      if (!this.auth.getUser(ownerUserId)) throw new HttpError(400, "UNKNOWN_USER", "ownerUserId does not exist");
    }
    const enabled = body.enabled === undefined ? true : asBoolean(body.enabled, "enabled");
    const config = body.config === undefined ? {} : body.config;
    if (!isRecord(config)) throw new HttpError(400, "VALIDATION_ERROR", "config must be an object");
    this.validateLlmConfig(config);
    this.validateRemoteConfig(config, actor);
    const id = typeof body.id === "string" && body.id.trim()
      ? asString(body.id, "id", { min: 2, max: 64, pattern: /^[a-zA-Z0-9_.-]+$/ })
      : newId("agt");
    if (this.db.get<any>("SELECT id FROM agents WHERE id = ?", id)) throw new HttpError(409, "AGENT_EXISTS", "Agent id already exists");
    const now = nowIso();
    this.db.run(
      "INSERT INTO agents (id, name, description, kind, scope, owner_user_id, enabled, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, name, description, kind, scope, ownerUserId, enabled ? 1 : 0, JSON.stringify(config), now, now,
    );
    return rowToAgent(this.db.get<any>("SELECT * FROM agents WHERE id = ?", id));
  }

  update(id: string, patch: Record<string, unknown>, actor?: UserPublic | null): AgentDefinition {
    const row = this.db.get<any>("SELECT * FROM agents WHERE id = ?", id);
    if (!row) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found");
    const sets: string[] = [];
    const params: any[] = [];
    if (patch.name !== undefined) {
      sets.push("name = ?");
      params.push(asString(patch.name, "name", { min: 1, max: 80 }));
    }
    if (patch.description !== undefined) {
      sets.push("description = ?");
      params.push(asString(patch.description, "description", { max: 500 }));
    }
    if (patch.kind !== undefined) {
      if (patch.kind !== "local" && patch.kind !== "remote") throw new HttpError(400, "VALIDATION_ERROR", "kind must be local or remote");
      sets.push("kind = ?");
      params.push(patch.kind);
    }
    if (patch.enabled !== undefined) {
      sets.push("enabled = ?");
      params.push(asBoolean(patch.enabled, "enabled") ? 1 : 0);
    }
    if (patch.scope !== undefined) {
      if (patch.scope !== "system" && patch.scope !== "user") throw new HttpError(400, "VALIDATION_ERROR", "scope must be system or user");
      sets.push("scope = ?");
      params.push(patch.scope);
      if (patch.scope === "system") {
        sets.push("owner_user_id = ?");
        params.push(null);
      }
    }
    if (patch.ownerUserId !== undefined) {
      const scope = patch.scope !== undefined ? patch.scope : row.scope;
      if (scope === "user") {
        const owner = asString(patch.ownerUserId, "ownerUserId", { min: 1, max: 100 });
        if (!this.auth.getUser(owner)) throw new HttpError(400, "UNKNOWN_USER", "ownerUserId does not exist");
        sets.push("owner_user_id = ?");
        params.push(owner);
      }
    }
    if (patch.config !== undefined) {
      if (!isRecord(patch.config)) throw new HttpError(400, "VALIDATION_ERROR", "config must be an object");
      this.validateLlmConfig(patch.config);
      this.validateRemoteConfig(patch.config, actor);
      sets.push("config_json = ?");
      params.push(JSON.stringify(patch.config));
    }
    if (sets.length) {
      sets.push("updated_at = ?");
      params.push(nowIso(), id);
      this.db.run(`UPDATE agents SET ${sets.join(", ")} WHERE id = ?`, ...params);
    }
    return rowToAgent(this.db.get<any>("SELECT * FROM agents WHERE id = ?", id));
  }

  delete(id: string): void {
    const result = this.db.run("DELETE FROM agents WHERE id = ?", id);
    if (result.changes === 0) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found");
  }
}

export default AgentsService;
