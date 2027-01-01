import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { AgenticContext } from './builtin-tools.js';

// The workspace is user-editable. Only recognized tool names, categories, dates
// and counters are read back. Never promote arbitrary Markdown into a prompt.
const advice = {
  检索:'保留原实体和限制，针对缺失事实查原文。未取得正文时改用同义词或拆分问题，不重复提交相同检索。',
  模块遮蔽:'先核对导入来源，隔离当前目录或使用安全导入路径，不移动、改名或删除已有文件。',
  接口:'查本机实际版本、对象类型和可用方法签名，改用已确认存在的接口。',
  初始化:'检查运行环境与组件初始化顺序，用最小只读调用验证，再运行主任务。',
  运行库:'检查启动器、运行库和架构是否匹配，不能仅凭退出码判定缺失的组件。',
  类型:'核对变量类型、单位与输入形状，先验证一个样本。',
  产物:'检查生成步骤和真实数据，空文件、空图层及截断文件不能交付为有效结果。',
  路径: '先用 list_dir 核对工作目录和实际文件名，再传正确的相对路径。',
  参数: '核对工具定义、必填字段和类型，传完整 JSON，不能用空对象补缺。',
  匹配: '先重新读取目标文件，再用包含上下文的唯一原文进行编辑。',
  权限: '核对授权范围，只操作已获授权的资源，不能绕过权限。',
  依赖: '先检查运行时、可执行文件和当前环境中的依赖版本。',
  语法: '检查平台、引号和转义。复杂代码写入脚本后再运行。',
  命令: '先检查退出码和错误输出，修正原因后再运行，并验证产物。',
  重复: '先查同名记录，保留有效内容，核对后再更新。',
  正则: '检查正则表达式语法，搜索普通文本时转义特殊字符。',
  工具选择: '从本轮可用工具列表选择准确名称，不能照搬过期工具名。',
  调用: '核对该工具的适用条件和前置步骤，失败后换方法并验证结果。',
};
type Kind = keyof typeof advice;
export function recoveryHint(kind:Kind){return advice[kind];}
type Row = { tool: string; kind: Kind; failures: number; streak: number; date: string; via?: string };
const known = new Set('read_file write_file edit_file list_dir grep run_command verify_artifact host_info web_search memory_search memory_save memory_update skill_load skill_save delegate MCP 未知工具'.split(' '));
const start = '<!-- li-tool-memory:v1 -->';
const end = '<!-- /li-tool-memory -->';
const day = 86400000;

export function classify(tool: string, error: string): Kind | undefined {
  if(tool==='web_search' && /未提供所需事实|没有可用正文|仅匹配部分关键词|未找到符合主题|\[未核实线索/.test(error.split('\n',2).join('\n')))return '检索';
  if (/限流|rate.limit|timeout|超时|HTTP (429|5\d\d)|ECONN|fetch failed|已中止/i.test(error)) return;
  if (/未知工具/.test(error)) return '工具选择';
  if (/权限|沙箱|拒绝|只能修改|EACCES|EPERM|permission denied/i.test(error)) return '权限';
  if (/路径不存在|ENOENT|no such file|找不到指定的文件/i.test(error)) return '路径';
  if(/产物校验失败/.test(error))return '产物';
  if(/shadowing|partially initialized module|模块遮蔽|cannot import name .* from .*\([^\n]*(?:session-workspaces|[\\/]workspaces[\\/])/i.test(error))return '模块遮蔽';
  if(/ImportError: cannot import name|NameError: name .* is not defined/i.test(error))return '接口';
  if(/not (?:been )?(?:loaded|initialized)|initialize .* first|尚未初始化/i.test(error))return '初始化';
  if(/AttributeError|has no attribute|is not a function|unknown method/i.test(error))return '接口';
  if(/DLL load failed|3221225781|shared librar(?:y|ies)|0xc0000135/i.test(error))return '运行库';
  if(/TypeError|ValueError|IndexError|dimension mismatch|数组索引/i.test(error))return '类型';
  if (/参数|is required|不能为空|JSON 对象/.test(error)) return '参数';
  if (/同名|已存在/.test(error)) return '重复';
  if (/正则无效/.test(error)) return '正则';
  if (/未找到|加入更多上下文|newString 相同/.test(error) && tool === 'edit_file') return '匹配';
  if (/ModuleNotFoundError|command not found|not recognized|不是内部或外部命令|Cannot find module/i.test(error)) return '依赖';
  if (/SyntaxError|ParserError|语法错误|unexpected token/i.test(error)) return '语法';
  return tool === 'run_command' ? '命令' : '调用';
}

function parse(text: string) {
  const rows = new Map<string,Row>();
  for (const line of text.split('\n')) {
    const [, tool, kind, failures, streak, date,,, via] = line.split('|').map(x=>x.trim());
    if (!known.has(tool) || !Object.hasOwn(advice,kind) || !/^\d{1,6}$/.test(failures) || !/^[0-3]$/.test(streak) || !/^\d{4}-\d\d-\d\d$/.test(date)) continue;
    const age = Date.now() - Date.parse(date);
    if (!(age >= 0 && age < (Number(streak) >= 3 ? 30 : 90) * day)) continue;
    rows.set(`${tool}/${kind}`,{tool,kind:kind as Kind,failures:Number(failures),streak:Number(streak),date,via:known.has(via) ? via : undefined});
  }
  return rows;
}

function observe(rows: Map<string, Row>, name: string, output: string, failed: boolean, date: string) {
  const tool = known.has(name) ? name : name.startsWith('mcp_') ? 'MCP' : '未知工具';
  if (!failed) {
    for (const row of rows.values()) if (row.tool === tool && row.streak < 3) row.streak++;
    return;
  }
  const kind = classify(tool, output);
  if (!kind) return;
  for (const row of rows.values()) if (row.tool === tool && row.streak < 3) row.streak = 0;
  const key = `${tool}/${kind}`;
  rows.set(key,{tool,kind,failures:Math.min(999999,(rows.get(key)?.failures || 0)+1),streak:0,date,via:rows.get(key)?.via});
  return advice[kind];
}

function render(rows: Map<string, Row>) {
  const lines = [start,'同类失败两次后提醒。同工具连续成功三次后暂停提醒，30 天后清理。其他记录保留 90 天。',
    '', '| 工具 | 类型 | 失败次数 | 连续成功 | 最近失败（UTC） | 状态 | 建议 | 同一目标重试成功前的工具 |','|---|---|---:|---:|---|---|---|---|'];
  for (const r of [...rows.values()].sort((a,b)=>b.date.localeCompare(a.date))) {
    const status = r.streak >= 3 ? '暂停' : r.failures >= 2 ? '提醒' : '观察';
    lines.push(`| ${r.tool} | ${r.kind} | ${r.failures} | ${r.streak} | ${r.date} | ${status} | ${advice[r.kind]} | ${r.via || '—'} |`);
  }
  return [...lines,end].join('\n');
}

export function toolMemory(ctx: AgenticContext) {
  if (!ctx.memoryRoot || !ctx.userId || ctx.childMode || ctx.shared) return;
  const path = join(ctx.memoryRoot, 'li-tool-memory.md');
  // Keep target identifiers in this run only. Never persist paths or commands.
  const pending = new Map<string,{key:string;via?:string}>();
  const update = (event?: [string,string,boolean], target?: string) => {
    // A synchronous, bounded read/modify/rename keeps concurrent sessions on this
    // gateway from replacing each other's counters with a stale session snapshot.
    const st = lstatSync(path, {throwIfNoEntry:false});
    if (st && (!st.isFile() || st.size > 128 * 1024 || st.nlink !== 1)) return;
    const old = st ? readFileSync(path,'utf8') : '';
    const from = old.indexOf(start), to = old.indexOf(end);
    if (st && (from < 0 || to < from || from !== old.lastIndexOf(start) || to !== old.lastIndexOf(end))) return;
    const rows = parse(old.slice(from,to));
    if (!st && ctx.db) {
      const recent = ctx.db.all<{content_json:string;created_at:string}>(
        `SELECT content_json, created_at FROM chat_messages WHERE user_id=? AND agent_id='li' AND role='assistant'
         AND status='done' AND created_at>=? AND length(content_json)<200000 ORDER BY created_at DESC LIMIT 50`,
        ctx.userId, new Date(Date.now()-30*day).toISOString());
      for (const msg of recent.reverse()) {
        let blocks; try { blocks = JSON.parse(msg.content_json); } catch { continue; }
        if (!Array.isArray(blocks)) continue;
        for (const b of blocks) if (b?.type === 'toolCall' && known.has(b.name) && typeof b.output === 'string') {
          const failed = b.isError || (b.name === 'run_command' && /\[退出码 [1-9]\d*\]\s*$/.test(b.output));
          if (!failed && b.name === 'web_search' && /free MCP rate limit/i.test(b.output)) continue;
          observe(rows,b.name,b.output,!!failed,msg.created_at.slice(0,10));
        }
      }
    }
    const tip = event ? observe(rows,...event,new Date().toISOString().slice(0,10)) : undefined;
    if (event) {
      const [name, output, failed] = event;
      const id = target && `${name}/${target}`;
      if (failed && id && tip) pending.set(id, {key:`${name}/${classify(name,output)}`});
      if (!failed) {
        if (id) {
          const prior = pending.get(id);
          const row = prior && rows.get(prior.key);
          if (row && prior?.via) row.via = prior.via;
          pending.delete(id);
        }
        if (['read_file','list_dir','grep','edit_file','write_file','memory_search'].includes(name)) {
          for (const entry of pending.values()) if (!entry.key.startsWith(name+'/')) entry.via = name;
        }
      }
    }
    const block = render(rows);
    const next = st ? old.slice(0,from)+block+old.slice(to+end.length) : `# li 工具使用经验\n\n自动维护下方表格。个人备注请写在表格标记之外。\n\n${block}\n`;
    if (old !== next) {
      const tmp = `${path}.${randomUUID()}.tmp`;
      try { writeFileSync(tmp,next,{flag:'wx',mode:0o600}); renameSync(tmp,path); }
      finally { try { unlinkSync(tmp); } catch { /* renamed */ } }
    }
    return {rows,tip};
  };
  try {
    const state = update();
    if (!state) return;
    const tips = [...state.rows.values()].filter(r=>r.failures>=2 && r.streak<3)
      .sort((a,b)=>b.failures-a.failures).slice(0,6).map(r=>`${r.tool}（${r.kind}）：${advice[r.kind]}${r.via ? `此前重试成功前用过 ${r.via}，按需核对。` : ''}`);
    return {
      prompt: tips.length ? `[近期重复错误提示，以当前证据为准]\n${tips.join('\n')}` : '',
      record(name:string,output:string,failed:boolean,target?:string) {
        try { return update([name,output,failed],target)?.tip; } catch { return; }
      },
    };
  } catch { return; }
}
