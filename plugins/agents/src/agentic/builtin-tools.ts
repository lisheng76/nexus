// Built-in tools for the general-purpose LLM agent: file I/O, shell commands, web search
// memory read/write, skill load/save, and recursive delegation.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import {fileAt,inventory} from '../../../skills/src/packages.js';
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { getMcpPool } from "./mcp-client.js";
import { webSearch,resolveSearchConfig,searchCount,type ExaRoute,type BingRoute } from "./web-search.js";
import { MAX_SEARCH_RESULTS, type ToolPriorityCategory } from '@nexus/contracts';
import type { skillLearning } from './skill-learning.js';
import { findSkill } from './skill-catalog.js';
import { formatOf,inspectArtifact } from './artifacts.js';
import {hostSnapshot} from './result-checks.js';
import {isolatedLauncher} from './command-plan.js';
import {canRunHostCommands} from './permissions.js';

export interface AgenticContext {
  reviews?:import('../learning/host.js').LearningHost;
  reviewMessageId?:string;
  agentId?:string;
  alternateSearch?:boolean;
  searchGoal?:string;
  searchFeedback?:import('./web-search.js').SearchFeedback;
  /** session workspace root — sandbox for file/command tools unless unrestricted */
  workspace: string;
  userId?: string;
  userRole?: string;
  canRunCommands?: boolean;
  shared?: boolean;
  signal?: AbortSignal;
  db?: {
    dataDir: string;
    transaction?<T>(fn:()=>T):T;
    get<T>(sql: string, ...args: unknown[]): T | undefined;
    all<T>(sql: string, ...args: unknown[]): T[];
    run(sql: string, ...args: unknown[]): unknown;
  };
  unrestricted?: boolean;
  /** filled by the agentic loop so delegate can call the same model */
  delegate?: (task: string, context: string, mode: string, files: string[]) => Promise<string>;
  childMode?: 'work' | 'run';
  memoryRoot?: string;
  originalRequest?: string;
  learning?: ReturnType<typeof skillLearning>;
  mcpServers?: any[];
  mcpRemote?: (deviceId: string, serverId: string, toolName: string, args: Record<string, unknown>) => Promise<string>;
  toolPriority?: ToolPriorityCategory[];
  webSearchEnabled?: boolean;
  resourceCounts?:{memories:number;skills:number};
}

const READ_MAX_CHARS = 64000;
const CMD_MAX_OUTPUT = 32000;
const OFFLOAD_THRESHOLD = 32000;

const DANGEROUS_PATTERNS: Array<[RegExp, string]> = [
  [/\brm\s+-[a-z]*r[a-z]*f?\b/i, "rm -r"],
  [/\brmdir\s+\/s\b/i, "rmdir /s"],
  [/\bformat\b\s*[a-z]:/i, "format drive"],
  [/\b(diskpart|mkfs|fdisk)\b/i, "disk partitioning"],
  [/\b(shutdown|restart-computer|stop-computer)\b/i, "power control"],
  [/\breg\s+(delete|add)\b/i, "registry write"],
  [/\b(net\s+user|net\s+localgroup)\b/i, "user account management"],
  [/\btakeown\b|\bicacls\b/i, "permission takeover"],
  [/\bbcdedit\b|\bbootrec\b/i, "boot configuration"],
  [/\bdel\s+\/[fqs]/i, "forced deletion"],
  [/curl[^|]*\|\s*(sh|bash|powershell|pwsh|cmd)/i, "download-and-execute"],
  [/wget[^|]*\|\s*(sh|bash|powershell|pwsh|cmd)/i, "download-and-execute"],
  [/invoke-(webrequest|restmethod)[^|;]*\|\s*(iex|invoke-expression)/i, "download-and-execute"],
  [/\biex\s*\(/i, "invoke-expression"],
  [/>\s*\\\\\.\\phys/i, "raw disk write"],
];

function err(text: string): ToolExecResult { return { text, isError: true }; }
function ok(text: string): ToolExecResult { return { text, isError: false } }

export interface ToolExecResult { text: string; isError: boolean; partial?: boolean; verified?:string[]; unchecked?:boolean; checkedPaths?:string[]; deferred?:string[]; editedSource?:string }

function artifactPath(ctx:AgenticContext,path:unknown){
  const abs=resolveSafePath({...ctx,unrestricted:false},path);
  if(typeof abs!=='string')throw Error(abs.error);
  try{const st=lstatSync(abs);if(!st.isFile() || st.nlink!==1)throw Error('只校验普通文件');}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  return abs;
}
function revision(path:string){const s=lstatSync(path,{throwIfNoEntry:false});return s?`${s.ino}/${s.mtimeMs}/${s.ctimeMs}/${s.size}`:'';}

async function saveVerified(path:string, content:string) {
  const bytes=Buffer.from(content,'utf8');
  if (bytes.toString('utf8')!==content) throw new Error('内容包含无效 Unicode，已取消写入');
  await writeFile(path,bytes);
  if (!(await readFile(path)).equals(bytes)) throw new Error('回读内容与写入内容不一致，请检查文件');
}

function resolveSafePath(ctx: AgenticContext, rawPath: unknown, mustExist = false): string | { error: string } {
  const rel = String(rawPath ?? "").trim();
  if (!rel) return { error: "path is required" };
  const root = resolve(ctx.workspace);
  const abs = isAbsolute(rel) ? resolve(rel) : resolve(root, rel.split("/").join(sep));
  if (ctx.unrestricted) {
    if (!isAbsolute(rel)) return abs;
    return abs;
  }
  if (!(abs === root || abs.startsWith(root + sep))) {
    return { error: `路径越出工作区沙箱，被拒绝：${rel}。工作区为 ${root}` };
  }
  {
    for (let cursor = abs; cursor !== root; cursor = dirname(cursor)) {
      try {
        if (lstatSync(cursor).isSymbolicLink()) return { error: '不能访问符号链接' };
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { error: '路径不可用' }; }
    }
  }
  if (mustExist) {
    try { statSync(abs); } catch { return { error: `路径不存在：${rel}` }; }
  }
  return abs;
}

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

/** Offload large tool outputs to a workspace file, keeping only a preview in context. */
function maybeOffload(ctx: AgenticContext, toolName: string, text: string): string {
  if (text.length <= OFFLOAD_THRESHOLD) return text;
  if (ctx.shared) return text.slice(0,OFFLOAD_THRESHOLD)+'\n[群聊工具输出已截断]';
  try {
    const dir = join(resolve(ctx.workspace), ".nexus-tool-output");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${toolName}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`);
    writeFileSync(file, text, "utf8");
    const preview = text.slice(0, 4000);
    return `${preview}\n\n[输出过长（${text.length} 字符），完整内容已保存到工作区文件：${file}。可用 read_file 分段读取，或用 delegate 委派子任务分析该文件。]`;
  } catch {
    return truncate(text, OFFLOAD_THRESHOLD).text + "\n\n[输出已截断]";
  }
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

function nowIso(): string { return new Date().toISOString(); }

async function runShellCommand(ctx: AgenticContext, command: string, timeoutSec: number,localImports=false): Promise<ToolExecResult> {
  if (ctx.shared || (ctx.childMode ? ctx.childMode!=='run' : !canRunHostCommands(ctx))) return err('当前任务未授权执行宿主命令');
  const trimmed = String(command || "").trim();
  if (!trimmed) throw new Error("command is required");
  if (process.platform === "win32" && /[\r\n]/.test(trimmed)) {
    return err('Windows 下 run_command 不支持多行命令（cmd.exe 会静默不执行，且可能返回成功）。请先用 write_file 把多行内容写入工作区脚本（例如 scripts/run.py 或 model.dat），再用单行 run_command 执行该脚本。');
  }
  if (/(?:^|[;&|\n(]|\s)(?:del|erase|rm|move|mv|ren|rename|Remove-Item|Move-Item|Rename-Item)\b[^;&|\n]*\.py\b|(?:os|shutil|pathlib)\.(?:rename|move|remove|replace)\([^\n]*\.py\b/i.test(trimmed) && !/删除|移动|重命名|移除|\b(?:delete|remove|rename|move)\b/i.test(ctx.originalRequest||''))
    return err('不能为修复导入冲突删除或移走已有模块，请隔离运行环境');
  for (const [re, label] of DANGEROUS_PATTERNS) {
    if (re.test(trimmed)) throw new Error(`危险命令被安全策略拒绝（${label}）`);
  }
  const isWin = process.platform === "win32";
  const shell = isWin ? "cmd.exe" : process.env.PREFIX?.startsWith('/data/data/com.termux/') ? join(process.env.PREFIX, 'bin/sh') : "/bin/sh";
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(path|pathext|systemroot|comspec|temp|tmp|tmpdir|lang|prefix|ld_library_path)$/i.test(k)));
  env.PYTHONIOENCODING='utf-8';
  if(!localImports)env.PYTHONSAFEPATH='1';
  // cmd /s strips one outer quote pair. Let cmd handle inner quotes verbatim.
  const args = isWin ? ["/d", "/s", "/c", `"${localImports?trimmed:isolatedLauncher(trimmed)}"`] : ["-c", trimmed];
  const cwd = ctx.unrestricted ? ctx.workspace : resolve(ctx.workspace);
  // Windows console programs often emit GBK/cp936 instead of UTF-8; decode heuristically.
  const decodeBuf = (buf: unknown): string => {
    if (!buf) return "";
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), "utf8");
    const utf8 = b.toString("utf8");
    if (!isWin || !utf8.includes("�")) return utf8;
    try {
      const gbk = new TextDecoder("gbk").decode(b);
      // Prefer whichever decoding has fewer replacement characters.
      const countBad = (s: string) => (s.match(/�/g) || []).length;
      return countBad(gbk) < countBad(utf8) ? gbk : utf8;
    } catch { return utf8; }
  };
  return await new Promise((resolvePromise) => {
    execFile(shell, args, { cwd, signal: ctx.signal, timeout: Math.min(Math.max(timeoutSec, 5), ctx.childMode ? 60 : 300) * 1000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, windowsVerbatimArguments: isWin, env, encoding: "buffer" }, (error, stdout, stderr) => {
      const outText = decodeBuf(stdout);
      const errText = decodeBuf(stderr);
      let out = "";
      if (outText) out += outText;
      if (errText) out += `${out ? "\n" : ""}[stderr]\n${errText}`;
      const module=error && out.match(/(?:module ['"]|cannot import name .+? from ['"])([a-zA-Z_]\w*)['"]/i)?.[1];
      try{
        if(module && lstatSync(join(cwd,module+'.py'),{throwIfNoEntry:false})?.isFile())out='[疑似模块遮蔽] 工作目录有同名模块，请检查实际导入来源并隔离执行，不要改名原文件。\n'+out;
      }catch{ /* Optional diagnostic, preserve the original error. */ }
      const { text, truncated } = truncate(out, CMD_MAX_OUTPUT);
      let final = text;
      if (truncated) final += "\n\n[输出已截断，可用重定向写入文件后分段读取]";
      if (error && (error as any).killed) final += `${final ? "\n\n" : ""}[命令超时被终止]`;
      else if (error && typeof (error as any).code === "number") final += `${final ? "\n\n" : ""}[退出码 ${(error as any).code}]`;
      if (!final.trim()) final = error ? `[命令失败] ${String((error as any)?.message || error)}` : "[命令完成，无输出]";
      resolvePromise(error ? err(final) : {...ok(final),partial:truncated});
    });
  });
}

function memorySearch(ctx: AgenticContext, query: string, limit: number): string {
  if (!ctx.db) throw new Error("memory store unavailable");
  const q = String(query || "").trim().toLowerCase();
  if (!ctx.userId || ctx.shared) throw new Error('当前场景不可用个人记忆');
  const rows = ctx.db.all<any>(`SELECT m.id,m.title,m.scope,m.updated_at,substr(m.content,1,2000) AS content
    FROM memories m LEFT JOIN resource_grants a ON a.resource_type='memory' AND a.resource_id=m.id AND a.user_id=?
    WHERE m.enabled=1 AND ((m.scope='user' AND (m.owner_user_id=? OR a.granted=1)) OR
      (m.scope IN ('admin','system') AND coalesce(a.granted,1)=1))
      AND (instr(lower(m.title),?) OR instr(lower(m.content),?) OR instr(lower(m.tags_json),?))
    ORDER BY CASE m.scope WHEN 'user' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.updated_at DESC LIMIT ?`,ctx.userId,ctx.userId,q,q,q,Math.min(Math.max(limit || 5,1),20) * 3);
  const seen = new Set<string>();
  const effective = rows.filter((r) => { const key = String(r.title || "").trim().toLowerCase(); if (seen.has(key)) return false; seen.add(key); return true; }).slice(0, Math.min(Math.max(limit || 5, 1), 20));
  if (!effective.length) return "（没有找到匹配的记忆）";
  return effective.map((r) => `--- ${r.id} | ${r.title} | scope=${r.scope} | updated=${String(r.updated_at).slice(0, 10)}\n${String(r.content || "").slice(0, 2000)}`).join("\n\n");
}

function memorySave(ctx: AgenticContext, title: string, content: string, tags: string[]): string {
  if (!ctx.db || !ctx.userId) throw new Error("memory store unavailable");
  title = title.trim().slice(0, 160);
  content = content.trim().slice(0, 50000);
  if (!title || !content) throw new Error("记忆标题和内容不能为空");
  const existing = ctx.db.get<any>("SELECT id, content FROM memories WHERE scope='user' AND owner_user_id=? AND enabled=1 AND title=? COLLATE NOCASE ORDER BY updated_at DESC LIMIT 1", ctx.userId, title);
  if (existing?.content === content) return `已有相同记忆：${existing.id}`;
  if (existing) throw new Error(`已有同名记忆 ${existing.id}，先用 memory_search 核对，合并有效内容后用 memory_update 修正`);
  const id = newId("mem");
  const now = nowIso();
  ctx.db.run(
    "INSERT INTO memories (id, title, content, tags_json, scope, owner_user_id, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 'user', ?, 1, ?, ?)",
    id, String(title).slice(0, 160), String(content).slice(0, 50000), JSON.stringify(tags || []), ctx.userId, now, now,
  );
  return `记忆已保存：${id}「${title}」。下次对话会自动注入上下文。`;
}

function memoryUpdate(ctx: AgenticContext, id: string, title: string | undefined, content: string | undefined): string {
  if (!ctx.db || !ctx.userId) throw new Error("memory store unavailable");
  const row = ctx.db.get<any>("SELECT * FROM memories WHERE id = ?", String(id || ""));
  if (!row) throw new Error(`记忆不存在：${id}`);
  if (row.scope!=="user" || !row.enabled || String(row.owner_user_id) !== ctx.userId) throw new Error("只能修改自己的记忆");
  const nextTitle = title !== undefined ? String(title).slice(0, 160) : String(row.title);
  const nextContent = content !== undefined ? String(content).slice(0, 50000) : String(row.content || "");
  ctx.db.run("UPDATE memories SET title = ?, content = ?, updated_at = ? WHERE id = ?", nextTitle, nextContent, nowIso(), row.id);
  return `记忆已更新：${row.id}「${nextTitle}」`;
}

const loadedResources=new WeakMap<AgenticContext,Map<string,string>>();
export async function releaseSkillResources(ctx:AgenticContext){
  const dirs=loadedResources.get(ctx);
  if(!dirs)return;
  loadedResources.delete(ctx);
  for(const path of dirs.values())await rm(path,{recursive:true,force:true}).catch(()=>{});
}
function skillLoad(ctx: AgenticContext, nameOrId: string): string {
  const row = findSkill(ctx,nameOrId);
  const notes=ctx.learning?.load(row) || '';
  let resources='';
  if(ctx.db?.dataDir&&!ctx.shared&&!ctx.childMode&&/^[\w-]+$/.test(row.id)&&['user','admin','system'].includes(row.scope)){
    const dir=join(ctx.db.dataDir,'skills',row.scope,row.id);
    const files=inventory(dir).filter(f=>f.path.toLowerCase()!=='skill.md');
    if(files.length){
      const cache=loadedResources.get(ctx)??new Map<string,string>();
      let local=cache.get(row.id);
      if(!local){
        local=mkdtempSync(join(ctx.workspace,'.nexus-skill-'));
        cache.set(row.id,local);loadedResources.set(ctx,cache);
        for(const f of files){
          const dest=join(local,f.path);mkdirSync(dirname(dest),{recursive:true});
          writeFileSync(dest,readFileSync(fileAt(dir,f.path)),{flag:'wx'});
        }
        writeFileSync(join(local,'SKILL.md'),row.content,{flag:'wx'});
      }
      resources=`\n临时技能目录 ${JSON.stringify(local)}，相对路径以此为准，交付物须保存到该目录外的工作区。先检查脚本，遵守当前请求和执行权限。资源 ${JSON.stringify(files.map(f=>f.path)).slice(0,5000)}\n`;
    }
  }
  return `# 技能：${row.name} (${row.id})${notes}${resources}\n\n${String(row.content || row.description || "").slice(0, 30000)}`;
}

function skillSave(ctx: AgenticContext, name: string, description: string, content: string, tags: string[]): string {
  if (!ctx.db || !ctx.userId) throw new Error("skill store unavailable");
  name = name.trim().slice(0, 120);
  if (!name || !content.trim()) throw new Error("技能名和内容不能为空");
  const existing = ctx.db.get<any>("SELECT id, content FROM skills WHERE scope='user' AND owner_user_id=? AND enabled=1 AND name=? COLLATE NOCASE LIMIT 1", ctx.userId, name);
  if (existing?.content === content) return `已有相同技能：${existing.id}`;
  if (existing) throw new Error(`同名技能已存在，先用 skill_load 核对 ${existing.id}，避免重复保存`);
  const id = newId("skl");
  const now = nowIso();
  const safeName = String(name).slice(0, 120);
  const safeContent = String(content).slice(0, 200000);
  ctx.db.run(
    "INSERT INTO skills (id, name, description, content, tags_json, scope, owner_user_id, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'user', ?, 1, ?, ?)",
    id, safeName, String(description).slice(0, 1000), safeContent, JSON.stringify(tags || []), ctx.userId, now, now,
  );
  // Mirror to disk like the skills service does (SKILL.md convention).
  try {
    const dir = join(ctx.db.dataDir, "skills", "user", id);
    mkdirSync(dir, { recursive: true });
    const body = safeContent.trim() ? safeContent : `---\nname: ${safeName}\ndescription: ${description}\n---\n\n# ${safeName}\n\n${description}\n`;
    writeFileSync(join(dir, "SKILL.md"), body, "utf8");
  } catch { /* mirror best-effort */ }
  return `技能已保存：${id}「${safeName}」，今后会出现在[可用技能]目录中，可用 skill_load 加载。`;
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  exec: (ctx: AgenticContext, args: any) => Promise<ToolExecResult>;
}

function str(p: string, desc: string) { return { type: "string", description: desc }; }

export const BUILTIN_TOOLS: ToolDef[] = [
  {
    name: "read_file",
    description: "读取工作区中的文本文件内容（默认最多 2000 行 / 64000 字符，超出截断）。大文件请用 offset/limit 分段读取。",
    inputSchema: { type: "object", properties: { path: str("path", "文件路径，相对工作区或绝对路径（沙箱内）"), offset: { type: "number", description: "起始行号（1 起）" }, limit: { type: "number", description: "最多读取行数" } }, required: ["path"] },
    exec: async (ctx, args) => {
      const abs = resolveSafePath(ctx, args?.path, true);
      if (typeof abs !== "string") return err(abs.error);
      try {
        for (const n of [args.offset,args.limit]) if (n!==undefined && (!Number.isSafeInteger(n)||n<1)) return err('参数 offset 和 limit 必须是正整数');
        const bytes = await readFile(abs, { signal: ctx.signal });
        if (bytes.includes(0)) return err('文件可能是二进制或 UTF-16，不能作为 UTF-8 文本读取');
        const raw = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
        const lines = raw.split(/\r?\n/);
        const offset = Math.max(1, Number(args?.offset) || 1);
        const limit = Math.min(Number(args?.limit) || 2000, 4000);
        if (offset>lines.length) return err(`offset 超出文件范围，共 ${lines.length} 行`);
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        const { text, truncated } = truncate(slice.join("\n"), READ_MAX_CHARS);
        const last=offset+text.split('\n').length-1;
        const partial=truncated || last<lines.length || offset>1;
        const note=partial?`\n\n[部分内容，共 ${lines.length} 行，显示第 ${offset}~${last} 行${truncated?'，末行截断':''}${last<lines.length || truncated?`，用 offset=${truncated?last:last+1} 继续读取`:''}]`:'';
        return {...ok(text+note),partial};
      } catch (e) { return err(`读取失败：${String((e as Error)?.message || e)}`); }
    },
  },
  {
    name: "write_file",
    description: "将完整内容写入文件（覆盖已存在的文件），自动创建父目录。大文件分多次 write_file+追加方式请改用 run_command。",
    inputSchema: { type: "object", properties: { path: str("path", "文件路径"), content: str("content", "要写入的完整内容") }, required: ["path", "content"] },
    exec: async (ctx, args) => {
      const abs = resolveSafePath(ctx, args?.path);
      if (typeof abs !== "string") return err(abs.error);
      if (/[/\\]li-(tool-memory|skill-feedback|library|rsi)\.md$/i.test(abs)) return err('由系统维护的报告不可直接写入');
      try {
        await mkdir(dirname(abs), { recursive: true });
        if (typeof args.content!=='string') return err('参数 content 必须是字符串');
        await saveVerified(abs,args.content);
        return ok(`已写入 ${String(args?.path)}（${String(args?.content ?? "").length} 字符）`);
      } catch (e) { return err(`写入失败：${String((e as Error)?.message || e)}`); }
    },
  },
  {
    name: "edit_file",
    description: "精确替换文件中的文本片段：把 oldString 替换为 newString。oldString 必须在文件中唯一出现，否则替换失败（可附带更多上下文使其唯一）。",
    inputSchema: { type: "object", properties: { path: str("path", "文件路径"), oldString: str("oldString", "要被替换的原始文本（必须唯一匹配）"), newString: str("newString", "替换后的新文本") }, required: ["path", "oldString", "newString"] },
    exec: async (ctx, args) => {
      const abs = resolveSafePath(ctx, args?.path, true);
      if (typeof abs !== "string") return err(abs.error);
      try {
        if (/[/\\]li-(tool-memory|skill-feedback|library|rsi)\.md$/i.test(abs)) return err('由系统维护的报告不可直接编辑');
        if (typeof args.oldString!=='string'||typeof args.newString!=='string') return err('替换参数必须是字符串');
        const bytes=await readFile(abs);
        if (bytes.includes(0)) return err('无法安全编辑二进制或 UTF-16 文件');
        const raw = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
        const oldStr = String(args?.oldString ?? "");
        const newStr = String(args?.newString ?? "");
        if (!oldStr) return err("oldString 不能为空");
        if (oldStr === newStr) return err("oldString 与 newString 相同");
        const count = raw.split(oldStr).length - 1;
        if (count===1 && raw.indexOf(oldStr)!==raw.lastIndexOf(oldStr)) return err('oldString 存在重叠匹配，请加入更多上下文');
        if (count === 0) return err("oldString 在文件中未找到");
        if (count > 1) return err(`oldString 出现了 ${count} 次，请加入更多上下文使其唯一`);
        const updated=raw.replace(oldStr, () => newStr);
        await saveVerified(abs,updated);
        const result=ok(`已修改 ${String(args?.path)}`);
        if(updated.length<=128000&&/\.(?:py|[cm]?js|ts|ps1)$/i.test(abs))result.editedSource=updated;
        return result;
      } catch (e) { return err(`编辑失败：${String((e as Error)?.message || e)}`); }
    },
  },
  {
    name: "list_dir",
    description: "列出目录内容（名称 + 类型 + 大小），默认列出工作区根目录。",
    inputSchema: { type: "object", properties: { path: str("path", "目录路径，默认为工作区根目录"), offset:{type:'integer',description:'从第几项开始，默认 1，每页 500 项'} } },
    exec: async (ctx, args) => {
      const abs = resolveSafePath(ctx, args?.path || ".", true);
      if (typeof abs !== "string") return err(abs.error);
      try {
        const all = readdirSync(abs, { withFileTypes: true }).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
        const offset=args?.offset??1;
        if (!Number.isSafeInteger(offset)||offset<1||offset>Math.max(1,all.length)) return err(`offset 超出目录范围，共 ${all.length} 项`);
        const entries=all.slice(offset-1,offset+499);
        const lines = entries.map((e) => {
          let size = "";
          try { if (e.isFile()) size = ` ${statSync(join(abs, e.name)).size}B`; } catch { /* ignore */ }
          return `${e.isDirectory() ? "[dir] " : e.isFile() ? "[file]" : "[othr]"} ${e.name}${size}`;
        });
        const next=offset+entries.length, partial=offset>1 || next<=all.length;
        if (partial) lines.push(`[部分目录，共 ${all.length} 项，显示 ${offset}~${next-1}${next<=all.length?`，下页 offset=${next}`:''}]`);
        return {...ok(lines.join("\n") || "（空目录）"),partial};
      } catch (e) { return err(`列目录失败：${String((e as Error)?.message || e)}`); }
    },
  },
  {
    name: "grep",
    description: "在工作区文件中搜索文本内容（正则），返回匹配的文件路径与行。可选 include 过滤扩展名（如 .ts,.md）。",
    inputSchema: { type: "object", properties: { pattern: str("pattern", "正则表达式"), path: str("path", "搜索目录，默认工作区根目录"), include: str("include", "可选，逗号分隔扩展名过滤，如 .ts,.md") }, required: ["pattern"] },
    exec: async (ctx, args) => {
      const abs = resolveSafePath(ctx, args?.path || ".", true);
      if (typeof abs !== "string") return err(abs.error);
      let re: RegExp;
      try { re = new RegExp(String(args?.pattern ?? ""), "i"); } catch (e) { return err(`正则无效：${String((e as Error)?.message || e)}`); }
      const exts = String(args?.include || "").split(",").map((s) => s.trim()).filter(Boolean);
      const skipDirs = new Set(["node_modules", ".git", "dist", ".next", "__pycache__", ".venv", "venv", ".nexus-tool-output"]);
      const hits: string[] = [];
      let skipped=0;
      const scanFile = (full: string, display: string) => {
        try {
          const st = statSync(full);
          if (!st.isFile() || st.size > 2 * 1024 * 1024) {skipped++;return;}
          const lines = readFileSync(full, "utf8").split(/\r?\n/);
          for (let i = 0; i < lines.length && hits.length < 80; i++) {
            const match=re.exec(lines[i]);
            if (match) {
              const start=Math.max(0,match.index-60);
              hits.push(`${display}:${i+1}: ${start?'…':''}${lines[i].slice(start,start+200)}${lines[i].length>start+200?'…':''}`);
            }
          }
        } catch { skipped++; }
      };
      const walk = (dir: string, depth: number) => {
        if (depth > 8 || hits.length >= 80) {skipped++;return;}
        let entries: any[] = [];
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { skipped++;return; }
        for (const ent of entries) {
          if (hits.length >= 80) break;
          const full = join(dir, ent.name);
          if (ent.isDirectory()) {
            if (!skipDirs.has(ent.name)) walk(full, depth + 1); else skipped++;
          } else if (ent.isFile()) {
            if (exts.length && !exts.some((x) => ent.name.endsWith(x))) continue;
            scanFile(full, `${full.slice(abs.length + 1) || ent.name}`);
          }
        }
      };
      try {
        if (statSync(abs).isFile()) scanFile(abs, String(args?.path || abs).split(/[\\/]/).pop() || abs);
        else walk(abs, 0);
      } catch { return err('无法访问搜索目标'); }
      const partial=skipped>0 || hits.length>=80;
      const note=partial?`\n[搜索范围有限，跳过 ${skipped} 个文件或目录${hits.length>=80?'，达到 80 条上限':''}，不能据此断言已查全]`:'';
      return {...ok((hits.join('\n')||'（已搜索范围内无匹配）')+note),partial};
    },
  },
  {
    name:'host_info',description:'一次只读返回网关本机操作系统、CPU 型号和逻辑核数、内存及运行时长，不含温度或瞬时 CPU 利用率。',
    inputSchema:{type:'object',properties:{}},
    exec:async ctx=>{
      if(ctx.shared || ctx.childMode || ctx.userRole!=='superadmin')return err('当前任务未授权读取宿主信息');
      return ok(hostSnapshot());
    },
  },
  {
    name:'verify_artifact',description:'只读检查工作区产物的结构与非空性，支持 PNG/JPEG/PDF/SHP/JSON/GeoJSON/CSV/MD/TXT。内容是否符合要求另行核对。',
    inputSchema:{type:'object',properties:{path:str('path','产物路径')},required:['path']},
    exec:async(ctx,args)=>{
      try{const result=await inspectArtifact(artifactPath(ctx,args.path));return {...ok(result.detail),verified:[result.format]};}
      catch(e){return err(`产物校验失败：${(e as Error).message}`);}
    },
  },
  {
    name: "run_command",
    description: "在工作区目录执行 shell 命令（Windows 用 cmd /c，其他用 sh -c）。默认超时 60 秒（可调，最大 300）。输出限 32000 字符。危险命令（删除、格式化、注册表、下载执行等）会被安全策略拒绝。Windows 下不接受多行命令：多行脚本请先用 write_file 写入工作区，再用单行命令执行。",
    inputSchema: { type: "object", properties: { command: str("command", "要执行的 shell 命令"), timeoutSeconds: { type: "number", description: "超时秒数，默认 60，最大 300" },
      outputs:{type:'array',items:{type:'string'},description:'只列本次命令新建或更新的最终交付文件，最多 6 个。不要登记输入、源脚本或中间文件。自动执行结构检查。'},
      localImports:{type:'boolean',description:'仅受信任项目明确依赖本地模块时允许 Python 自动加入脚本目录，默认关闭。'} }, required: ["command"] },
    exec: async (ctx, args) => {
      try {
        if(ctx.shared || (ctx.childMode?ctx.childMode!=='run':!canRunHostCommands(ctx)))return err('当前任务未授权执行宿主命令');
        const paths:unknown[]=args.outputs??[];
        if(!Array.isArray(paths)||paths.length>6||paths.some(p=>typeof p!=='string'))return err('参数 outputs 必须是最多 6 个路径');
        const before=paths.map(p=>revision(artifactPath(ctx,p)));
        const out = await runShellCommand(ctx, String(args?.command ?? ""), Number(args?.timeoutSeconds) || 60,args.localImports===true);
        if(!paths.length || out.isError)return out;
        const verified:string[]=[],checkedPaths:string[]=[],deferred:string[]=[];let unchecked=false;
        for(const [i,p] of paths.entries()){
          try{
            const file=artifactPath(ctx,p);
            const current=revision(file);
            if(current && formatOf(file)==='other' && lstatSync(file).size>0){
              deferred.push(String(p));out.text+=`\n[未做结构检查] ${p} ${current===before[i]?'未更新':'已更新'}。仅在用户要求交付此项时改用专用只读检查，勿重放命令。`;continue;
            }
            if(current===before[i])throw Error('未检测到新产物或更新');
            const check=await inspectArtifact(file);verified.push(check.format);checkedPaths.push(String(p));out.text+=`\n[结构校验通过] ${p} ${check.detail}`;
          }catch(e){unchecked=true;out.text+=`\n[产物校验失败] ${p} ${(e as Error).message}。命令已执行，不得盲目重放。`;}
        }
        return {...out,verified,checkedPaths,deferred,unchecked:unchecked||!!deferred.length,partial:unchecked||out.partial};
      } catch (e) { return err(String((e as Error)?.message || e)); }
    },
  },
  {
    name: "web_search",
    description: "联网搜索，自动切换可用搜索源。返回标题、链接和摘要。适合查最新资讯、文档、事实核查。",
    inputSchema: { type: "object", properties: { query: str("query", "一次写全核心实体、目标事实和必要的地点、日期、版本或站点限制，避免拆成同义查询"), evidenceGoal:str('evidenceGoal','首次检索失败后可指定支撑原任务的可核实子问题，保留原实体，不含私人信息'), numResults: { type: "integer", minimum:1, maximum:MAX_SEARCH_RESULTS, description: "通常省略，采用个人设置（默认 20）。仅用户明确指定搜索条数时填写。" } }, required: ["query"] },
    exec: async (ctx, args) => {
      try {
        return ok(await webSearch(String(args?.query ?? ""), searchCount(ctx,args?.numResults), ctx.userId || ctx.workspace,ctx.alternateSearch,ctx.searchGoal,ctx.searchFeedback,resolveSearchConfig(ctx.db,ctx.userId,ctx.shared),resolveExaRoute(ctx),resolveBingRoute(ctx)));
      } catch (e) { return err(`搜索失败：${String((e as Error)?.message || e)}`); }
    },
  },
  {
    name: "memory_search",
    description: "搜索记忆库（标题/内容/标签子串匹配）。用于回忆用户偏好、历史事实、环境信息。",
    inputSchema: { type: "object", properties: { query: str("query", "搜索关键词"), limit: { type: "number", description: "最多返回条数，默认 5" } }, required: ["query"] },
    exec: async (ctx, args) => {
      try { return ok(memorySearch(ctx, String(args?.query ?? ""), Number(args?.limit) || 5)); }
      catch (e) { return err(String((e as Error)?.message || e)); }
    },
  },
  {
    name: "memory_save",
    description: "把值得长期记住的信息保存到用户的记忆库：用户偏好/习惯/身份信息、环境配置事实、被用户纠正后的正确结论、可复用经验。保存后下次对话自动生效。不要保存一次性的任务细节。",
    inputSchema: { type: "object", properties: { title: str("title", "简短标题"), content: str("content", "记忆内容，应自包含、清晰"), tags: { type: "array", items: { type: "string" }, description: "可选标签" } }, required: ["title", "content"] },
    exec: async (ctx, args) => {
      try { return ok(memorySave(ctx, String(args?.title ?? ""), String(args?.content ?? ""), Array.isArray(args?.tags) ? args.tags.map(String) : [])); }
      catch (e) { return err(String((e as Error)?.message || e)); }
    },
  },
  {
    name: "memory_update",
    description: "更新/修正已存在的记忆条目（只能修改自己的记忆）。当旧记忆过时或被用户纠正时使用。",
    inputSchema: { type: "object", properties: { id: str("id", "记忆 ID（memory_search 结果中给出）"), title: str("title", "可选，新标题"), content: str("content", "可选，新内容") }, required: ["id"] },
    exec: async (ctx, args) => {
      try { return ok(memoryUpdate(ctx, String(args?.id ?? ""), args?.title !== undefined ? String(args.title) : undefined, args?.content !== undefined ? String(args.content) : undefined)); }
      catch (e) { return err(String((e as Error)?.message || e)); }
    },
  },
  {
    name: "skill_load",
    description: "按名称或 ID 加载技能的完整内容（SKILL.md）到上下文。当任务命中[可用技能]目录中的某个技能时，先加载再按其指引执行。",
    inputSchema: { type: "object", properties: { name: str("name", "技能名称或 ID") }, required: ["name"] },
    exec: async (ctx, args) => {
      try { return ok(skillLoad(ctx, String(args?.name ?? ""))); }
      catch (e) { return err(String((e as Error)?.message || e)); }
    },
  },
  {
    name: 'skill_revise',
    description: '仅修订本轮唯一加载的个人未共享技能。同一目标失败后重试成功，或用户明确要求优化/完善该技能时，可用 before 和 after 精确修正一处（恢复可在同轮一次修订后执行）。仅用户明确要求恢复时传 restoreVersion。',
    inputSchema: { type:'object', properties:{ id:str('id','技能 ID'), before:str('before','唯一原文'), after:str('after','验证过的替换内容，不含敏感信息'), restoreVersion:{type:'integer',minimum:1} }, required:['id'] },
    exec: async (ctx,args)=>{
      if (!ctx.learning) return err('本轮不支持技能修订');
      try { return ok(ctx.learning.revise(args.id,args.before,args.after,args.restoreVersion)); }
      catch(e) { return err(String((e as Error).message)); }
    },
  },
  {
    name: "skill_save",
    description: "把一套已验证可复用的操作流程沉淀为新技能（SKILL.md 格式），保存到用户技能库。适合：多步操作的成功流程、环境特定的操作要点、易错命令的正确写法。保存后未来任务可经 skill_load 复用。内容用 Markdown，开头建议含 ---\\nname/description\\n--- 前置信息。",
    inputSchema: { type: "object", properties: { name: str("name", "技能名称"), description: str("description", "一句话说明何时使用"), content: str("content", "技能正文 Markdown：触发场景、步骤、命令模板、注意事项"), tags: { type: "array", items: { type: "string" } } }, required: ["name", "description", "content"] },
    exec: async (ctx, args) => {
      try { return ok(skillSave(ctx, String(args?.name ?? ""), String(args?.description ?? ""), String(args?.content ?? ""), Array.isArray(args?.tags) ? args.tags.map(String) : [])); }
      catch (e) { return err(String((e as Error)?.message || e)); }
    },
  },
  {
    name: "delegate",
    description: "同轮调用可并行处理独立子任务。text 仅分析，work 可在独立目录读写和编辑代码，run 还可执行本地命令（需权限）。子任务只看到指定材料和文件副本。主任务必须检查、合并产物并验证。",
    inputSchema: { type: "object", properties: { task: str("task", "独立任务、交付物和验收条件"), context: str("context", "背景材料"), mode: { type: 'string', enum: ['text', 'work', 'run'], default: 'text' }, files: { type: 'array', items: { type: 'string' }, description: '复制到子目录的工作区相对文件路径，最多 20 个，共 10 MiB，不传密钥' } }, required: ["task"] },
    exec: async (ctx, args) => {
      if (!ctx.delegate) return err("delegate 不可用");
      try {
        const out = await ctx.delegate(String(args?.task ?? ""), String(args?.context ?? ""), args.mode ?? 'text', args.files ?? []);
        return ok(out || "（子任务无输出）");
      } catch (e) { return err(`委派失败：${String((e as Error)?.message || e)}`); }
    },
  },
];

/** MCP tools discovered for this run, exposed as mcp_<server>_<tool>. */
export interface McpToolBinding {
  def: { name: string; description: string; inputSchema: Record<string, unknown> };
  server: any;
  toolName: string;
}

/** Reuse only the local Exa MCP server's endpoint/headers; never route built-in Exa through a remote device. */
export function resolveExaRoute(ctx: AgenticContext): ExaRoute | undefined {
  const servers = Array.isArray(ctx.mcpServers) ? ctx.mcpServers : [];
  const candidates = servers.filter((s: any) => {
    if (s?.remote) return false;
    const name = String(s?.name || "").toLowerCase();
    const url = String(s?.url || "").toLowerCase();
    const tools = Array.isArray(s?.tools) ? s.tools : [];
    return (name.includes("exa") || url.includes("mcp.exa.ai") || tools.some((t: any) => String(t?.name || "") === "web_search_exa"))
      && String(s?.transport || "http") === "http" && !!s?.url;
  });
  const scored = candidates.map((s: any) => {
    const url = String(s?.url || "");
    const headers = s?.headers && typeof s.headers === "object" ? s.headers as Record<string, string> : {};
    const tools = Array.isArray(s?.tools) ? s.tools : [];
    const hasAuth = url.toLowerCase().includes("exaapikey=") || Object.keys(headers).length > 0;
    const score = 100 + (hasAuth ? 10 : 0)
      + (tools.some((t: any) => String(t?.name || "") === "web_search_exa") ? 5 : 0)
      + (String(s?.name || "").toLowerCase() === "exa" ? 2 : 0);
    return { s, headers, url, score };
  }).sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best) return undefined;
  const id = String(best.s.resource || best.s.id || "");
  const revision = String(best.s.revision || "");
  return {
    key: `local:${id}:${revision}`,
    timeoutMs: 10000,
    url: best.url,
    headers: best.headers,
  };
}

/** Reuse only the local Bing MCP server (bing_search); never route built-in Bing through a remote device. */
export function resolveBingRoute(ctx: AgenticContext): BingRoute | undefined {
  const servers = Array.isArray(ctx.mcpServers) ? ctx.mcpServers : [];
  const server = servers.find((s: any) => {
    if (s?.remote) return false;
    const name = String(s?.name || "").toLowerCase();
    const tools = Array.isArray(s?.tools) ? s.tools : [];
    const match = name.includes("bing") || tools.some((t: any) => String(t?.name || "") === "bing_search");
    if (!match) return false;
    const transport = String(s?.transport || "stdio");
    return transport === "http" ? !!s?.url : !!s?.command;
  });
  if (!server) return undefined;
  const transport = String(server.transport || "stdio");
  const spec = {
    principal: ctx.userId || "local",
    resource: String(server.resource || server.id || ""),
    revision: String(server.revision || ""),
    name: String(server.name || "bing"),
    transport,
    command: String(server.command || ""),
    args: Array.isArray(server.args) ? server.args.map(String) : [],
    env: server.env && typeof server.env === "object" ? server.env as Record<string, string> : {},
    url: String(server.url || ""),
    headers: server.headers && typeof server.headers === "object" ? server.headers as Record<string, string> : {},
  };
  return { key: `local:${spec.resource}:${spec.revision}`, spec, timeoutMs: 30000 };
}

const loadedMcpTools = new Map<string, { at: number; tools: McpToolBinding[] }>();
const MCP_TOOLS_CACHE_MS = 10 * 60 * 1000;

function sanitizeName(s: string): string {
  return s.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 40);
}

export async function loadMcpToolBindings(servers: any[]): Promise<McpToolBinding[]> {
  const pool = getMcpPool();
  const groups = await Promise.all((servers || []).slice(0, 10).map(async server => {
    const key = createHash('sha256').update(JSON.stringify([server.principal,server.resource,server.revision,server.name, server.transport, server.url, server.command, server.args, server.env, server.headers,server.remote,server.federationDeviceId,server.tools])).digest('hex');
    const cached = loadedMcpTools.get(key);
    if (cached && Date.now() - cached.at < MCP_TOOLS_CACHE_MS) return cached.tools;
    try {
      const spec = { principal:server.principal,resource:server.resource,revision:server.revision,name: server.name, transport: server.transport, command: server.command, args: server.args || [], env: server.env || {}, url: server.url, headers: server.headers || {}, remote: !!server.remote, federationDeviceId: server.federationDeviceId || '' };
      const tools = server.remote
        ? (Array.isArray(server.tools) ? server.tools : [])
        : await pool.listTools(spec);
      const bindings: McpToolBinding[] = [];
      for (const t of tools.slice(0, 30)) {
        if (!t?.name) continue;
        bindings.push({
          def: {
            name: `mcp_${sanitizeName(String(server.name))}_${sanitizeName(String(t.name))}`,
            description: `[MCP:${server.name}] ${String(t.description || t.name).slice(0, 300)}`,
            inputSchema: (t.inputSchema && typeof t.inputSchema === "object") ? t.inputSchema : { type: "object", properties: {} },
          },
          server: spec,
          toolName: String(t.name),
        });
      }
      if (loadedMcpTools.size >= 64) loadedMcpTools.delete(loadedMcpTools.keys().next().value!);
      loadedMcpTools.set(key, { at: Date.now(), tools: bindings });
      return bindings;
    } catch { return []; }
  }));
  return groups.flat();
}

export async function execMcpTool(binding: McpToolBinding, args: Record<string, unknown>, ctx:AgenticContext): Promise<ToolExecResult> {
  try {
    const s=binding.server;
    if (!ctx.db || !ctx.userId || ctx.userId!==s.principal || ctx.shared) return err('MCP 身份不可用');
    const row=ctx.db.get<any>(`SELECT m.*,g.granted,coalesce(u.enabled,1) AS user_enabled FROM mcp_servers m
      LEFT JOIN resource_grants g ON g.resource_type='mcp' AND g.resource_id=m.id AND g.user_id=?
      LEFT JOIN mcp_user_settings u ON u.user_id=? AND u.server_id=m.id
      WHERE m.id=? AND m.enabled=1 AND m.updated_at=?`,ctx.userId,ctx.userId,s.resource,s.revision);
    if (!row || Number(row.user_enabled) === 0) return err('MCP 已变更或授权已撤销');
    const scope=row.scope==='system'||row.scope==='admin'?row.scope:'user';
    const federated=!!String(row.federation_device_id || '');
    if (scope==='user' ? row.owner_user_id!==ctx.userId : (!federated && row.granted===0)) return err('MCP 已变更或授权已撤销');
    let text:string;
    if (String(row.federation_device_id || '')) {
      if (scope !== 'system') return err('MCP 已变更或授权已撤销');
      if (!ctx.mcpRemote) return err('MCP 调用失败：设备互联服务不可用');
      text=await ctx.mcpRemote(String(row.federation_device_id), String(row.id), binding.toolName, args);
    } else {
      text=await getMcpPool().callTool(binding.server, binding.toolName, args, 120000);
    }
    if (!text.trim()) return {...ok('MCP 未返回内容，无法确认实际效果，请核对状态，勿重复提交'),partial:true};
    return {...ok(text),partial:text.endsWith('[结构化输出已截断]')};
  } catch (e) {
    return err(`MCP 调用失败：${String((e as Error)?.message || e)}`);
  }
}

export { maybeOffload };
