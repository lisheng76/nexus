import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {assetPath,fileAt,install,invalid,inventory,maxBytes,saveStream,workspaceImport} from './packages';
import {download} from './download';
import { Context, Service } from "@deepseek-ai/cordis";
import type { UserPublic } from "@nexus/contracts";
import { HttpError, asString, isRecord, newId, nowIso, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

declare module "@deepseek-ai/cordis" {
  interface Context {
    skills: SkillsService;
  }
}

type Scope = "system" | "admin" | "user";

const learningId = 'agent-self-improvement';
function learningSkill() {
  const file = new URL('../../../skills/agent-self-improvement/SKILL.md', import.meta.url);
  if (!existsSync(file)) return null;
  return {
    id: learningId, name: learningId, builtin: true, scope: 'system', enabled: true,
    description: '自学习技能 · 复盘任务、学习纠错并管理个人经验',
    tags: ['自主学习', '复盘'], content: readFileSync(file, 'utf8'),
    canManage: false, canUse: true, ownerUserId: null,
  };
}

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}

function normScope(v: unknown): Scope {
  return v === "system" || v === "admin" ? v : "user";
}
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
function rowToSkill(r: any, user: UserPublic, grant: number | null) {
  let tags: string[] = [];
  try { tags = JSON.parse(r.tags_json || "[]"); } catch { tags = []; }
  return {
    id: String(r.id), name: String(r.name), description: String(r.description || ""), content: String(r.content || ""),
    tags: Array.isArray(tags) ? tags : [], scope: normScope(r.scope), ownerUserId: r.owner_user_id ?? null,
    enabled: Number(r.enabled) !== 0, createdAt: String(r.created_at), updatedAt: String(r.updated_at),
    canManage: canManage(user, r), canUse: canSee(user, r, grant),
  };
}

// Only index metadata. Fetch the current document through the memory API on demand.
function toolMemories(db:SqliteDatabase, owner:string, registered:Set<string>){
  if(!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memories'"))return [];
  const rows=db.all<{id:string;title:string;tags_json:string}>(`SELECT id,title,tags_json FROM memories
    WHERE scope='user' AND owner_user_id=? AND enabled=1 ORDER BY updated_at DESC`,owner);
  const tools=[];
  for(const row of rows){
    let tags:string[];
    try{tags=parseTags(JSON.parse(row.tags_json));}catch{continue;}
    const explicit=tags.find(t=>/^(?:skill|技能)[:：].+/i.test(t))?.replace(/^(?:skill|技能)[:：]/i,'').trim();
    const title=row.title.replace(/^(?:本机|当前机器)?(?:已安装|安装了)?\s*/,'');
    const match=title.match(/^([a-z][\w.+-]*)/i)?.[1];
    const name=explicit||match;
    if(!name||name.length>120||registered.has(name.toLowerCase()))continue;
    if(!explicit&&(!tags.some(t=>t.toLowerCase()===name.toLowerCase())||
      !(/安装路径|安装信息|已安装|使用指南|操作流程|操作指南|安装目录|installation path|usage guide/i.test(row.title)||tags.some(t=>/^(环境配置|软件安装|技能|skill)$/i.test(t)))))continue;
    registered.add(name.toLowerCase());
    tools.push({id:row.id,name,description:row.title,tags,fromMemory:true});
  }
  return tools;
}

export class SkillsService extends Service {
  static inject = ["db", "http", "auth", "rbac", "audit"] as string[];
  constructor(ctx: Context) {
    super(ctx, "skills");
    const http = ctx.http as HttpServer;
    const db = this.db;
    db.run(`CREATE TABLE IF NOT EXISTS skills (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]', scope TEXT NOT NULL DEFAULT 'user', owner_user_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    this.ensureGrantsTable();
    mkdirSync(join(db.dataDir, "skills"), { recursive: true });

    http.get("/api/v1/skills", async (rc) => {
      const user = await this.requireUser(rc);
      const scope = rc.query.get("scope") ? normScope(rc.query.get("scope")) : "";
      const q = String(rc.query.get("q") || "").trim().toLowerCase();
      const rows = db.all<any>("SELECT * FROM skills ORDER BY CASE scope WHEN 'user' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, updated_at DESC, created_at DESC");
      const grants = this.grantMap("skill", user.id);
      const mine=rc.query.get('catalog')==='mine';
      const items = rows
        .filter((r) => !scope || normScope(r.scope) === scope)
        .filter(r=>!mine||(r.scope==='user'?r.owner_user_id===user.id||grants.get(r.id)===1:grants.get(r.id)!==0))
        .filter((r) => canSee(user, r, grants.get(String(r.id)) ?? null))
        .map((r) => rowToSkill(r, user, grants.get(String(r.id)) ?? null));
      const memories=mine&&(!scope||scope==='user')?toolMemories(db,user.id,new Set([learningId,...items.map(s=>s.name.trim().toLowerCase())])):[];
      const filtered=items
        .filter((r) => !q || r.name.toLowerCase().includes(q) || r.description.toLowerCase().includes(q) || r.tags.some((t) => t.toLowerCase().includes(q)));
      const builtin = learningSkill();
      const show = builtin && (!scope || scope === 'system') && [builtin.name, builtin.description, ...builtin.tags].some(s => s.includes(q));
      rc.sendJson(200, { skills: show ? [builtin, ...filtered] : filtered,
        ...(mine?{toolMemories:memories.filter(m=>[m.name,m.description,...m.tags].join(' ').toLowerCase().includes(q))}:{}) });
    });

    http.post("/api/v1/skills", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const scope = this.assertScope(user, normScope(body.scope));
      const name = asString(body.name, "name", { min: 1, max: 120 });
      const description = typeof body.description === "string" ? body.description.slice(0, 1000) : "";
      const content = typeof body.content === "string" ? body.content : "";
      if(content.length>200000)invalid('技能说明超过 20 万字符');
      const tags = parseTags(body.tags);
      const enabled = body.enabled === undefined ? true : !!body.enabled;
      const id = newId("skl");
      const now = nowIso();
      db.run(
        "INSERT INTO skills (id, name, description, content, tags_json, scope, owner_user_id, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, name, description, content, JSON.stringify(tags), scope, scope === "system" ? null : user.id, enabled ? 1 : 0, now, now,
      );
      this.writeSkillFile(id, scope, name, description, content);
      this.auditLog(user, "skill.create", id, { scope, name });
      const created = db.get<any>("SELECT * FROM skills WHERE id = ?", id);
      this.propagateSkill(created);
      rc.sendJson(201, { skill: rowToSkill(created, user, null) });
    });

    http.post('/api/v1/skills/install',async rc=>{
      const user=await this.requireUser(rc),body=await rc.readJson();
      if(!isRecord(body))invalid('需要技能来源');
      let installed:string[];
      if(typeof body.url==='string'){
        const files=await download(body.url.trim());
        installed=install(db,user.id,files,'imported-skill');
      }else if(typeof body.path==='string')installed=workspaceImport(db,user.id,body.path);
      else invalid('请输入网址或工作区路径');
      this.auditLog(user,'skill.import',user.id,{installed});
      rc.sendJson(201,{installed});
    });

    http.post('/api/v1/skills/:id/copy',async rc=>{
      const user=await this.requireUser(rc),row=this.requireSkill(rc.params.id);
      if(!canSee(user,row,this.grantFor('skill',row.id,user.id)))throw new HttpError(404,'SKILL_NOT_FOUND','技能不可用');
      const root=this.skillDir(normScope(row.scope),row.id);
      const files=new Map(inventory(root).filter(f=>f.path.toLowerCase()!=='skill.md').map(f=>[f.path,readFileSync(fileAt(root,f.path))]));
      files.set('SKILL.md',Buffer.from(row.content||`# ${row.name}\n${row.description}`));
      const installed=install(db,user.id,files,row.name,row);
      this.auditLog(user,'skill.copy',row.id,{installed});
      rc.sendJson(201,{installed});
    });

    for(const method of ['get','put','delete'] as const)http[method]('/api/v1/skills/:id/files',async rc=>{
      const user=await this.requireUser(rc);
      const body=method==='put'?await rc.readJson():null;
      const row=this.requireSkill(rc.params.id);
      if(!canSee(user,row,this.grantFor('skill',row.id,user.id)))throw new HttpError(404,'SKILL_NOT_FOUND','技能不可用');
      if(method!=='get'&&!canManage(user,row))throw new HttpError(403,'FORBIDDEN','无权修改该技能');
      const root=this.skillDir(normScope(row.scope),row.id);
      const list=()=>inventory(root).filter(f=>f.path.toLowerCase()!=='skill.md');
      const path=method==='put'?body?.path:rc.query.get('path');
      if(method==='get'&&path===null)return rc.sendJson(200,{files:list()});
      const abs=fileAt(root,assetPath(path));
      const exists=existsSync(abs);
      if(method!=='put'&&!exists)throw new HttpError(404,'NO_FILE','文件不存在');
      if(method==='get'){
        const file=list().find(f=>f.path===path);
        if(!file)invalid('文件不存在');
        return rc.sendJson(200,{dataBase64:readFileSync(abs).toString('base64')});
      }
      const now=nowIso();
      if(method==='put'){
        if(typeof body.dataBase64!=='string'||body.dataBase64.length%4||/[^a-zA-Z0-9+/=]/.test(body.dataBase64))invalid('文件数据无效');
        if(exists&&!body.replace)throw new HttpError(409,'FILE_EXISTS','同名文件已存在，请确认替换');
        const data=Buffer.from(body.dataBase64,'base64'),all=inventory(root).filter(f=>f.path!==path);
        if(all.length>=512||all.reduce((n,f)=>n+f.size,data.length)>maxBytes)invalid('每项技能最多 512 个文件、总计 1 GB');
        mkdirSync(dirname(abs),{recursive:true});
        const temp=join(root,newId('upload'));
        try{writeFileSync(temp,data,{flag:'wx'});renameSync(temp,abs);}finally{rmSync(temp,{force:true});}
      }else unlinkSync(abs);
      db.run('UPDATE skills SET updated_at=? WHERE id=?',now,row.id);
      this.auditLog(user,'skill.file.'+method,row.id,{path});
      rc.sendJson(200,{files:list()});
    });

    http.post('/api/v1/skills/:id/files/raw', async rc => {
      const user=await this.requireUser(rc);
      const row=this.requireSkill(rc.params.id);
      if(!canSee(user,row,this.grantFor('skill',row.id,user.id)))throw new HttpError(404,'SKILL_NOT_FOUND','技能不可用');
      if(!canManage(user,row))throw new HttpError(403,'FORBIDDEN','无权修改该技能');
      const root=this.skillDir(normScope(row.scope),row.id);
      const path=assetPath(rc.query.get('path')||'');
      const abs=fileAt(root,path);
      const exists=existsSync(abs);
      if(exists&&rc.query.get('replace')!=='1')throw new HttpError(409,'FILE_EXISTS','同名文件已存在，请确认替换');
      const declared=Number(rc.req.headers['content-length']||0);
      if(Number.isFinite(declared)&&declared>maxBytes)throw new HttpError(413,'FILE_TOO_LARGE','单个文件不能超过 1 GB');
      mkdirSync(dirname(root),{recursive:true});
      const temp=join(dirname(root),newId('upload'));
      let size:number;
      try{
        size=await saveStream(rc.req,temp,maxBytes);
        const all=inventory(root).filter(f=>f.path!==path);
        if(all.length>=512||all.reduce((n,f)=>n+f.size,size)>maxBytes)invalid('每项技能最多 512 个文件、总计 1 GB');
        mkdirSync(dirname(abs),{recursive:true});
        renameSync(temp,abs);
      }catch(e){
        rmSync(temp,{force:true});
        throw e;
      }
      db.run('UPDATE skills SET updated_at=? WHERE id=?',nowIso(),row.id);
      this.auditLog(user,'skill.file.put',row.id,{path,size});
      const list=()=>inventory(root).filter(f=>f.path.toLowerCase()!=='skill.md');
      rc.sendJson(200,{files:list()});
    });

    http.get('/api/v1/skills/:id/files/raw', async rc => {
      const user=await this.requireUser(rc);
      const row=this.requireSkill(rc.params.id);
      if(!canSee(user,row,this.grantFor('skill',row.id,user.id)))throw new HttpError(404,'SKILL_NOT_FOUND','技能不可用');
      const root=this.skillDir(normScope(row.scope),row.id);
      const path=assetPath(rc.query.get('path')||'');
      const abs=fileAt(root,path);
      const file=inventory(root).find(f=>f.path===path);
      if(!file)throw new HttpError(404,'NO_FILE','文件不存在');
      rc.res.writeHead(200,{
        'content-type':'application/octet-stream',
        'content-length':file.size,
        'content-disposition':`attachment; filename*=UTF-8''${encodeURIComponent(path.split('/').pop()||'download')}`,
        'cache-control':'no-store',
        'x-content-type-options':'nosniff',
      });
      createReadStream(abs).pipe(rc.res);
    });

    http.get("/api/v1/skills/:id", async (rc) => {
      const user = await this.requireUser(rc);
      if (rc.params.id === learningId) {
        const skill = learningSkill();
        if (!skill) throw new HttpError(404, 'SKILL_NOT_FOUND', 'Skill not found');
        return rc.sendJson(200, { skill });
      }
      const row = this.requireSkill(rc.params.id);
      const grant = this.grantFor("skill", row.id, user.id);
      if (!canSee(user, row, grant)) throw new HttpError(404, "SKILL_NOT_FOUND", "Skill not found");
      rc.sendJson(200, { skill: rowToSkill(row, user, grant) });
    });

    http.get('/api/v1/skills/agent-self-improvement/download',async rc=>{
      await this.requireUser(rc);
      const {createZipBuffer}=await import('../../files/src/index.js');
      const root=new URL('../../../skills/agent-self-improvement/',import.meta.url);
      const files=['SKILL.md','scripts/review.mjs','scripts/review.d.mts','scripts/learn.mjs','scripts/live.mjs','scripts/live.d.mts','examples/portable.json','examples/task.json'];
      const archive=createZipBuffer(files.map(path=>({name:learningId+'/'+path,data:readFileSync(new URL(path,root))})));
      rc.res.writeHead(200,{'content-type':'application/zip','content-disposition':`attachment; filename="${learningId}.zip"`,'cache-control':'no-store','content-length':archive.length});
      rc.res.end(archive);
    });
    http.get('/api/v1/skills/agent-self-improvement/tasks', async rc => {
      const user = await this.requireUser(rc);
      const id = rc.query.get('agentId') || '';
      if (!(this.ctx as any).rbac?.canUseAgent(user, id)) throw new HttpError(403, 'AGENT_FORBIDDEN', 'Agent unavailable');
      const tasks = db.all(`SELECT m.id, m.created_at AS createdAt, m.status, s.title,
        EXISTS(SELECT 1 FROM learning_jobs j WHERE j.id=m.id AND j.owner=m.user_id AND j.agent=m.agent_id) AS reviewed,
        (SELECT substr(json_extract(u.content_json, '$[0].text'),1,80) FROM chat_messages u
          WHERE u.session_id=m.session_id AND u.user_id=m.user_id AND u.role='user' AND u.active=1 AND u.rowid<m.rowid
          ORDER BY u.rowid DESC LIMIT 1) AS question
        FROM chat_messages m JOIN chat_sessions s ON s.id=m.session_id
        WHERE m.user_id=? AND s.user_id=? AND coalesce(s.share_token,'')='' AND m.agent_id=?
          AND m.active=1 AND m.role='assistant' AND m.status IN ('done','error') AND length(m.content_json)<4000000
        AND EXISTS(SELECT 1 FROM chat_messages u WHERE u.session_id=m.session_id AND u.user_id=m.user_id AND u.role='user' AND u.active=1 AND u.rowid<m.rowid)
        ORDER BY m.rowid DESC LIMIT 50`, user.id, user.id, id);
      rc.sendJson(200, { tasks });
    });

    http.patch("/api/v1/skills/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      const row = this.requireSkill(rc.params.id);
      if (!canManage(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this skill");
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const name = body.name !== undefined ? asString(body.name, "name", { min: 1, max: 120 }) : String(row.name);
      const description = body.description !== undefined ? String(body.description).slice(0, 1000) : String(row.description || "");
      const content = body.content !== undefined ? String(body.content) : String(row.content || "");
      if(content.length>200000)invalid('技能说明超过 20 万字符');
      const tags = body.tags !== undefined ? parseTags(body.tags) : (() => { try { return JSON.parse(row.tags_json || "[]"); } catch { return []; } })();
      const scope = body.scope !== undefined ? this.assertScope(user, normScope(body.scope)) : normScope(row.scope);
      const assets=inventory(this.skillDir(normScope(row.scope),row.id)).filter(f=>f.path.toLowerCase()!=='skill.md');
      if(assets.reduce((n,f)=>n+f.size,content.trim()?Buffer.byteLength(content):2*Buffer.byteLength(name+description)+64)>maxBytes)invalid('技能总计不能超过 1 GB');
      if (scope !== normScope(row.scope)) {
        if (user.role !== "superadmin" && scope === "system") throw new HttpError(403, "FORBIDDEN", "System scope requires superadmin");
        if (user.role === "user") throw new HttpError(403, "FORBIDDEN", "Cannot change scope");
        const from=this.skillDir(normScope(row.scope),row.id),to=this.skillDir(scope,row.id);
        if(existsSync(from)){
          inventory(from);mkdirSync(dirname(to),{recursive:true});renameSync(from,to);
        }
      }
      const enabled = body.enabled === undefined ? Number(row.enabled) !== 0 : !!body.enabled;
      const now = nowIso();
      db.run(
        "UPDATE skills SET name = ?, description = ?, content = ?, tags_json = ?, scope = ?, owner_user_id = ?, enabled = ?, updated_at = ? WHERE id = ?",
        name, description, content, JSON.stringify(tags), scope, scope===row.scope?row.owner_user_id:scope==='system'?null:user.id, enabled ? 1 : 0, now, row.id,
      );
      this.writeSkillFile(row.id, scope, name, description, content);
      this.auditLog(user, "skill.update", row.id, { scope, name, enabled });
      const updated = db.get<any>("SELECT * FROM skills WHERE id = ?", row.id);
      this.propagateSkill(updated, String(row.name || ""));
      rc.sendJson(200, { skill: rowToSkill(updated, user, null) });
    });

    http.delete("/api/v1/skills/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireSkill(rc.params.id);
      if (!canManage(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this skill");
      db.run("DELETE FROM skills WHERE id = ?", row.id);
      db.run("DELETE FROM resource_grants WHERE resource_type = 'skill' AND resource_id = ?", row.id);
      try { rmSync(this.skillDir(normScope(row.scope), row.id), { recursive: true, force: true }); } catch { /* ignore */ }
      this.auditLog(user, "skill.delete", row.id, { name: row.name, scope: row.scope });
      rc.sendNoContent();
    });

    http.put("/api/v1/skills/:id/grants", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireSkill(rc.params.id);
      if (!canManage(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this skill");
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const targetUserId = asString(body.userId, "userId", { min: 1, max: 100 });
      if (!db.get<any>("SELECT id FROM users WHERE id = ?", targetUserId)) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
      const granted = body.granted === false ? 0 : 1;
      db.run(
        "INSERT INTO resource_grants (resource_type, resource_id, user_id, granted, updated_at) VALUES ('skill', ?, ?, ?, ?) ON CONFLICT(resource_type, resource_id, user_id) DO UPDATE SET granted = excluded.granted, updated_at = excluded.updated_at",
        row.id, targetUserId, granted, nowIso(),
      );
      this.auditLog(user, "skill.grant", row.id, { userId: targetUserId, granted: !!granted });
      rc.sendJson(200, { ok: true, grants: this.listGrants("skill", row.id) });
    });

    http.delete("/api/v1/skills/:id/grants/:userId", async (rc) => {
      const user = await this.requireUser(rc);
      const row = this.requireSkill(rc.params.id);
      if (!canManage(user, row)) throw new HttpError(403, "FORBIDDEN", "Cannot manage this skill");
      db.run("DELETE FROM resource_grants WHERE resource_type = 'skill' AND resource_id = ? AND user_id = ?", row.id, rc.params.userId);
      this.auditLog(user, "skill.grant.delete", row.id, { userId: rc.params.userId });
      rc.sendJson(200, { ok: true, grants: this.listGrants("skill", row.id) });
    });
  }

  private get db(): SqliteDatabase { return this.ctx.db as SqliteDatabase; }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }
  private auditLog(user: UserPublic, action: string, id: string, detail: Record<string, unknown>) {
    try { this.audit?.log(user, action, "skill", id, detail); } catch { /* ignore */ }
  }
  private requireUser(rc: RouteContext): Promise<UserPublic> { return (this.ctx as any).auth.requireUser(rc); }
  private ensureGrantsTable() {
    this.db.run(`CREATE TABLE IF NOT EXISTS resource_grants (
      resource_type TEXT NOT NULL, resource_id TEXT NOT NULL, user_id TEXT NOT NULL,
      granted INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, PRIMARY KEY (resource_type, resource_id, user_id)
    )`);
  }
  private grantMap(type: string, userId: string): Map<string, number> {
    const rows = this.db.all<any>("SELECT resource_id, granted FROM resource_grants WHERE resource_type = ? AND user_id = ?", type, userId);
    return new Map(rows.map((r) => [String(r.resource_id), Number(r.granted)]));
  }
  private grantFor(type: string, id: string, userId: string): number | null {
    const r = this.db.get<any>("SELECT granted FROM resource_grants WHERE resource_type = ? AND resource_id = ? AND user_id = ?", type, id, userId);
    return r ? Number(r.granted) : null;
  }
  private listGrants(type: string, id: string) {
    return this.db.all<any>("SELECT user_id AS userId, granted, updated_at AS updatedAt FROM resource_grants WHERE resource_type = ? AND resource_id = ? ORDER BY user_id", type, id)
      .map((r) => ({ userId: String(r.userId), granted: Number(r.granted) !== 0, updatedAt: String(r.updatedAt) }));
  }
  private requireSkill(id: string): any {
    const row = this.db.get<any>("SELECT * FROM skills WHERE id = ?", id);
    if (!row) throw new HttpError(404, "SKILL_NOT_FOUND", "Skill not found");
    return row;
  }
  private assertScope(user: UserPublic, scope: Scope): Scope {
    if (user.role === "superadmin") return scope;
    if (user.role === "admin") {
      if (scope === "system") throw new HttpError(403, "FORBIDDEN", "System scope requires superadmin");
      return scope;
    }
    if (scope !== "user") throw new HttpError(403, "FORBIDDEN", "Users can only create user-level skills");
    return "user";
  }
  private skillDir(scope: Scope, id: string): string {
    return join(this.db.dataDir, "skills", scope, id);
  }
  /** Higher-level skill edits become the new default for lower scopes with the same name. */
  private propagateSkill(source: any, oldName?: string): void {
    if (!source) return;
    const sourceScope = normScope(source.scope);
    const targets = sourceScope === "system" ? ["admin", "user"] : sourceScope === "admin" ? ["user"] : [];
    if (!targets.length) return;
    const matchName = String(oldName ?? source.name ?? "");
    if (!matchName) return;
    const lower = this.db.all<any>(
      `SELECT * FROM skills WHERE scope IN (${targets.map(() => "?").join(",")}) AND lower(name) = lower(?) AND id <> ?`,
      ...targets, matchName, String(source.id),
    );
    if (!lower.length) return;
    const sourceDir = this.skillDir(sourceScope, String(source.id));
    const sourceAssets = existsSync(sourceDir)
      ? inventory(sourceDir).filter((f) => f.path.toLowerCase() !== "skill.md").map((f) => ({ path: f.path, data: readFileSync(fileAt(sourceDir, f.path)) }))
      : [];
    const now = nowIso();
    for (const target of lower) {
      this.db.run(
        "UPDATE skills SET name = ?, description = ?, content = ?, tags_json = ?, enabled = ?, updated_at = ? WHERE id = ?",
        String(source.name), String(source.description || ""), String(source.content || ""), String(source.tags_json || "[]"), Number(source.enabled) ? 1 : 0, now, target.id,
      );
      const targetScope = normScope(target.scope);
      this.writeSkillFile(String(target.id), targetScope, String(source.name), String(source.description || ""), String(source.content || ""));
      if (sourceAssets.length) {
        const targetDir = this.skillDir(targetScope, String(target.id));
        for (const asset of sourceAssets) {
          const dest = join(targetDir, asset.path);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, asset.data);
        }
      }
    }
  }
  private writeSkillFile(id: string, scope: Scope, name: string, description: string, content: string) {
    try {
      const dir = this.skillDir(scope, id);
      mkdirSync(dir, { recursive: true });
      const body = content.trim() ? content : `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${description}\n`;
      writeFileSync(join(dir, "SKILL.md"), body, "utf8");
    } catch { /* file mirror is best-effort */ }
  }
}

export default SkillsService;
