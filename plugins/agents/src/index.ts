import { execFile } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Context, Service } from "@deepseek-ai/cordis";
import { DEFAULT_TOOL_PRIORITY, normalizeToolPriority, type AgentDefinition, type ToolPriorityCategory, type UserPublic } from "@nexus/contracts";
import {
  HttpError,
  asBoolean,
  asString,
  decryptSecret,
  isRecord,
  loadMasterKey,
  newId,
  nowIso,
  type HttpServer,
  type RouteContext,
} from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

import { adapterFor, runAgentAdapter, resolveBin, type AgentRunInput, type AgentRunResult } from "./adapters";
import { suggestSkills } from './agentic/skill-catalog.js';
import { relatedMemories } from './agentic/context-selection.js';
import {followUp} from './agentic/follow-up.js';
import {LearningHost,type Budget} from './learning/host.js';
import {learningLibrary} from './learning/library.js';
import {maintenancePass} from './agentic/skill-maintenance.js';
import {webSearch,resolveSearchConfig,searchCount} from './agentic/web-search.js';

interface AuthLike {
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
  requireManager(rc: RouteContext): Promise<UserPublic>;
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
  scope: string;
  ownerUserId: string | null;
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

const BUILTIN_AGENTS: Array<{
  id: string;
  name: string;
  description: string;
  kind: "local" | "remote";
  config: Record<string, unknown>;
  commands?: string[];
  builtinKey?: boolean;
}> = [
  { id: "li", name: "li agent", description: "调用已添加的 LLM 供应商（OpenAI 兼容 API），请在智能体列表中为它选择默认大模型", kind: "local", config: { adapter: "openai" }, builtinKey: true },
  { id: "echo", name: "Echo（内置测试）", description: "回显用户输入，用于测试聊天/群聊链路", kind: "local", config: { adapter: "echo" }, builtinKey: true },
  { id: "prime-agent", name: "Prime Agent", description: "Prime Agent CLI（RLM Harness，流式 JSON）", kind: "local", commands: ["prime-agent"], config: { adapter: "prime-agent", command: "prime-agent" } },
  { id: "pi", name: "Pi", description: "Pi coding agent CLI（--mode json，流式 JSON）", kind: "local", commands: ["pi"], config: { adapter: "pi", command: "pi" } },
  { id: "aider", name: "Aider", description: "Aider AI pair programming CLI（单人模式 --message）", kind: "local", commands: ["aider", "aider-chat"], config: { adapter: "aider", command: "aider" } },
  { id: "dsh", name: "DeepSeek Harness", description: "DeepSeek Harness CLI（dsh headless JSON）", kind: "local", commands: ["dsh"], config: { adapter: "dsh", command: "dsh" } },
  { id: "opencode", name: "OpenCode", description: "OpenCode CLI（run --format json）", kind: "local", commands: ["opencode"], config: { adapter: "opencode", command: "opencode" } },
  { id: "gemini", name: "Gemini CLI", description: "Gemini CLI（-p 非交互）", kind: "local", commands: ["gemini"], config: { adapter: "gemini", command: "gemini" } },
  { id: "claude", name: "Claude Code", description: "Claude Code CLI（stream-json）", kind: "local", commands: ["claude", "claude-code"], config: { adapter: "claude", command: "claude" } },
  { id: "workbuddy", name: "WorkBuddy Code", description: "腾讯 CodeBuddy CLI（stream-json）", kind: "local", commands: ["codebuddy", "workbuddy"], config: { adapter: "workbuddy", command: "codebuddy" } },
  { id: "codex", name: "Codex", description: "Codex CLI（exec --json）", kind: "local", commands: ["codex"], config: { adapter: "codex", command: "codex" } },
  { id: "qwen", name: "Qwen Code", description: "Qwen Code CLI（-p 非交互）", kind: "local", commands: ["qwen"], config: { adapter: "generic", command: "qwen", args: ["-p"], promptVia: "arg", inputFormat: "text" } },
  { id: "crush", name: "Crush", description: "Charm Crush coding agent CLI", kind: "local", commands: ["crush"], config: { adapter: "generic", command: "crush", args: ["run", "-q"], promptVia: "arg", inputFormat: "text" } },
  { id: "cursor-agent", name: "Cursor Agent", description: "Cursor CLI agent（-p 非交互）", kind: "local", commands: ["cursor-agent"], config: { adapter: "generic", command: "cursor-agent", args: ["-p"], promptVia: "arg", inputFormat: "text" } },
];

export class AgentsService extends Service {
  private reviews?:LearningHost;
  static inject = ["db", "http", "auth", "rbac", "audit", "providers"] as string[];

  private dismissedBuiltins = new Set<string>();
  private claudeProxyTokens = new Map<string, { baseUrl: string; apiKey: string; model: string }>();

  constructor(ctx: Context) {
    super(ctx, "agents");
    this.seedBuiltins();
    try{this.reviews=new LearningHost(this.db,(owner,id,model)=>this.learningModel(owner,id,model),(owner,id)=>{
      const u=this.auth.getUser(owner),agent=this.getAgent(id);
      return !!u&&u.status==='active'&&!!agent?.enabled&&this.rbac.canUseAgent(u,id);
    },{
      maintain:(owner,now)=>maintenancePass(this.db,now,owner),
      search:(owner,term)=>webSearch('site:github.com agent skills '+term,searchCount({db:this.db,userId:owner}),owner,false,'',undefined,resolveSearchConfig(this.db,owner))
    });}catch{console.warn('Learning queue unavailable');}
    // Periodically rescan for newly installed local agent CLIs (pi, aider, etc.).
    const timer = setInterval(() => {
      try { this.seedBuiltins(); } catch { /* ignore discovery errors */ }
    }, 30000);
    if (timer.unref) timer.unref();
    ctx.effect(() => {
      const reviewTimer=setInterval(()=>void this.reviews?.tick().catch(()=>{}),1500);
      reviewTimer.unref();
      return () => { this.reviews?.stop(); clearInterval(reviewTimer);clearInterval(timer); };
    });
    // Clean up orphan Prime Agent workers left over from a previous gateway process.
    setTimeout(() => { void this.cleanupOrphanPrimeAgents().catch(() => {}); }, 0);
    const http = ctx.http as HttpServer;
    for(const method of ['get','put'] as const)http[method]('/api/v1/agents/learning/:id/library/:kind',async rc=>{
      const user=await ((this.ctx as any).auth as AuthLike).requireUser(rc);
      const {id,kind}=rc.params;
      const body=method==='put'?await rc.readJson():undefined;
      if(method==='put'&&!isRecord(body))throw new HttpError(400,'INVALID_CONTENT','请检查提交内容');
      if(!this.getAgent(id)?.enabled||!this.rbac.canUseAgent(user,id))throw new HttpError(403,'AGENT_FORBIDDEN','Agent unavailable');
      const result=learningLibrary(this.db,user.id,id,kind,rc.query.get('target')||'',body);
      if(method==='put')this.audit?.log(user,'agent.learning.edit','agent',id,{kind,restore:!!body.restore});
      rc.sendJson(200,result);
    });
    for(const method of ['get','put'] as const)http[method]('/api/v1/agents/learning/:id',async rc=>{
      const user=await ((this.ctx as any).auth as AuthLike).requireUser(rc);
      const id=rc.params.id,agent=this.getAgent(id);
      if(!agent||!agent.enabled||!this.rbac.canUseAgent(user,id))throw new HttpError(403,'AGENT_FORBIDDEN','Agent unavailable');
      const host=this.reviews;
      if(!host)throw new HttpError(503,'LEARNING_OFFLINE','Learning unavailable');
      await host.ready();
      let batch:{sessions:number;added:number}|undefined;
      if(method==='put'){
        const body=await rc.readJson();
        if(!isRecord(body))throw new HttpError(400,'VALIDATION_ERROR','Expected settings');
        if('recent' in body||'threshold' in body){
          try{batch=host.update(user.id,id,body.mode,body.recent,body.threshold,body.run===true);}
          catch{throw new HttpError(400,'INVALID_LEARNING','请检查学习模式、最近会话数和技能沉淀次数');}
          if(batch)void host.tick().catch(()=>{});
        }else if(Array.isArray(body.messageIds)){
          if(!await host.manualBatch(user.id,id,body.messageIds))throw new HttpError(400,'REVIEW_UNAVAILABLE','任务已变化或不可复盘，请刷新后重试');
          void host.tick().catch(()=>{});
        }else if(typeof body.messageId==='string'){
          if(!await host.manual(user.id,id,body.messageId,String(body.feedback||'inspect'),String(body.lesson||'')))throw new HttpError(400,'REVIEW_UNAVAILABLE','请检查学习开关、任务状态和经验内容，不能包含凭据');
          void host.tick().catch(()=>{});
        }
        else if(typeof body.editRule==='string'){
          if(!await host.editRule(user.id,id,body.editRule,body.version,String(body.text||'')))throw new HttpError(400,'INVALID_RULE','经验已变化、内容为空、超过 600 字或含凭据，请检查后重试');
        }
        else if(typeof body.remove==='string')host.remove(user.id,id,body.remove);
        else if(typeof body.restore==='string')host.restore(user.id,id,body.restore);
        else if(typeof body.topic==='string'&&(body.publish==='memory'||body.publish==='skill')){
          if(!await host.publish(user.id,id,body.topic as import('../../../skills/agent-self-improvement/scripts/review.mjs').Topic,body.publish))throw new HttpError(400,'NO_LESSON','该经验尚未生效');
        }
        else if(isRecord(body.budget)){
          const b=body.budget;
          if(typeof b.model!=='string'||b.model&&!this.learningModel(user.id,id,b.model))throw new HttpError(400,'MODEL_UNAVAILABLE','指定模型不可用');
          try{host.setBudget(user.id,id,b as Budget);}catch{throw new HttpError(400,'INVALID_BUDGET','请核对每日上限和单次预留费用');}
        }
        else if(body.mode==='auto'||body.mode==='manual'||body.mode==='off'){
          try{host.configure(user.id,id,body.mode,Number(body.start),Number(body.minutes));}catch{throw new HttpError(400,'INVALID_SCHEDULE','请核对首次时间和运行周期');}
        }
        else throw new HttpError(400,'VALIDATION_ERROR','Invalid review settings');
        this.audit?.log(user,'agent.learning.update','agent',id,{...host.settings(user.id,id),...host.preferences(user.id,id),batch,removed:typeof body.remove==='string'});
      }
      rc.sendJson(200,{...host.snapshot(user.id,id,method==='get'?Number(rc.query.get('recent')):undefined),batch,supported:true});
    });
    http.post("/api/v1/agent-llm/anthropic/v1/messages", async (rc) => {
      await this.handleClaudeProxyMessage(rc);
    });
    http.post("/api/v1/agent-llm/anthropic/v1/messages/count_tokens", async (rc) => {
      await rc.readJson().catch(() => ({}));
      rc.sendJson(200, { input_tokens: 1 });
    });
    http.get("/api/v1/admin/agents", async (rc) => {
      const actor = await this.requireManager(rc);
      const agents = this.listAll().map((a) => ({ ...a, alias: this.getUserAgentSettings(actor.id, a.id).alias }));
      rc.sendJson(200, { agents });
    });
    http.post("/api/v1/admin/agents", async (rc) => {
      const actor = await this.requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const agent = this.create(body, actor);
      this.audit?.log(actor, "agent.create", "agent", agent.id, { name: agent.name, kind: agent.kind, scope: agent.scope, remoteUserId: agent.config.remoteUserId, remoteAgentId: agent.config.remoteAgentId });
      rc.sendJson(201, { agent });
    });
    http.patch("/api/v1/admin/agents/:id", async (rc) => {
      const actor = await this.requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const agent = this.update(rc.params.id, body, actor);
      this.audit?.log(actor, "agent.update", "agent", agent.id, { fields: Object.keys(body) });
      rc.sendJson(200, { agent });
    });
    http.post("/api/v1/admin/agents/discover", async (rc) => {
      const actor = await this.requireManager(rc);
      const added = this.seedBuiltins();
      this.audit?.log(actor, "agent.discover", "agent", "local", { added });
      rc.sendJson(200, { discovered: added, agents: this.listAll() });
    });
    http.delete("/api/v1/admin/agents/:id", async (rc) => {
      const actor = await this.requireManager(rc);
      this.delete(rc.params.id);
      this.audit?.log(actor, "agent.delete", "agent", rc.params.id);
      rc.sendNoContent();
    });

    // Agents available to a friend, used when creating a remote agent bound to a friend's agent.
    http.get("/api/v1/friends/:userId/agents", async (rc) => {
      const actor = await ((this.ctx as any).auth as AuthLike).requireUser(rc);
      const friendId = rc.params.userId;
      if (friendId.startsWith("remote:")) {
        const fed = (this.ctx as any).get?.("federation");
        if (!fed) throw new HttpError(503, "FEDERATION_UNAVAILABLE", "Device federation unavailable");
        rc.sendJson(200, await fed.getRemoteFriendAgents(actor, friendId));
        return;
      }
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

    // Per-user settings for agents granted to the current user. These settings never change
    // the shared agent definition and only apply to this user's runs.
    http.get("/api/v1/agents/settings", async (rc) => {
      const user = await ((this.ctx as any).auth as AuthLike).requireUser(rc);
      rc.sendJson(200, { agents: this.listManagedAgents(user) });
    });

    http.put("/api/v1/agents/settings/:agentId", async (rc) => {
      const user = await ((this.ctx as any).auth as AuthLike).requireUser(rc);
      const agent = this.getAgent(rc.params.agentId);
      if (!agent || !agent.enabled) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found or disabled");
      if (!this.rbac.canUseAgent(user, agent.id)) throw new HttpError(403, "AGENT_FORBIDDEN", "You are not authorized to use this agent");
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const settings = this.saveUserAgentSettings(user, agent.id, body);
      this.audit?.log(user, "agent.user_settings.update", "agent", agent.id, {
        llmProviderId: settings.llmProviderId || null,
        llmModel: settings.llmModel || null,
        alias: settings.alias || null,
        hasCustomInstruction: !!settings.customInstruction,
      });
      rc.sendJson(200, { agent: this.publicManagedAgent(agent, user), settings });
    });

    http.delete("/api/v1/agents/settings/:agentId", async (rc) => {
      const user = await ((this.ctx as any).auth as AuthLike).requireUser(rc);
      const agent = this.getAgent(rc.params.agentId);
      if (!agent || !agent.enabled) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found or disabled");
      if (!this.rbac.canUseAgent(user, agent.id)) throw new HttpError(403, "AGENT_FORBIDDEN", "You are not authorized to use this agent");
      this.db.run("DELETE FROM user_agent_settings WHERE user_id = ? AND agent_id = ?", user.id, agent.id);
      rc.sendNoContent();
    });

    // Unified agent management used by both the administrator and regular-user UI. The same
    // handlers serve both roles; permission checks inside determine which agents/fields apply.
    http.get("/api/v1/agents/manage", async (rc) => {
      const actor = await ((this.ctx as any).auth as AuthLike).requireUser(rc);
      rc.sendJson(200, { agents: this.listManagedAgents(actor) });
    });

    http.post("/api/v1/agents/manage", async (rc) => {
      const actor = await ((this.ctx as any).auth as AuthLike).requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const agent = this.manageCreate(actor, body);
      this.audit?.log(actor, "agent.create", "agent", agent.id, { name: agent.name, kind: agent.kind, scope: agent.scope, by: actor.role });
      rc.sendJson(201, { agent: this.publicManagedAgent(agent, actor) });
    });

    http.patch("/api/v1/agents/manage/:id", async (rc) => {
      const actor = await ((this.ctx as any).auth as AuthLike).requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const agent = this.manageUpdate(actor, rc.params.id, body);
      this.audit?.log(actor, "agent.update", "agent", agent.id, { fields: Object.keys(body), by: actor.role });
      rc.sendJson(200, { agent: this.publicManagedAgent(agent, actor) });
    });

    http.delete("/api/v1/agents/manage/:id", async (rc) => {
      const actor = await ((this.ctx as any).auth as AuthLike).requireUser(rc);
      this.manageDelete(actor, rc.params.id);
      this.audit?.log(actor, "agent.delete", "agent", rc.params.id, { by: actor.role });
      rc.sendNoContent();
    });
  }

  private learningModel(owner:string,id:string,selection:string){
    const user=this.db.get<UserPublic>('SELECT id,role FROM users WHERE id=?',owner),agent=this.getAgent(id);
    if(!user||!agent?.enabled||agent.kind!=='local'||!this.rbac.canUseAgent(user,id))return null;
    if(!selection)return this.resolveAgentLlm(owner,id);
    const pos=selection.indexOf('::');if(pos<=0)return null;
    const pid=selection.slice(0,pos),model=selection.slice(pos+2),p=this.providers.getProviderById(pid);
    if(!p?.enabled||p.scope!=='system'&&p.scope!=='admin'&&p.ownerUserId!==owner||!model||![...p.models,p.defaultModel].includes(model))return null;
    const resolved=this.providers.resolveRunConfig(pid,model);
    return resolved?.model===model?resolved:null;
  }
  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private get auth(): AuthLike {
    return (this.ctx as Context & { auth: AuthLike }).auth;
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
  private requireManager(rc: RouteContext): Promise<UserPublic> {
    return this.auth.requireManager(rc);
  }

  listAll(): AgentDefinition[] {
    this.seedBuiltins();
    return this.db.all<any>("SELECT * FROM agents ORDER BY created_at ASC").map(rowToAgent);
  }

  getAgent(id: string): AgentDefinition | null {
    const row = this.db.get<any>("SELECT * FROM agents WHERE id = ?", id);
    return row ? rowToAgent(row) : null;
  }

  /** Remove locally discovered agents that are broken/unsupported (e.g. incomplete Copilot/Interpreter installs). */
  private cleanupObsoleteBuiltins(): void {
    for (const id of ["copilot", "interpreter"]) {
      const row = this.db.get<any>("SELECT * FROM agents WHERE id = ?", id);
      if (!row || row.scope !== "system") continue;
      let cfg: Record<string, unknown> = {};
      try { cfg = JSON.parse(row.config_json || "{}"); } catch { cfg = {}; }
      if (cfg.command !== id) continue;
      const refs = Number(this.db.get<any>("SELECT COUNT(*) AS c FROM chat_sessions WHERE agent_id = ?", id)?.c || 0);
      if (refs > 0) {
        this.db.run("UPDATE agents SET enabled = 0, updated_at = ? WHERE id = ?", nowIso(), id);
      } else {
        this.db.run("DELETE FROM agents WHERE id = ?", id);
      }
    }
  }

  /** Discover known local agent CLIs in PATH and common install directories; returns newly added ids. */
  private seedBuiltins(): string[] {
    this.cleanupObsoleteBuiltins();
    // One-time rename of the builtin general-purpose agent from "llm" to "li".
    // chat_sessions.agent_id REFERENCES agents(id) ON UPDATE RESTRICT, so the rename
    // must update every referencing column first, inside one transaction.
    try {
      this.db.transaction(() => {
        const now2 = nowIso();
        const hasOld = !!this.db.get<any>("SELECT id FROM agents WHERE id = 'llm'");
        const hasNew = !!this.db.get<any>("SELECT id FROM agents WHERE id = 'li'");
        if (hasOld || hasNew) {
          // Repoint every column named agent_id in any table at the new id.
          const tables = this.db.all<any>("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => String(r.name));
          for (const t of tables) {
            if (t === "agents") continue;
            try {
              const cols = this.db.all<any>(`PRAGMA table_info(${t})`).map((c) => String(c.name));
              if (!cols.includes("agent_id")) continue;
              if (hasNew) {
                this.db.run(`UPDATE OR IGNORE ${t} SET agent_id = 'li' WHERE agent_id = 'llm'`);
                this.db.run(`DELETE FROM ${t} WHERE agent_id = 'llm'`);
              } else {
                this.db.run(`UPDATE OR IGNORE ${t} SET agent_id = 'li' WHERE agent_id = 'llm'`);
              }
            } catch { /* best-effort per table */ }
          }
          if (hasOld && hasNew) {
            // Both rows exist (seed inserted "li" before an earlier failed migration):
            // drop the stale duplicate after repointing its references.
            this.db.run("DELETE FROM agents WHERE id = 'llm'");
          } else if (hasOld) {
            this.db.run("UPDATE agents SET id = 'li', name = 'li agent', updated_at = ? WHERE id = 'llm'", now2);
          }
          this.db.run("UPDATE agents SET name = 'li agent', updated_at = ? WHERE id = 'li' AND name != 'li agent'", now2);
          // li is a built-in local agent on every Nexus system; normalize kind for
          // rows created while it was still registered as remote.
          this.db.run("UPDATE agents SET kind = 'local', updated_at = ? WHERE id = 'li' AND kind != 'local'", now2);
        }
      });
    } catch { /* migration is best-effort */ }
    const now = nowIso();
    const added: string[] = [];
    for (const b of BUILTIN_AGENTS) {
      if (this.dismissedBuiltins.has(b.id)) continue;
      const existing = this.db.get<any>("SELECT id FROM agents WHERE id = ?", b.id);
      if (existing) continue;
      let matched = "";
      if (b.commands?.length) {
        matched = b.commands.find((cmd) => !!resolveBin(cmd)) || "";
        if (!matched) continue;
      }
      const config = { ...b.config, ...(matched ? { command: matched } : {}) };
      const result = this.db.run(
        "INSERT OR IGNORE INTO agents (id, name, description, kind, scope, owner_user_id, enabled, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'system', NULL, 1, ?, ?, ?)",
        b.id, b.name, b.description, b.kind, JSON.stringify(config), now, now,
      );
      if (result.changes > 0) added.push(b.id);
    }
    // li agent is the built-in default agent on every Nexus system: grant it to
    // every existing user (idempotent), so nobody starts with an empty agent list.
    try {
      const liRow = this.db.get<any>("SELECT id FROM agents WHERE id = 'li'");
      if (liRow) {
        const users = this.db.all<any>("SELECT id FROM users");
        for (const u of users) {
          this.db.run("INSERT OR IGNORE INTO agent_grants (user_id, agent_id, granted_by, created_at) VALUES (?, 'li', NULL, ?)", String(u.id), now);
        }
      }
    } catch { /* grants seeding is best-effort */ }
    return added;
  }

  private validateLlmConfig(config: Record<string, unknown>, actor?: UserPublic | null): void {
    const pid = typeof config.llmProviderId === "string" ? config.llmProviderId.trim() : "";
    const model = typeof config.llmModel === "string" ? config.llmModel.trim() : "";
    if (!pid && !model) return;
    if (!pid) throw new HttpError(400, "LLM_PROVIDER_REQUIRED", "请选择 LLM 供应商");
    if (!model) throw new HttpError(400, "LLM_MODEL_REQUIRED", "请选择默认大模型");
    const provider = this.providers.getProviderById(pid);
    if (!provider) throw new HttpError(400, "UNKNOWN_PROVIDER", "LLM 供应商不存在");
    if (actor && actor.role !== "superadmin" && !(provider.scope === "system" || provider.scope === "admin" || provider.ownerUserId === actor.id)) {
      throw new HttpError(400, "PROVIDER_FORBIDDEN", "只能选择系统、本机管理员或自己的个人供应商");
    }
    if (provider.models.length && !provider.models.includes(model) && provider.defaultModel !== model) {
      throw new HttpError(400, "UNKNOWN_MODEL", "所选模型不在该供应商的模型列表中");
    }
  }

  private emptyUserAgentSettings(): { alias: string; llmProviderId: string; llmModel: string; customInstruction: string; updatedAt: string | null } {
    return { alias: "", llmProviderId: "", llmModel: "", customInstruction: "", updatedAt: null };
  }

  getUserAgentSettings(userId: string, agentId: string): { alias: string; llmProviderId: string; llmModel: string; customInstruction: string; updatedAt: string | null } {
    const row = this.db.get<any>("SELECT * FROM user_agent_settings WHERE user_id = ? AND agent_id = ?", userId, agentId);
    if (!row) return this.emptyUserAgentSettings();
    return {
      alias: String(row.alias || ""),
      llmProviderId: String(row.llm_provider_id || ""),
      llmModel: String(row.llm_model || ""),
      customInstruction: String(row.custom_instruction || ""),
      updatedAt: row.updated_at ? String(row.updated_at) : null,
    };
  }

  private publicManagedAgent(agent: AgentDefinition, actor: UserPublic) {
    const isSuper = actor.role === "superadmin";
    const isAdminRole = actor.role === "admin";
    const settings = this.getUserAgentSettings(actor.id, agent.id);
    const own = agent.scope === "user" && agent.ownerUserId === actor.id;
    const deviceId = typeof agent.config?.federationDeviceId === "string" ? agent.config.federationDeviceId : "";
    const remoteAgentId = typeof agent.config?.federationAgentId === "string" ? agent.config.federationAgentId : "";
    const isProxy = !!deviceId;
    const dev = deviceId ? this.db.get<any>("SELECT name FROM devices WHERE id = ?", deviceId) : null;
    const canEditLocal = isSuper || (isAdminRole && !isProxy) || own;
    return {
      id: agent.id,
      name: agent.name,
      description: agent.description,
      kind: agent.kind,
      scope: agent.scope,
      ownerUserId: agent.ownerUserId,
      enabled: agent.enabled,
      updatedAt: agent.updatedAt,
      own,
      canEdit: canEditLocal,
      canDelete: canEditLocal,
      ...(canEditLocal ? { config: agent.config } : {}),
      alias: settings.alias,
      settings,
      ...(isProxy ? { deviceId, deviceName: String(dev?.name || deviceId), remoteAgentId } : {}),
      defaults: {
        llmProviderId: typeof agent.config.llmProviderId === "string" ? agent.config.llmProviderId : "",
        llmModel: typeof agent.config.llmModel === "string" ? agent.config.llmModel : "",
      },
    };
  }

  /** Agents visible in the management UI: superadmin sees all; admins see all local + granted remote; users see granted + own. */
  listManagedAgents(actor: UserPublic): any[] {
    this.seedBuiltins();
    const seen = new Map<string, AgentDefinition>();
    if (actor.role === "superadmin") {
      for (const a of this.listAll()) seen.set(a.id, a);
    } else if (actor.role === "admin") {
      for (const a of this.listAll()) {
        const isProxy = typeof a.config?.federationDeviceId === "string" && !!a.config.federationDeviceId;
        if (!isProxy) seen.set(a.id, a);
      }
      for (const a of this.rbac.availableAgents(actor)) seen.set(a.id, a);
    } else {
      for (const a of this.rbac.availableAgents(actor)) seen.set(a.id, a);
      for (const r of this.db.all<any>("SELECT * FROM agents WHERE scope = 'user' AND owner_user_id = ?", actor.id)) {
        const a = rowToAgent(r);
        if (!seen.has(a.id)) seen.set(a.id, a);
      }
    }
    return Array.from(seen.values()).map((a) => this.publicManagedAgent(a, actor));
  }

  private manageCreate(actor: UserPublic, body: Record<string, unknown>): AgentDefinition {
    if (actor.role === "superadmin") return this.create(body, actor);
    if (actor.role === "admin") {
      const scope = body.scope === "user" ? "user" : "system";
      const input = scope === "user" ? { ...body, scope, ownerUserId: actor.id } : { ...body, scope: "system", ownerUserId: undefined };
      return this.create(input, actor);
    }
    return this.create({ ...body, scope: "user", ownerUserId: actor.id }, actor);
  }

  private manageUpdate(actor: UserPublic, id: string, body: Record<string, unknown>): AgentDefinition {
    const existing = this.getAgent(id);
    if (!existing) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found");
    const isSuper = actor.role === "superadmin";
    const isProxy = typeof existing.config?.federationDeviceId === "string" && !!existing.config.federationDeviceId;
    const own = existing.scope === "user" && existing.ownerUserId === actor.id;
    if (!isSuper) {
      if (isProxy) throw new HttpError(403, "AGENT_FORBIDDEN", "只有超级管理员可以管理跨设备智能体");
      if (actor.role === "admin") return this.update(id, body, actor);
      if (!own) throw new HttpError(403, "AGENT_FORBIDDEN", "普通用户只能修改自己添加的智能体；共享智能体请在个人设置中调整");
      const patch: Record<string, unknown> = {};
      for (const key of ["name", "description", "kind", "enabled", "config"]) {
        if (body[key] !== undefined) patch[key] = body[key];
      }
      return this.update(id, patch, actor);
    }
    return this.update(id, body, actor);
  }

  private manageDelete(actor: UserPublic, id: string): void {
    const existing = this.getAgent(id);
    if (!existing) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found");
    const isSuper = actor.role === "superadmin";
    const isProxy = typeof existing.config?.federationDeviceId === "string" && !!existing.config.federationDeviceId;
    const own = existing.scope === "user" && existing.ownerUserId === actor.id;
    if (!isSuper) {
      if (isProxy) throw new HttpError(403, "AGENT_FORBIDDEN", "只有超级管理员可以管理跨设备智能体");
      if (actor.role !== "admin" && !own) throw new HttpError(403, "AGENT_FORBIDDEN", "普通用户只能删除自己添加的智能体");
    }
    this.delete(id);
  }

  private saveUserAgentSettings(user: UserPublic, agentId: string, body: Record<string, unknown>) {
    const existing = this.getUserAgentSettings(user.id, agentId);
    const alias = body.alias === undefined ? existing.alias : (typeof body.alias === "string" ? body.alias.trim() : "");
    if (alias.length > 60) throw new HttpError(400, "VALIDATION_ERROR", "别名不能超过 60 个字符");
    const providerId = body.llmProviderId === undefined ? existing.llmProviderId : (typeof body.llmProviderId === "string" ? body.llmProviderId.trim() : "");
    const model = body.llmModel === undefined ? existing.llmModel : (typeof body.llmModel === "string" ? body.llmModel.trim() : "");
    let instruction = body.customInstruction === undefined ? existing.customInstruction : (typeof body.customInstruction === "string" ? body.customInstruction.trim() : "");
    if (instruction.length > 2000) throw new HttpError(400, "VALIDATION_ERROR", "自定义指令不能超过 2000 个字符");
    if (providerId || model) {
      if (!providerId) throw new HttpError(400, "LLM_PROVIDER_REQUIRED", "请选择 LLM 供应商");
      if (!model) throw new HttpError(400, "LLM_MODEL_REQUIRED", "请选择默认大模型");
      const provider = this.providers.getProviderById(providerId);
      if (!provider) throw new HttpError(400, "UNKNOWN_PROVIDER", "LLM 供应商不存在");
      if (!provider.enabled) throw new HttpError(400, "PROVIDER_DISABLED", "LLM 供应商已禁用");
      if (!(provider.scope === "system" || provider.scope === "admin" || provider.ownerUserId === user.id)) {
        throw new HttpError(400, "PROVIDER_FORBIDDEN", "只能选择系统、本机管理员或自己的个人供应商");
      }
      if (provider.models.length && !provider.models.includes(model) && provider.defaultModel !== model) {
        throw new HttpError(400, "UNKNOWN_MODEL", "所选模型不在该供应商的模型列表中");
      }
    }
    if (!alias && !providerId && !model && !instruction) {
      this.db.run("DELETE FROM user_agent_settings WHERE user_id = ? AND agent_id = ?", user.id, agentId);
      return this.emptyUserAgentSettings();
    }
    const now = nowIso();
    this.db.run(
      "INSERT INTO user_agent_settings (user_id, agent_id, alias, llm_provider_id, llm_model, custom_instruction, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, agent_id) DO UPDATE SET alias = excluded.alias, llm_provider_id = excluded.llm_provider_id, llm_model = excluded.llm_model, custom_instruction = excluded.custom_instruction, updated_at = excluded.updated_at",
      user.id, agentId, alias, providerId, model, instruction, now,
    );
    return this.getUserAgentSettings(user.id, agentId);
  }

  private runCommand(command: string, args: string[], timeoutMs = 6000): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      try {
        execFile(command, args, { windowsHide: true, timeout: timeoutMs, encoding: "utf8" }, (err: any, stdout: string, stderr: string) => {
          resolve({
            code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
            stdout: String(stdout || ""),
            stderr: String(stderr || ""),
          });
        });
      } catch {
        resolve({ code: 1, stdout: "", stderr: "" });
      }
    });
  }

  private async listNexusPrimeAgentProcesses(): Promise<Array<{ pid: number; cmd: string }>> {
    if (process.platform !== "win32") return [];
    const ps = "Get-CimInstance Win32_Process -Filter \"Name='prime-agent.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
    const res = await this.runCommand("powershell.exe", ["-NoProfile", "-Command", ps], 6000);
    const text = res.stdout.trim();
    if (!text) return [];
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { return []; }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .map((p) => ({ pid: Number(p?.ProcessId), cmd: String(p?.CommandLine || "") }))
      .filter((p) => Number.isFinite(p.pid) && p.pid > 0 && p.cmd.includes("--provider nexus"));
  }

  private async forceKillPid(pid: number): Promise<void> {
    if (!Number.isFinite(pid) || pid <= 0 || process.platform !== "win32") return;
    await this.runCommand("taskkill", ["/PID", String(pid), "/T", "/F"], 5000);
  }

  /** Kill stale Nexus-spawned Prime Agent workers that still hold a lease for the given session. */
  private async killStalePrimeAgentForSession(sessionId?: string | null): Promise<void> {
    const sid = String(sessionId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
    if (!sid || process.platform !== "win32") return;
    try {
      const procs = await this.listNexusPrimeAgentProcesses();
      const re = new RegExp(`--resume\\s+["']?${sid}(?:["']?\\s|["']?$)`);
      for (const proc of procs) {
        if (re.test(proc.cmd)) await this.forceKillPid(proc.pid);
      }
    } catch { /* best effort */ }
  }

  private async killNexusPrimeAgentPid(pid: number): Promise<boolean> {
    if (!Number.isFinite(pid) || pid <= 0 || process.platform !== "win32") return false;
    try {
      const procs = await this.listNexusPrimeAgentProcesses();
      if (!procs.some((p) => p.pid === pid)) return false;
      await this.forceKillPid(pid);
      return true;
    } catch {
      return false;
    }
  }

  /** On gateway startup, terminate orphan Nexus Prime Agent workers whose sessions belong to this data dir. */
  private async cleanupOrphanPrimeAgents(): Promise<void> {
    if (process.platform !== "win32") return;
    const root = join(this.db.dataDir, "agent-envs", "prime-agent");
    if (!existsSync(root)) return;
    const sessionIds = new Set<string>();
    for (const providerDir of readdirSync(root, { withFileTypes: true })) {
      if (!providerDir.isDirectory()) continue;
      const sessionsDir = join(root, providerDir.name, "sessions");
      if (!existsSync(sessionsDir)) continue;
      try {
        for (const ent of readdirSync(sessionsDir, { withFileTypes: true })) {
          if (ent.isFile() && ent.name.endsWith(".jsonl")) sessionIds.add(ent.name.slice(0, -".jsonl".length));
        }
      } catch { /* ignore unreadable dirs */ }
    }
    if (!sessionIds.size) return;
    const procs = await this.listNexusPrimeAgentProcesses();
    for (const proc of procs) {
      const m = /--resume\s+["']?([a-zA-Z0-9_-]+)/.exec(proc.cmd);
      if (m && sessionIds.has(m[1])) await this.forceKillPid(proc.pid);
    }
  }

  /**
   * Ensure a directory under the isolated Prime Agent env is a real directory rather than a
   * junction to the user's global ~/.prime/agent dir. When migrating an old sessions junction,
   * copy existing session files first so resume keeps working.
   */
  private ensureIsolatedDir(targetDir: string, seedDir: string | null, copySeedFiles: boolean): void {
    const st = lstatSync(targetDir, { throwIfNoEntry: false } as any);
    if (st && st.isSymbolicLink()) {
      const tmp = `${targetDir}.isolating-${process.pid}`;
      rmSync(tmp, { recursive: true, force: true });
      if (copySeedFiles && seedDir && existsSync(seedDir)) {
        mkdirSync(tmp, { recursive: true });
        try {
          for (const ent of readdirSync(seedDir, { withFileTypes: true })) {
            if (ent.isFile()) {
              try { copyFileSync(join(seedDir, ent.name), join(tmp, ent.name)); } catch { /* best effort */ }
            }
          }
        } catch { /* best effort */ }
      }
      try { rmdirSync(targetDir); } catch { try { rmSync(targetDir, { recursive: false, force: true }); } catch { /* ignore */ } }
      if (copySeedFiles) {
        renameSync(tmp, targetDir);
      } else {
        rmSync(tmp, { recursive: true, force: true });
        mkdirSync(targetDir, { recursive: true });
      }
      return;
    }
    if (!st) mkdirSync(targetDir, { recursive: true });
  }

  /** Materialize a Prime Agent coding-agent dir that advertises the selected Nexus LLM provider. */
  private preparePrimeAgentEnv(resolved: { providerId: string; baseUrl: string; apiKey: string; model: string; models: string[] }): string {
    const baseDir = process.env.PRIME_AGENT_BASE_DIR || join(homedir(), ".prime", "agent");
    const safeId = resolved.providerId.replace(/[^a-zA-Z0-9_.-]/g, "_");
    const target = join(this.db.dataDir, "agent-envs", "prime-agent", safeId);
    mkdirSync(target, { recursive: true });
    if (existsSync(baseDir)) {
      for (const ent of readdirSync(baseDir)) {
        if (["models.json", "settings.json", "auth.json", "sessions", "session-leases"].includes(ent)) continue;
        const src = join(baseDir, ent);
        const dst = join(target, ent);
        if (existsSync(dst)) continue;
        try {
          if (statSync(src).isDirectory()) symlinkSync(src, dst, "junction");
          else copyFileSync(src, dst);
        } catch { /* best-effort mirror of kernel/harness dirs */ }
      }
    }
    // Keep Prime Agent sessions and runtime leases isolated inside this provider env dir so
    // the user's own Prime Agent windows/daemon and orphan Nexus workers never share locks.
    this.ensureIsolatedDir(join(target, "sessions"), join(baseDir, "sessions"), true);
    this.ensureIsolatedDir(join(target, "session-leases"), null, false);
    for (const d of ["session-artifacts", "harness"]) {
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

  /** Materialize an isolated Pi agent dir that advertises the selected Nexus LLM provider. */
  private preparePiAgentEnv(resolved: { providerId: string; baseUrl: string; apiKey: string; model: string; models: string[] }): string {
    const baseDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    const safeId = resolved.providerId.replace(/[^a-zA-Z0-9_.-]/g, "_");
    const target = join(this.db.dataDir, "agent-envs", "pi", safeId);
    mkdirSync(target, { recursive: true });
    if (existsSync(baseDir)) {
      for (const ent of readdirSync(baseDir)) {
        if (["models.json", "settings.json", "auth.json", "sessions", "session-leases", "models-store.json"].includes(ent)) continue;
        const src = join(baseDir, ent);
        const dst = join(target, ent);
        if (existsSync(dst)) continue;
        try {
          if (statSync(src).isDirectory()) symlinkSync(src, dst, "junction");
          else copyFileSync(src, dst);
        } catch { /* best-effort mirror of extensions/skills */ }
      }
    }
    const modelIds = Array.from(new Set([...(resolved.models || []), resolved.model].filter(Boolean)));
    const modelsJson = {
      $schema: "https://pi.dev/schemas/models.schema.json",
      providers: {
        nexus: {
          api: "openai-completions",
          apiKey: resolved.apiKey,
          baseUrl: resolved.baseUrl,
          compat: { sendSessionAffinityHeaders: true },
          models: modelIds.map((id) => ({
            id,
            name: id,
            contextWindow: 128000,
            maxTokens: 32000,
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          })),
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

  /** Materialize an isolated Codex home that points at the selected Nexus LLM provider. */
  private prepareCodexEnv(resolved: { providerId: string; baseUrl: string; apiKey: string; model: string; models: string[] }): string {
    const baseDir = process.env.CODEX_HOME || join(homedir(), ".codex");
    const safeId = resolved.providerId.replace(/[^a-zA-Z0-9_.-]/g, "_");
    const target = join(this.db.dataDir, "agent-envs", "codex", safeId);
    mkdirSync(target, { recursive: true });
    if (existsSync(baseDir)) {
      for (const ent of ["AGENTS.md", "skills"]) {
        const src = join(baseDir, ent);
        const dst = join(target, ent);
        if (!existsSync(src) || existsSync(dst)) continue;
        try {
          if (statSync(src).isDirectory()) symlinkSync(src, dst, "junction");
          else copyFileSync(src, dst);
        } catch { /* best-effort mirror */ }
      }
    }
    const q = (value: string) => JSON.stringify(String(value || ""));
    const config = [
      `model = ${q(resolved.model)}`,
      `model_provider = "nexus"`,
      `model_context_window = 131072`,
      `approval_policy = "never"`,
      `sandbox_mode = "danger-full-access"`,
      "",
      "[model_providers.nexus]",
      `name = "Nexus LLM"`,
      `base_url = ${q(resolved.baseUrl)}`,
      `env_key = "NEXUS_LLM_API_KEY"`,
      `wire_api = "responses"`,
      "",
    ].join("\n");
    writeFileSync(join(target, "config.toml"), config, "utf8");
    return target;
  }

  private validateRemoteConfig(config: Record<string, unknown>, actor?: UserPublic | null): void {
    const rawAgent = typeof config.remoteAgentId === "string" ? config.remoteAgentId.trim() : "";
    const rawUser = typeof config.remoteUserId === "string" ? config.remoteUserId.trim() : "";
    const rawDevice = typeof config.remoteDeviceId === "string" ? config.remoteDeviceId.trim() : "";
    if (rawDevice) {
      if (!rawAgent || !rawUser) throw new HttpError(400, "VALIDATION_ERROR", "remoteDeviceId, remoteUserId and remoteAgentId must be provided together");
      if (actor) {
        const isRemoteFriend = !!this.db.get<any>("SELECT 1 AS ok FROM remote_friends WHERE device_id = ? AND user_id = ?", rawDevice, rawUser);
        if (!isRemoteFriend) throw new HttpError(400, "NOT_FRIENDS", "只能选择好友的智能体");
      }
      return;
    }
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
    const shared = input.audience !== 'direct';
    const userSettings = input.audience !== 'peer' && input.userId ? this.getUserAgentSettings(input.userId, agent.id) : null;
    const baseCfg: Record<string, unknown> = { ...(agent.config || {}) };
    if (userSettings?.llmProviderId && userSettings.llmModel) {
      baseCfg.llmProviderId = userSettings.llmProviderId;
      baseCfg.llmModel = userSettings.llmModel;
    }
    const customInstruction = shared ? "" : userSettings?.customInstruction?.trim() || "";
    const fed = (this.ctx as any).get?.("federation") as { runRemoteAgentById?: (deviceId: string, agentId: string, input: AgentRunInput, customInstruction?: string) => Promise<AgentRunResult> } | undefined;
    if (baseCfg.federationDeviceId && baseCfg.federationAgentId) {
      if (!fed?.runRemoteAgentById) return { nativeSessionId: input.nativeSessionId || null, text: "", thinking: "", stopReason: "error", error: "设备互联服务不可用" };
      return await fed.runRemoteAgentById(String(baseCfg.federationDeviceId), String(baseCfg.federationAgentId), input, "");
    }
    if (baseCfg.remoteDeviceId && baseCfg.remoteAgentId) {
      if (!fed?.runRemoteAgentById) return { nativeSessionId: input.nativeSessionId || null, text: "", thinking: "", stopReason: "error", error: "设备互联服务不可用" };
      return await fed.runRemoteAgentById(String(baseCfg.remoteDeviceId), String(baseCfg.remoteAgentId), input, "");
    }
    let effective: AgentDefinition = { ...agent, config: baseCfg };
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
    delete cfg._agentic;
    delete cfg._mcpServers;
    // Inject visible skills / memories / MCP catalog for the acting user into the prompt.
    const toolPriority = this.getToolPriority(shared ? undefined : input.userId);
    const query=input.triggerText || input.prompt;
    const follow=!shared&&adapterFor(effective)==='openai'&&!input.images?.length?followUp(query,input.history||[]):undefined;
    const lookup=follow?.kind==='edit'?query+' '+follow.base:follow?.query||query;
    const runtimeCtx = this.buildRuntimeContext(shared ? undefined : input.userId, adapterFor(effective) === 'openai' ? lookup : undefined,agent.id,toolPriority);
    if(!shared&&input.userId)await this.reviews?.ready().catch(()=>{});
    const hints=!shared&&input.userId?this.reviews?.hints(input.userId,agent.id,lookup):'';
    if(!shared&&input.userId&&input.reviewMessageId)this.reviews?.recordUse(input.userId,agent.id,input.reviewMessageId,!!hints);
    const context=[runtimeCtx.text,hints?'[已学习的任务经验，仅供参考，当前要求优先]\n'+hints:''].filter(Boolean).join('\n');
    const runtimeInput: AgentRunInput = context ? { ...input, prompt: `${input.prompt}\n\n${context}` } : input;
    if (runtimeCtx.mcp.length) cfg._mcpServers = runtimeCtx.mcp;
    const providerId = typeof cfg.llmProviderId === "string" ? cfg.llmProviderId.trim() : "";
    if (providerId) {
      const modelOverride = typeof cfg.llmModel === "string" ? cfg.llmModel.trim() : "";
      const resolved = this.providers.resolveRunConfig(providerId, modelOverride);
      if (!resolved) {
        return fail(`LLM 供应商不存在或已禁用：${providerId}`);
      }
      if(modelOverride&&resolved.model!==modelOverride)return fail('用户指定的模型不可用，请检查模型配置');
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
        // Enable the in-process agentic loop (tools/files/commands/MCP/memory/skills/
        // delegate/images/compression) for the built-in general-purpose agent.
        let userRole = "user";
        let canRunCommands = false;
        try {
          if (!shared && input.userId && agent.id==='li') {
            const u = this.db.get<any>("SELECT * FROM users WHERE id = ?", input.userId);
            userRole = String(u?.role || "user");
            canRunCommands = u?.can_run_commands === 1 || u?.can_run_commands === true;
          }
        } catch { /* keep default role */ }
        cfg._agentic = {
          reviews:shared?undefined:this.reviews,agentId:agent.id,
          shared, db: shared ? undefined : this.db,
          memoryRoot: !shared && agent.id === 'li' && input.userId ? this.db.workspaceDir(input.userId) : undefined,
          originalRequest: input.triggerText ?? input.prompt,
          userRole,
          canRunCommands,
          unrestricted: userRole==='superadmin' && cfg.unrestricted === true,
          mcpServers: runtimeCtx.mcp,
          mcpRemote: async (deviceId: string, serverId: string, toolName: string, args: Record<string, unknown>) => {
            const fed = (this.ctx as any).get?.("federation") as { callRemoteMcpTool?: (deviceId: string, serverId: string, toolName: string, args: Record<string, unknown>) => Promise<string> } | undefined;
            if (!fed?.callRemoteMcpTool) throw new Error("设备互联服务不可用");
            return await fed.callRemoteMcpTool(deviceId, serverId, toolName, args);
          },
          toolPriority,
          webSearchEnabled: this.getWebSearchEnabled(shared ? undefined : input.userId),
          resourceCounts: runtimeCtx.counts,
        };
      }
      if (adapter === "prime-agent") {
        await this.killStalePrimeAgentForSession(input.nativeSessionId);
        try {
          cfg.primeAgentDir = this.preparePrimeAgentEnv(resolved);
          cfg.provider = "nexus";
        } catch (e) {
          return fail(`准备 Prime Agent 模型配置失败：${String((e as Error)?.message || e)}`);
        }
      }
      if (adapter === "pi") {
        try {
          cfg.piAgentDir = this.preparePiAgentEnv(resolved);
          cfg.provider = "nexus";
        } catch (e) {
          return fail(`准备 Pi 模型配置失败：${String((e as Error)?.message || e)}`);
        }
      }
      if (adapter === "codex") {
        try {
          cfg.codexHome = this.prepareCodexEnv(resolved);
        } catch (e) {
          return fail(`准备 Codex 模型配置失败：${String((e as Error)?.message || e)}`);
        }
      }
      const runInput = this.withUserInstruction(runtimeInput, cfg, adapter, customInstruction);
      return await this.runAdapterWithLlmProxy(effective, cfg, runInput, adapter);
    }
    const adapter = adapterFor(effective);
    const runInput = this.withUserInstruction(runtimeInput, cfg, adapter, customInstruction);
    return await this.runAdapterWithLlmProxy(effective, cfg, runInput, adapter);
  }

  private getWebSearchEnabled(userId?: string): boolean {
    if (!userId) return true;
    try {
      const role = String(this.db.get<any>("SELECT role FROM users WHERE id = ?", userId)?.role || "");
      const setting = (key: string): boolean | undefined => {
        const row = this.db.get<any>("SELECT value FROM settings WHERE key = ?", key);
        if (!row) return undefined;
        const value = JSON.parse(row.value);
        return typeof value === "boolean" ? value : undefined;
      };
      const personal = (): boolean | undefined => {
        const row = this.db.get<any>("SELECT value FROM user_preferences WHERE user_id = ? AND key = 'webSearchEnabled'", userId);
        if (!row) return undefined;
        const value = JSON.parse(row.value);
        return typeof value === "boolean" ? value : undefined;
      };
      const global = setting("webSearchEnabled");
      const device = setting("deviceWebSearchEnabled");
      if (role === "superadmin") return global ?? true;
      if (role === "admin") return device ?? global ?? true;
      return personal() ?? device ?? global ?? true;
    } catch { /* use default */ }
    return true;
  }

  private getToolPriority(userId?: string): ToolPriorityCategory[] {
    if (!userId) return [...DEFAULT_TOOL_PRIORITY];
    try {
      const row = this.db.get<any>("SELECT value FROM user_preferences WHERE user_id = ? AND key = 'toolPriority'", userId);
      if (row) {
        const parsed = normalizeToolPriority(JSON.parse(row.value));
        if (parsed) return parsed;
      }
    } catch { /* use default */ }
    return [...DEFAULT_TOOL_PRIORITY];
  }

  private buildRuntimeContext(userId?: string, query?: string, agentId='', toolPriority?: ToolPriorityCategory[]): { text: string; mcp: any[];counts?:{memories:number;skills:number} } {
    if (!userId) return { text: "", mcp: [] };
    const db = this.db;
    let user: any = null;
    try { user = db.get<any>("SELECT id, role FROM users WHERE id = ?", userId); } catch { return { text: "", mcp: [] }; }
    if (!user) return { text: "", mcp: [] };
    const grants = new Map<string, Map<string, number>>();
    try {
      for (const r of db.all<any>("SELECT resource_type, resource_id, granted FROM resource_grants WHERE user_id = ?", userId)) {
        if (!grants.has(String(r.resource_type))) grants.set(String(r.resource_type), new Map());
        grants.get(String(r.resource_type))!.set(String(r.resource_id), Number(r.granted));
      }
    } catch { return {text:'',mcp:[]}; }
    const visible = (type: string, row: any) => {
      const scope = row.scope === "system" || row.scope === "admin" ? row.scope : "user";
      if (scope === "user") return String(row.owner_user_id || "") === userId || grants.get(type)?.get(String(row.id)) === 1;
      if (Number(row.enabled) === 0) return false;
      return grants.get(type)?.get(String(row.id)) !== 0;
    };
    const parts: string[] = [];
    const personalSkills:{name:string;tags_json?:string}[]=[];
    const counts={memories:0,skills:0};
    try {
      const rawSkills = query === undefined
        ? db.all<any>(`SELECT s.id,s.name,s.description,s.scope FROM skills s LEFT JOIN resource_grants g
          ON g.resource_type='skill' AND g.resource_id=s.id AND g.user_id=? WHERE s.enabled=1 AND
          ((s.scope='user' AND (s.owner_user_id=? OR g.granted=1)) OR (s.scope IN ('admin','system') AND coalesce(g.granted,1)=1))
          ORDER BY CASE s.scope WHEN 'user' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, s.updated_at DESC LIMIT 60`,userId,userId)
        : suggestSkills(db, query, r => visible('skill', r));
      const seenSkillNames = new Set<string>();
      const skills = rawSkills.filter((s:any) => {
        const key = String(s.name || "").trim().toLowerCase();
        if (seenSkillNames.has(key)) return false;
        seenSkillNames.add(key);
        return true;
      }).slice(0, 30);
      if (skills.length) {
        if(query!==undefined)personalSkills.push(...skills.filter(s=>s.scope==='user'&&s.owner_user_id===userId));
        const lines = skills.map((r) => `- ${r.name}${r.description ? `: ${String(r.description).slice(0, 160)}` : ""} (${r.scope}, ${query !== undefined ? r.id : join(db.dataDir, "skills", String(r.scope), String(r.id), "SKILL.md")})`);
        counts.skills=lines.length;
        parts.push(`[可用技能]\n${lines.join("\n")}`);
      }
    } catch { /* ignore */ }
    try {
      const grouped = query!==undefined && db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='li_memory_groups'");
      const mems = db.all<any>(`SELECT m.id,m.title,m.scope,m.owner_user_id,m.tags_json,substr(m.content,1,2000) AS content
        FROM memories m LEFT JOIN resource_grants a ON a.resource_type='memory' AND a.resource_id=m.id AND a.user_id=?
        WHERE m.enabled=1 AND ((m.scope='user' AND (m.owner_user_id=? OR a.granted=1)) OR
        (m.scope IN ('admin','system') AND coalesce(a.granted,1)=1)) ${grouped ? `AND NOT EXISTS (
        SELECT 1 FROM li_memory_groups g JOIN li_memory_groups other ON other.owner=g.owner AND other.digest=g.digest
        JOIN memories newer ON newer.id=other.memory WHERE g.memory=m.id AND g.owner=? AND newer.enabled=1 AND
        (newer.updated_at>m.updated_at OR (newer.updated_at=m.updated_at AND newer.id>m.id)))
        `:''} ORDER BY CASE m.scope WHEN 'user' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,m.updated_at DESC LIMIT 80`,userId,userId,...(grouped?[userId]:[]));
      const seenMemoryTitles = new Set<string>();
      const effectiveMems = mems.filter((m:any) => {
        const key = String(m.title || "").trim().toLowerCase();
        if (seenMemoryTitles.has(key)) return false;
        seenMemoryTitles.add(key);
        return true;
      });
      if (effectiveMems.length) {
        const lines: string[] = [];
        let budget = query === undefined ? 8000 : 4000;
        const selected=query===undefined?effectiveMems:relatedMemories(query,effectiveMems,personalSkills,userId);
        for (const m of selected) {
          if (budget < 100) break;
          const prefix = query === undefined ? '' : `[${m.id}] `;
          const text = `${prefix}${m.title}: ${String(m.content || "").trim()}`;
          const limit = Math.min(budget, query === undefined ? 2000 : 1000);
          const line = text.length > limit ? text.slice(0, limit - 1) + '…' : text;
          if (query !== undefined && lines.some(l => l.slice(l.indexOf('] ') + 2) === line.slice(prefix.length))) continue;
          lines.push(line);
          budget -= line.length;
        }
        counts.memories=lines.length;
        if (lines.length) parts.push(`[记忆]\n${lines.join("\n")}`);
      }
    } catch { /* ignore */ }
    const mcp: any[] = [];
    try {
      const rawServers = db.all<any>(`SELECT m.* FROM mcp_servers m LEFT JOIN resource_grants a ON a.resource_type='mcp'
        AND a.resource_id=m.id AND a.user_id=? LEFT JOIN mcp_user_settings u ON u.user_id=? AND u.server_id=m.id
        WHERE m.enabled=1 AND coalesce(u.enabled,1)=1 AND (
          (m.scope='user' AND m.owner_user_id=?)
          OR (m.scope IN ('admin','system') AND (coalesce(m.federation_device_id,'') != '' OR coalesce(a.granted,1)=1))
        ) ORDER BY CASE m.scope WHEN 'user' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, CASE WHEN coalesce(m.federation_device_id,'') = '' THEN 0 ELSE 1 END, m.updated_at DESC LIMIT 40`,userId,userId,userId);
      const seenMcpNames = new Set<string>();
      const servers = rawServers.filter((s:any) => {
        const key = String(s.name || "").trim().toLowerCase();
        if (seenMcpNames.has(key)) return false;
        seenMcpNames.add(key);
        return true;
      }).slice(0, 10);
      if (servers.length) {
        const lines = servers.map((r) => {
          let tools: any[] = [];
          try { tools = JSON.parse(r.tools_json || "[]"); } catch { tools = []; }
          const names = (Array.isArray(tools) ? tools : []).map((t) => t?.name).filter(Boolean).slice(0, 20).join(", ");
          const note=r.scope==='user'&&r.owner_user_id===userId?this.reviews?.mcpNote(userId,agentId,r.id,r.updated_at):'';
          const source=String(r.federation_device_id||'')?` · 来自 ${r.federation_device_name || r.federation_device_id}`:'';
          return `- ${r.name} (${r.transport}${names ? `: ${names}` : ""})${source}${note?' '+note:''}`;
        });
        parts.push(`[可用 MCP 服务]\n${lines.join("\n")}`);
        let masterKey: Buffer | null = null;
        for (const r of servers.slice(0, 10)) {
          let tools: any[] = [];
          try { tools = JSON.parse(r.tools_json || "[]"); } catch { tools = []; }
          const item: any = { principal:userId, resource:r.id, revision:r.updated_at, name: r.name, transport: r.transport, command: r.command, url: r.url };
          if (String(r.federation_device_id || "")) {
            item.remote = true;
            item.federationDeviceId = String(r.federation_device_id);
            item.federationDeviceName = String(r.federation_device_name || "");
            item.tools = Array.isArray(tools) ? tools : [];
            mcp.push(item);
            continue;
          }
          try { item.args = JSON.parse(r.args_json || "[]"); } catch { item.args = []; }
          try {
            if (r.env_encrypted) { masterKey = masterKey || loadMasterKey(db.dataDir); item.env = JSON.parse(decryptSecret(r.env_encrypted, masterKey)); }
            if (r.headers_encrypted) { masterKey = masterKey || loadMasterKey(db.dataDir); item.headers = JSON.parse(decryptSecret(r.headers_encrypted, masterKey)); }
          } catch { continue; }
          mcp.push(item);
        }
      }
    } catch { /* ignore */ }
    const orderedParts = [...parts];
    if (toolPriority && toolPriority.indexOf("mcp") < toolPriority.indexOf("skill")) {
      const mcpIndex = orderedParts.findIndex((p) => p.startsWith("[可用 MCP 服务]"));
      const skillIndex = orderedParts.findIndex((p) => p.startsWith("[可用技能]"));
      if (mcpIndex >= 0 && skillIndex >= 0 && mcpIndex > skillIndex) {
        const [mcpPart] = orderedParts.splice(mcpIndex, 1);
        orderedParts.splice(skillIndex, 0, mcpPart);
      }
    }
    return { text: orderedParts.join("\n\n"), mcp,counts };
  }

  /** Resolve the effective Nexus LLM provider/model currently configured for an agent (respecting user overrides and remote proxy targets). */
  resolveAgentLlm(userId: string | undefined, agentId: string, customInstruction = ""): { providerId: string; providerName: string; baseUrl: string; apiKey: string; model: string; instruction?: string } | null {
    const agent = this.getAgent(agentId);
    if (!agent || !agent.enabled) return null;
    const userSettings = userId ? this.getUserAgentSettings(userId, agent.id) : null;
    const baseCfg: Record<string, unknown> = { ...(agent.config || {}) };
    if (userSettings?.llmProviderId && userSettings.llmModel) {
      baseCfg.llmProviderId = userSettings.llmProviderId;
      baseCfg.llmModel = userSettings.llmModel;
    }
    const instruction = customInstruction || userSettings?.customInstruction?.trim() || "";
    if (baseCfg.federationDeviceId && baseCfg.federationAgentId) return null;
    if (baseCfg.remoteDeviceId && baseCfg.remoteAgentId) return null;
    let effective: AgentDefinition = { ...agent, config: baseCfg };
    let depth = 0;
    const seen = new Set<string>([agent.id]);
    while (effective.kind === "remote" && effective.config && typeof effective.config.remoteAgentId === "string" && effective.config.remoteAgentId.trim() && depth < 4) {
      const targetId = String(effective.config.remoteAgentId).trim();
      if (seen.has(targetId)) return null;
      const target = this.getAgent(targetId);
      if (!target || !target.enabled) return null;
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
    if (!providerId) return null;
    const modelOverride = typeof cfg.llmModel === "string" ? cfg.llmModel.trim() : "";
    const resolved = this.providers.resolveRunConfig(providerId, modelOverride);
    if (!resolved || !resolved.model || modelOverride&&resolved.model!==modelOverride) return null;
    return { ...resolved, instruction };
  }

  /** Run adapter, wiring Claude Code CLI to an OpenAI-compatible Nexus provider through a local Anthropic-compatible bridge. */
  private async runAdapterWithLlmProxy(effective: AgentDefinition, cfg: Record<string, unknown>, input: AgentRunInput, adapter: string): Promise<AgentRunResult> {
    let token = "";
    const llm = cfg._llm && typeof cfg._llm === "object" ? cfg._llm as Record<string, unknown> : null;
    if (adapter === "claude" && llm && typeof llm.baseUrl === "string" && llm.baseUrl && typeof llm.model === "string" && llm.model) {
      token = newId("nxp");
      this.claudeProxyTokens.set(token, { baseUrl: llm.baseUrl, apiKey: typeof llm.apiKey === "string" ? llm.apiKey : "", model: llm.model });
      cfg._claudeProxy = { token, url: `http://127.0.0.1:${Number(process.env.NEXUS_PORT || 8091)}/api/v1/agent-llm/anthropic` };
    }
    try {
      return await this.runAdapterWithPrimeRecovery(effective, cfg, input, adapter);
    } finally {
      if (token) this.claudeProxyTokens.delete(token);
    }
  }

  private async handleClaudeProxyMessage(rc: RouteContext): Promise<void> {
    const rawAuth = String(rc.req.headers["x-api-key"] || rc.req.headers["authorization"] || "").replace(/^Bearer\s+/i, "").trim();
    const prov = this.claudeProxyTokens.get(rawAuth);
    if (!prov) throw new HttpError(401, "UNAUTHORIZED", "Unknown agent LLM proxy token");
    const body = await rc.readJson();
    if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");

    const extractText = (content: unknown): string => {
      if (typeof content === "string") return content;
      if (!Array.isArray(content)) return "";
      const parts: string[] = [];
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
        else if (block.type === "tool_result" && block.content !== undefined) parts.push(extractText(block.content));
      }
      return parts.join("\n").trim();
    };

    // Anthropic Messages -> OpenAI chat/completions, preserving tool definitions and tool call/result turns.
    const messages: Array<Record<string, unknown>> = [];
    if (body.system !== undefined) {
      const sys = extractText(body.system);
      if (sys) messages.push({ role: "system", content: sys });
    }
    for (const m of Array.isArray(body.messages) ? body.messages : []) {
      if (!isRecord(m)) continue;
      const role = m.role === "assistant" ? "assistant" : "user";
      if (typeof m.content === "string") {
        messages.push({ role, content: m.content });
        continue;
      }
      if (!Array.isArray(m.content)) continue;
      if (role === "assistant") {
        const textParts: string[] = [];
        const toolCalls: Array<Record<string, unknown>> = [];
        for (const block of m.content) {
          if (!isRecord(block)) continue;
          if (block.type === "text" && typeof block.text === "string") {
            textParts.push(block.text);
          } else if (block.type === "tool_use") {
            const name = typeof block.name === "string" ? block.name : "";
            if (!name) continue;
            const input = isRecord(block.input) || Array.isArray(block.input) ? block.input : {};
            toolCalls.push({
              id: typeof block.id === "string" && block.id ? block.id : newId("call"),
              type: "function",
              function: { name, arguments: JSON.stringify(input) },
            });
          }
        }
        const out: Record<string, unknown> = {
          role: "assistant",
          content: textParts.join("\n") || (toolCalls.length ? null : ""),
        };
        if (toolCalls.length) out.tool_calls = toolCalls;
        messages.push(out);
      } else {
        const textParts: string[] = [];
        for (const block of m.content) {
          if (!isRecord(block)) continue;
          if (block.type === "tool_result") {
            let resultText = extractText(block.content);
            if (!resultText) resultText = block.is_error ? "Tool execution failed with no output." : "";
            messages.push({
              role: "tool",
              tool_call_id: typeof block.tool_use_id === "string" ? block.tool_use_id : "",
              content: resultText,
            });
          } else if (block.type === "text" && typeof block.text === "string") {
            textParts.push(block.text);
          }
        }
        if (textParts.length) messages.push({ role: "user", content: textParts.join("\n") });
      }
    }
    if (!messages.some((m) => m.role !== "system")) messages.push({ role: "user", content: "" });

    const tools: Array<Record<string, unknown>> = [];
    for (const t of Array.isArray(body.tools) ? body.tools : []) {
      if (!isRecord(t)) continue;
      const name = typeof t.name === "string" ? t.name.trim() : "";
      if (!name) continue;
      const parameters = isRecord(t.input_schema)
        ? t.input_schema
        : isRecord(t.parameters)
          ? t.parameters
          : { type: "object", properties: {} };
      tools.push({
        type: "function",
        function: {
          name,
          description: typeof t.description === "string" ? t.description : "",
          parameters,
        },
      });
    }
    let toolChoice: unknown;
    if (tools.length && isRecord(body.tool_choice)) {
      const tc = body.tool_choice;
      if (tc.type === "auto") toolChoice = "auto";
      else if (tc.type === "any") toolChoice = "required";
      else if (tc.type === "none") toolChoice = "none";
      else if (tc.type === "tool" && typeof tc.name === "string") toolChoice = { type: "function", function: { name: tc.name } };
    }

    const payload: Record<string, unknown> = { model: prov.model, messages, stream: body.stream !== false };
    if (tools.length) {
      payload.tools = tools;
      if (toolChoice !== undefined) payload.tool_choice = toolChoice;
    }

    const url = prov.baseUrl.endsWith("/chat/completions") ? prov.baseUrl : `${prov.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const wantStream = body.stream !== false;
    let upstream: Response;
    try {
      upstream = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(prov.apiKey ? { authorization: `Bearer ${prov.apiKey}` } : {}) },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(300000),
      });
    } catch (e) {
      rc.sendJson(502, { type: "error", error: { type: "api_error", message: String((e as Error)?.message || e) } });
      return;
    }
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => "");
      rc.sendJson(upstream.status >= 400 ? upstream.status : 502, { type: "error", error: { type: "api_error", message: `HTTP ${upstream.status}: ${text.slice(0, 500)}` } });
      return;
    }

    const mapStopReason = (reason: unknown, hasTools: boolean): string => {
      if (hasTools || reason === "tool_calls" || reason === "function_call") return "tool_use";
      if (reason === "length") return "max_tokens";
      return "end_turn";
    };

    if (!wantStream) {
      const data: any = await upstream.json().catch(() => null);
      if (!data) {
        rc.sendJson(502, { type: "error", error: { type: "api_error", message: "Invalid upstream JSON" } });
        return;
      }
      const choice = data?.choices?.[0] || {};
      const msg = choice.message || {};
      const content: Array<Record<string, unknown>> = [];
      const txt = typeof msg.content === "string" ? msg.content : "";
      if (txt) content.push({ type: "text", text: txt });
      const rawToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      let toolCount = 0;
      for (const tc of rawToolCalls) {
        if (!isRecord(tc)) continue;
        const fn = isRecord(tc.function) ? tc.function : {};
        const name = typeof fn.name === "string" ? fn.name : "";
        if (!name) continue;
        let input: Record<string, unknown> = {};
        if (typeof fn.arguments === "string" && fn.arguments.trim()) {
          try {
            const parsed = JSON.parse(fn.arguments);
            if (isRecord(parsed)) input = parsed;
          } catch { input = {}; }
        } else if (isRecord(fn.arguments)) {
          input = fn.arguments;
        }
        content.push({
          type: "tool_use",
          id: typeof tc.id === "string" && tc.id ? tc.id : newId("toolu"),
          name,
          input,
        });
        toolCount++;
      }
      if (!content.length) content.push({ type: "text", text: "" });
      const usage = isRecord(data.usage)
        ? { input_tokens: Number(data.usage.prompt_tokens || 0) || 0, output_tokens: Number(data.usage.completion_tokens || 0) || 0 }
        : { input_tokens: 0, output_tokens: Math.max(1, Math.ceil(txt.length / 4)) };
      rc.sendJson(200, {
        id: newId("msg"), type: "message", role: "assistant", model: prov.model,
        content, stop_reason: mapStopReason(choice.finish_reason, toolCount > 0),
        stop_sequence: null, usage,
      });
      return;
    }

    rc.res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
    const send = (event: string, data: unknown) => { try { rc.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* ignore */ } };
    send("message_start", {
      type: "message_start",
      message: { id: newId("msg"), type: "message", role: "assistant", model: prov.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    });
    let nextBlockIndex = 0;
    let textBlockIndex: number | null = null;
    let fullText = "";
    let finishReason: unknown = null;
    let outputTokens = 0;
    let streamError = "";
    const toolCalls = new Map<number, { id: string; name: string; args: string }>();
    const parseLine = (line: string) => {
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") return;
      let ev: any;
      try { ev = JSON.parse(data); } catch { return; }
      if (ev.error) {
        streamError = typeof ev.error === "string" ? ev.error : String(ev.error.message || JSON.stringify(ev.error));
        return;
      }
      if (isRecord(ev.usage)) {
        const ot = Number(ev.usage.completion_tokens);
        if (Number.isFinite(ot)) outputTokens = ot;
      }
      for (const choice of Array.isArray(ev.choices) ? ev.choices : []) {
        if (!isRecord(choice)) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const delta = isRecord(choice.delta) ? choice.delta : (isRecord(choice.message) ? choice.message : {});
        const t = delta.content;
        if (typeof t === "string" && t) {
          if (textBlockIndex === null) {
            textBlockIndex = nextBlockIndex++;
            send("content_block_start", { type: "content_block_start", index: textBlockIndex, content_block: { type: "text", text: "" } });
          }
          fullText += t;
          send("content_block_delta", { type: "content_block_delta", index: textBlockIndex, delta: { type: "text_delta", text: t } });
        }
        const chunks = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
        for (const tc of chunks) {
          if (!isRecord(tc)) continue;
          const idx = typeof tc.index === "number" ? tc.index : toolCalls.size;
          let acc = toolCalls.get(idx);
          if (!acc) { acc = { id: "", name: "", args: "" }; toolCalls.set(idx, acc); }
          if (typeof tc.id === "string" && tc.id) acc.id = tc.id;
          const fn = isRecord(tc.function) ? tc.function : {};
          if (typeof fn.name === "string" && fn.name) acc.name += fn.name;
          if (typeof fn.arguments === "string") acc.args += fn.arguments;
          else if (isRecord(fn.arguments)) acc.args += JSON.stringify(fn.arguments);
        }
      }
    };
    try {
      const reader = upstream.body?.getReader();
      if (reader) {
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            parseLine(line);
          }
        }
        if (buf.trim()) parseLine(buf);
      }
    } catch { /* stream closed */ }

    if (textBlockIndex !== null) {
      send("content_block_stop", { type: "content_block_stop", index: textBlockIndex });
    }
    const orderedCalls = Array.from(toolCalls.entries())
      .sort((a, b) => a[0] - b[0])
      .map((entry) => entry[1])
      .filter((tc) => tc.name);
    for (const tc of orderedCalls) {
      const index = nextBlockIndex++;
      send("content_block_start", {
        type: "content_block_start", index,
        content_block: { type: "tool_use", id: tc.id || newId("toolu"), name: tc.name, input: {} },
      });
      send("content_block_delta", {
        type: "content_block_delta", index,
        delta: { type: "input_json_delta", partial_json: tc.args.trim() || "{}" },
      });
      send("content_block_stop", { type: "content_block_stop", index });
    }
    if (streamError) {
      send("error", { type: "error", error: { type: "api_error", message: streamError } });
      rc.res.end();
      return;
    }
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: mapStopReason(finishReason, orderedCalls.length > 0), stop_sequence: null },
      usage: { output_tokens: outputTokens || Math.max(1, Math.ceil(fullText.length / 4)) },
    });
    send("message_stop", { type: "message_stop" });
    rc.res.end();
  }

  private withUserInstruction(input: AgentRunInput, cfg: Record<string, unknown>, adapter: string, customInstruction: string): AgentRunInput {
    if (!customInstruction) return input;
    if (adapter === "openai") {
      const prev = typeof cfg.systemPrompt === "string" ? cfg.systemPrompt : "";
      cfg.systemPrompt = `${prev ? `${prev}\n\n` : ""}[用户自定义指令]\n${customInstruction}`;
      return input;
    }
    return { ...input, prompt: `${input.prompt}\n\n[用户自定义指令]\n${customInstruction}` };
  }

  /** Run an agent adapter; for Prime Agent, clear stale Nexus lease holders and retry once. */
  private async runAdapterWithPrimeRecovery(effective: AgentDefinition, cfg: Record<string, unknown>, input: AgentRunInput, adapter: string): Promise<AgentRunResult> {
    const run = async (overrideInput?: AgentRunInput) => await runAgentAdapter({ ...effective, config: cfg }, overrideInput || input);
    let result = await run();
    if (adapter === "prime-agent" && result.stopReason === "error") {
      const err = result.error || "";
      if (/belongs to a different project|pass --fork|no session found|session not found|exceed.*context|context.*overflow|context overflow/i.test(err)) {
        // The stored native session is missing, belongs to another workspace/project, or its history
        // overflows the model context (e.g. a small-context local model). Start a fresh session in
        // the current project so the new session id is persisted by the caller.
        result = await run({ ...input, nativeSessionId: null });
      } else if (/currently open in another|runtime lease|active in pid/i.test(err)) {
        const m = /active in pid\s+(\d+)/i.exec(err);
        let killed = false;
        if (m) {
          killed = await this.killNexusPrimeAgentPid(Number(m[1]));
          if (killed) await new Promise((r) => setTimeout(r, 400));
        }
        if (!killed) await this.killStalePrimeAgentForSession(input.nativeSessionId);
        result = await run();
      }
    }
    return result;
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
    this.validateLlmConfig(config, actor);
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
      this.validateLlmConfig(patch.config, actor);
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
    const row = this.db.get<any>("SELECT scope, owner_user_id FROM agents WHERE id = ?", id);
    if (!row) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found");
    if (BUILTIN_AGENTS.some((b) => b.id === id && b.commands?.length)) this.dismissedBuiltins.add(id);
    if (row.scope !== "user") {
      const refs = Number(this.db.get<any>("SELECT COUNT(*) AS c FROM chat_sessions WHERE agent_id = ?", id)?.c || 0);
      if (refs > 0) throw new HttpError(409, "AGENT_IN_USE", "该智能体仍被会话使用，无法删除");
    }
    this.db.transaction(() => {
      // Personal agents may still have their owner's sessions; remove them so the FK allows deletion.
      this.db.run("DELETE FROM chat_sessions WHERE agent_id = ?", id);
      this.db.run("DELETE FROM chat_agent_state WHERE agent_id = ?", id);
      this.db.run("DELETE FROM group_members WHERE member_type = 'agent' AND member_id = ?", id);
      const result = this.db.run("DELETE FROM agents WHERE id = ?", id);
      if (result.changes === 0) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found");
    });
  }
}

export default AgentsService;
