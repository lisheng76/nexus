import type { AgenticContext } from './builtin-tools.js';
import {canRunHostCommands} from './permissions.js';
import {adaptation,type Trace} from './adaptation.js';
import {experience,profile} from './experience.js';
import {transfer} from './transfer.js';
import {taskMemory} from './task-memory.js';
import { join } from 'node:path';
import { lstatSync,readFileSync,writeFileSync,renameSync,rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { bulletinDate,quickLookup,simpleRead } from './lookup.js';

// Learn only from enumerated tool outcomes. Stored text and model output can
// never introduce instructions, change permissions, or redefine evaluation.
const rules = {
  edit_file:'编辑前读取目标片段，选唯一匹配，保存后核对改动。',
  write_file:'先确认输出目录与文件名，写入后读回一次关键内容。',
  read_file:'先用 list_dir 确认相对路径，再分段读取。',
  grep:'先确定检索目录，优先用短的字面关键词定位文件。',
  run_command:'先核对脚本、依赖与工作目录，再运行最小验证命令。',
  web_search:'使用明确的主题与来源关键词，优先核对原始链接。快速查询调换备用源顺序，保持 Exa 优先。',
  repeat:'相同证据不重复收集。只做能改变结论的下一步检查，已有证据足够时马上回答。',
  arguments:'调用前先核对必填项、参数类型和可用工具。路径和目标有明确要求时直接使用原值。',
  latency:'优先选择可以直接返回所需信息的工具；互不依赖的读取一起发出，避免多轮等待。',
  skill_load:'优先使用推荐的准确技能 ID，读取后核对适用条件。',
} as const;
type Rule=keyof typeof rules;
type Metrics={n:number; ok:number; calls:number; ms:number; cost:number; errors:number; repeats:number};
const empty=():Metrics=>({n:0,ok:0,calls:0,ms:0,cost:0,errors:0,repeats:0});
type State={version:number; current:Rule[]; backup:Rule[]; phase:'collect'|'trial'|'kept'; baseline:Metrics;
  recent:Metrics; misses:Partial<Record<Rule,number>>; streak:number; reason:string; rejected?:Rule;after?:number;
  reference?:Metrics; window?:Metrics; regressions?:number};
const fresh=():State=>({version:0,current:[],backup:[],phase:'collect',baseline:empty(),recent:empty(),misses:{},streak:0,reason:'收集基线'});
function better(a:Metrics,b:Metrics) {
  if (!a.ok) return false;
  if (a.ok*b.n!==b.ok*a.n) return a.ok*b.n>b.ok*a.n;
  if (a.errors*b.calls>b.errors*a.calls || a.repeats*b.n>b.repeats*a.n || a.ms*b.n>b.ms*a.n*1.2+1000*a.n*b.n) return false;
  if (a.errors*b.calls<b.errors*a.calls || a.repeats*b.n<b.repeats*a.n) return true;
  if (a.calls*b.n!==b.calls*a.n) return a.calls*b.n<b.calls*a.n;
  return a.ms*b.n<b.ms*a.n*0.9 && a.cost*b.n<=b.cost*a.n;
}
function observeRegression(s:State,task:Metrics){
  if(s.phase!=='kept'||!s.current.length)return false;
  const w=s.window??=empty();
  for(const k of Object.keys(w) as (keyof Metrics)[])w[k]+=task[k];
  if(w.n<3)return false;
  s.window=empty();
  const ref=s.reference;
  if(!ref?.n){s.reference=w;return false;}
  const delta=w.ok*ref.n-ref.ok*w.n;
  const costly=w.calls*ref.n>ref.calls*w.n*1.5 && (w.ms*ref.n>ref.ms*w.n*1.25+1000*w.n*ref.n || w.repeats*ref.n>ref.repeats*w.n);
  const degraded=delta<0 || (delta===0 && costly);
  s.regressions=degraded?(s.regressions||0)+1:0;
  if(!degraded && better(w,ref))s.reference=w;
  return s.regressions>=2;
}
export const category=(q:string)=>profile(q)||(bulletinDate(q)?'节目单':quickLookup(q)?'快速查询':/测试|调试|运行|命令|执行|test\b|run\b/i.test(q)?'执行':/编辑|修改|写入|生成|保存|创建|edit\b|write\b/i.test(q)?'编辑':/搜索|联网|查询资料|检索|新闻|search\b/i.test(q)?'检索':simpleRead(q.trim())||/读取|查看|read\b/i.test(q)?'读取':'综合');
type End='完成'|'停滞'|'上限'|'未确认'|'异常'|'中止'|'追加'|'超时';
const knownTools=new Set('host_info verify_artifact cctv_bulletin read_file write_file edit_file list_dir grep run_command web_search memory_search memory_save memory_update skill_load skill_save skill_revise delegate'.split(' '));
const correction=(q:string)=>/^(?:请)?(?:撤销上次优化|回退个人策略|上次改进有误|撤销个人优化|rollback policy)/i.test(q.trim());

// A promoted rule can be reviewed as a source change. Only emit a patch for
// the fixed default prompt, never execute it or put user/model text into it.
function propose(root:string,key:Rule) {
  const file=join(root,`li-review-${key}.patch`);
  const src='plugins/agents/src/agentic/loop.ts';
  const anchor='    `行为准则：`,';
  const lines=[`diff --git a/${src} b/${src}`,`--- a/${src}`,`+++ b/${src}`,
    '@@ -255,3 +255,4 @@','     ``,',' '+anchor,'+    `'+rules[key]+'`,',
    '     `1. 优先用行动而非空谈：需要读写文件、执行命令、联网搜索时直接调用工具，不要描述你"可以"怎么做。`,',''];
  try {writeFileSync(file,lines.join('\n'),{flag:'wx',mode:0o600});} catch { /* preserve existing review */ }
}

export function personalPolicy(ctx:AgenticContext,request:string,topic=request) {
  const {db,userId,memoryRoot}=ctx;
  if (!db || !userId || !memoryRoot || ctx.shared || ctx.childMode || !db.transaction) return;
  const started=Date.now(), kind=category(topic);
  const file=join(memoryRoot,'li-rsi.md');
  const marker='<!-- li-rsi:v1 -->';
  let methods:ReturnType<typeof experience>;
  let memory:ReturnType<typeof taskMemory>;
  function report(){
    const st=lstatSync(file,{throwIfNoEntry:false});
    if (st && (!st.isFile() || st.nlink!==1 || st.size>64000 || !readFileSync(file,'utf8').startsWith(marker))) return;
    const rows=db!.all<{kind:string;state:string}>('SELECT kind,state FROM li_personal_policy WHERE owner=? ORDER BY kind',userId);
    const lines=[marker,'# li 个人策略','','发送“回退个人策略 编辑”等指令可撤回。li-review-*.patch 只供人工审核，未自动应用。',''];
    for (const row of rows) {
      const s:State=JSON.parse(row.state);
      lines.push(`## ${row.kind} · v${s.version} · ${{collect:'收集',trial:'试用',kept:'保留'}[s.phase]}`,s.reason,
        `基线 ${s.baseline.ok}/${s.baseline.n}，近期 ${s.recent.ok}/${s.recent.n}，连续失败 ${s.streak}。`,
        ...(s.reference?[`保留后复测参照 ${s.reference.ok}/${s.reference.n}，平均调用 ${(s.reference.calls/s.reference.n).toFixed(1)}，当前窗口 ${s.window?.n||0}/3，连续退化 ${s.regressions||0} 窗。`]:[]),
        ...s.current.map(k=>`- ${rules[k]}`),`上个稳定版本的规则：${s.backup.join('、')||'默认'}`,'');
    }
    lines.push(...methods.report(),'','## 相似任务记忆','',...memory.report(),'','## 近期经验与失误','');
    for(const {kind:k} of db!.all<{kind:string}>('SELECT DISTINCT kind FROM li_task_metrics WHERE owner=?',userId)){
      const a=historyFor(k,read(k));
      for(const lesson of a.lessons)lines.push(`- ${k} · ${lesson}`);
      if(a.order.length)lines.push(`- ${k} · Exa 不可用时优先尝试 ${a.order.join(' → ')}`);
      for(const [family,actions] of Object.entries(a.recoveryReport))if(actions.length)lines.push(`- ${k} · ${family} 搜索失败后恢复顺序 ${actions.join(' → ')}`);
      for(const s of a.ratings)lines.push(`- ${k} · ${s.name} · 评分 ${(100*s.score).toFixed(1)} · ${s.n} 项任务 · 加权命中 ${Math.round(s.hit*100)}% · 命中且任务通过 ${Math.round(s.accepted*100)}% · 可用 ${Math.round(s.available*100)}% · ${s.ms}ms`);
      if(a.preferModel)lines.push(`- ${k} · 补查更有效，下次由模型拟定首个查询词`);
    }
    lines.push('','## 最近任务（执行循环）','','工具通过不代表答案已获用户确认。耗时为毫秒，工具时间为各调用累加，含并行重叠。','',
      '| 时间 UTC | 类别 | 版本 | 状态 | 模型请求 | 工具尝试 | 错误 | 无进展 | 首次输出 | 总耗时 | 工具及耗时 |',
      '|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of db!.all<any>('SELECT * FROM li_task_metrics WHERE owner=? ORDER BY id DESC LIMIT 20',userId)) {
      const {_trace,...tools}=JSON.parse(r.tools);
      const trace:Trace|undefined=_trace;
      const detail=Object.entries(tools as Record<string,{n:number;ms:number}>).map(([name,v])=>`${name} ×${v.n} (${v.ms})`).join('，')+
        (trace?.sources.length?' · '+trace.sources.map(e=>`${e.source} ${{hit:'命中',weak:'不足',limited:'限流',offline:'异常',skipped:e.retryMs?'冷却':'忙碌'}[e.status]} ${e.ms}ms${e.candidates!==undefined?`（请求 ${e.requested}，候选 ${e.candidates}，采纳 ${e.accepted}）`:''}${e.retryMs?'（'+Math.ceil(e.retryMs/1000)+'秒后可重试）':''}`).join(' → '):'')+
        (trace?.recommendations?.length?' · 建议 '+trace.recommendations.join('，'):'')+
        (trace?.delivery?` · 验收 ${trace.delivery.verified}/${trace.delivery.total}，恢复 ${trace.delivery.recovered} 项`:'')+
        (trace?.online?` · 本轮恢复 ${trace.online.repairs}，重复故障提醒 ${trace.online.changes}，脚本定位 ${trace.online.diagnosed||0}，避免重跑 ${trace.online.avoided||0}`:'')+
        (trace?.partial?' · 部分成果':'')+
        (trace?.follow?` · 追问 ${trace.follow.kind}，上轮源文件 ${trace.follow.sources}，已验文件 ${trace.follow.checked}，沿用方法 ${trace.follow.method?'是':'否'}`:'')+
        (trace?.resources?.modelMs!==undefined?` · 主循环模型 ${trace.resources.modelMs}ms，工具批次 ${trace.resources.toolBatchMs}ms`:'')+
        (trace?.resources?.cycles?` · 新增验收 ${trace.resources.cycles.gains} 批，重复证据 ${trace.resources.cycles.repeated} 批，复核 ${trace.resources.cycles.reviews} 次，合并读取 ${trace.resources.cycles.coalesced} 次`:'')+
        (trace?.resources?` · 上下文记忆 ${trace.resources.memories}，技能目录 ${trace.resources.skills}，MCP 服务 ${trace.resources.servers}，MCP 工具 ${trace.resources.bindings}，模型请求 ${trace.resources.modelCalls}，故障经验 ${trace.resources.repairHints}，自动读回 ${trace.resources.diagnosticReads}，手册检索 ${trace.resources.manualSearches}`:'')+
        (trace?.steps.filter(s=>s.repairRound!==undefined).map(s=>` · ${s.tool} 第 ${s.round} 轮失败，第 ${s.repairRound} 轮由 ${s.repairedBy} 恢复`).join('')||'')+
        (trace?.transfer?.events.filter(e=>e.offered).map(e=>e.offered===e.action?e.verified?' · 建议路径一致且校验通过':' · 建议路径一致，未验证':' · 改用其他路径').join('')||'');
      lines.push(`| ${r.at} | ${r.kind} | ${r.version} | ${r.outcome} | ${r.rounds} | ${r.calls} | ${r.errors} | ${r.repeats} | ${r.first_ms??'-'} | ${r.ms} | ${detail} |`);
    }
    const tmp=file+'.'+randomUUID();
    try {writeFileSync(tmp,lines.join('\n'),{flag:'wx',mode:0o600});renameSync(tmp,file);} finally {rmSync(tmp,{force:true});}
  }
  const allowed=new Set(knownTools);
  const canRun=canRunHostCommands(ctx);
  if(ctx.userRole!=='superadmin')allowed.delete('host_info');
  if(!canRun)allowed.delete('run_command');
  const historyFor=(k:string,s:State)=>{
    type Sample={tools:string;outcome:string};
    const rows=db.all<Sample>('SELECT tools,outcome FROM li_task_metrics WHERE owner=? AND kind=? AND id>? ORDER BY id DESC LIMIT 30',userId,k,s.after||0);
    const related=db.all<Sample>(`SELECT m.tools,m.outcome FROM li_task_metrics m
      LEFT JOIN li_personal_policy p ON p.owner=m.owner AND p.kind=m.kind
      WHERE m.owner=? AND m.kind<>? AND m.id>max(?,coalesce(json_extract(p.state,'$.after'),0))
      AND m.tools LIKE '%"sources":[{%' ORDER BY m.id DESC LIMIT 12`,userId,k,s.after||0);
    return adaptation(rows,allowed,related);
  };
  const read=(k:string):State=>JSON.parse(db.get<{state:string}>('SELECT state FROM li_personal_policy WHERE owner=? AND kind=?',userId,k)?.state||'null') || fresh();
  try {
    methods=experience(db,userId,kind,canRun,request);
    db.run('CREATE TABLE IF NOT EXISTS li_personal_policy(owner TEXT,kind TEXT,state TEXT NOT NULL,PRIMARY KEY(owner,kind))');
    db.run(`CREATE TABLE IF NOT EXISTS li_task_metrics(id INTEGER PRIMARY KEY,owner TEXT,kind TEXT,version INTEGER,at TEXT,
      outcome TEXT,rounds INTEGER,calls INTEGER,errors INTEGER,repeats INTEGER,first_ms INTEGER,ms INTEGER,tools TEXT)`);
    db.run('CREATE INDEX IF NOT EXISTS li_metrics_owner ON li_task_metrics(owner,id)');
    memory=taskMemory(db,userId,kind,request,canRun);
    if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'")) db.run(`CREATE TRIGGER IF NOT EXISTS li_metrics_delete_user AFTER DELETE ON users BEGIN
      DELETE FROM li_task_metrics WHERE owner=OLD.id; DELETE FROM li_personal_policy WHERE owner=OLD.id; END`);
    const save=(k:string,s:State)=>db.run('INSERT INTO li_personal_policy VALUES(?,?,?) ON CONFLICT(owner,kind) DO UPDATE SET state=excluded.state',userId,k,JSON.stringify(s));
    function rollback(s:State,reason:string){
      const rejected=s.current.at(-1);
      delete s.reference;delete s.window;delete s.regressions;
      Object.assign(s,{...fresh(),version:s.version+1,current:s.backup,backup:s.backup.slice(0,-1),rejected,reason});
    }
    function correct(q:string){
      if (!correction(q)) return;
      try {
        const target=['快速查询','节目单','检索','执行','编辑','读取','综合','制图','分析','环境'].find(k=>q.includes(k)) || kind;
        methods.forget(target);
        memory.forget(target);
        const s=read(target);
        rollback(s,'用户明确撤回');
        s.after=db!.get<{id:number}>('SELECT max(id) AS id FROM li_task_metrics WHERE owner=?',userId)?.id||0;
        save(target,s);report();
      } catch { /* optional user report */ }
    }
    correct(request);
    const initial=read(kind);
    const adaptive=historyFor(kind,initial);
    const planner=transfer(()=>db.all(`SELECT m.kind,m.outcome,m.rounds,m.calls,m.ms,m.tools FROM li_task_metrics m
      LEFT JOIN li_personal_policy p ON p.owner=m.owner AND p.kind=m.kind
      WHERE m.owner=? AND m.id>max(?,coalesce(json_extract(p.state,'$.after'),0)) AND m.calls>0 AND m.at>?
      AND m.tools LIKE '%"transfer":%' ORDER BY m.id DESC LIMIT 60`,userId,initial.after||0,new Date(Date.now()-30*86400000).toISOString()),allowed,kind,request,adaptive.trace);
    const active=initial.current.filter(k=>Object.hasOwn(rules,k) && (k!=='run_command'||canRun));
    const failed=new Set<Rule>();
    let calls=0,cost=0,ignore=correction(request),finished=false;
    let errors=0,repeats=0,rounds=0,firstMs:number|null=null;
    const tools:Record<string,{n:number;ms:number}>=Object.create(null);
    const unresolved=new Set<string>();
    const localFailures=new Map<string,Trace['steps'][number]>();
    return {
      adaptive,methods,planner,
      prompt:correction(request)?'':[memory.prompt,planner.start(),methods.prompt,active.length?'[个人工具策略 · '+kind+'] '+active.map(k=>rules[k]).join(' '):'',adaptive.lessons.length?'[个人复盘，仅供参考，不自动重放] '+adaptive.lessons.join('；'):''].filter(Boolean).join('\n'),correct,
      alternate:kind==='快速查询' && active.includes('web_search'),
      stopEarlier:active.includes('repeat'),
      round(){rounds++;},
      first(){firstMs??=Date.now()-started;},
      duplicate(){repeats++;failed.add('repeat');},
      resolveStep(identity:string,via?:string,changedInput=false,round=rounds){
        unresolved.delete(identity);
        const step=localFailures.get(identity);
        if(step && via && allowed.has(via)){
          step.repairedBy=via;
          step.repairRound=round;
          if(changedInput)planner.repaired(step,via);
        }
        localFailures.delete(identity);
      },
      observe(name:string,error:boolean,output:string,target='',ms=0,stepId?:string,batch=rounds,deferRecovery=false) {
        const key=knownTools.has(name)?name:name.startsWith('mcp_')?'MCP':'未知';
        const previous=adaptive.trace.steps.length;
        adaptive.observe(key,error,ms,batch,output);
        if(adaptive.trace.steps[previous])memory.observe(adaptive.trace.steps[previous],output);
        const tool=tools[key]??={n:0,ms:0};tool.n++;tool.ms+=ms;
        calls++;cost+=output.length;
        const identity=stepId??(key==='web_search'?'web_search':name+target);
        if (error){
          errors++;
          if (adaptive.trace.steps[previous]?.cause!=='检索' && /限流|timeout|超时|ECONN|HTTP (429|5\d\d)|已中止/i.test(output)) {ignore=true;return;}
          if (/参数|未知工具/.test(output)) failed.add('arguments');
          else if (Object.hasOwn(rules,key)) failed.add(key as Rule);
          unresolved.add(identity);
          if(stepId && adaptive.trace.steps.length>previous && !localFailures.has(identity))localFailures.set(identity,adaptive.trace.steps[previous]);
        } else {
          if(deferRecovery)return;
          unresolved.delete(identity);
          const step=localFailures.get(identity);
          if(step && step.tool===key && (key==='edit_file'||key==='web_search') && allowed.has(key) && step.round<batch){
            step.repairedBy=key;step.repairRound=batch;localFailures.delete(identity);
          }
        }
      },
      finish(stalled:boolean,reason:End=stalled?'停滞':'完成'){
        if (finished || (!calls && !rounds && adaptive.trace.follow?.kind!=='ack')) return;
        finished=true;
        const elapsed=Date.now()-started;
        const delivery=adaptive.trace.delivery;
        if (reason==='完成' && (unresolved.size || adaptive.trace.partial || (delivery && delivery.verified!==delivery.total))) reason='未确认';
        if (reason==='上限'||reason==='停滞') failed.add('repeat');
        if (rounds>=5 && elapsed>=15000) failed.add('latency');
        try {
          let candidate:Rule|undefined;
          db.transaction!(()=>{
            if(ctx.agentId||ignore || initial.after!==read(kind).after)delete adaptive.trace.transfer;
            else planner.finish(reason==='完成');
            db.run('INSERT INTO li_task_metrics(owner,kind,version,at,outcome,rounds,calls,errors,repeats,first_ms,ms,tools) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
              userId,kind,initial.version,new Date().toISOString(),reason,rounds,calls,errors,repeats,firstMs,elapsed,JSON.stringify({...tools,_trace:adaptive.trace}));
            db.run('DELETE FROM li_task_metrics WHERE owner=? AND id <= (SELECT id FROM li_task_metrics WHERE owner=? ORDER BY id DESC LIMIT 1 OFFSET 100)',userId,userId);
            // Managed sessions persist diagnostics here. Cross-task changes run
            // only from the explicitly triggered or scheduled skill.
            if(ctx.agentId)return;
            methods.commit(reason==='完成',calls,errors,elapsed,!!adaptive.trace.partial,!correction(request) && !['中止','追加','超时','异常'].includes(reason) && initial.after===read(kind).after);
            if (!calls || correction(request) || ['中止','追加','超时','异常'].includes(reason) || (ignore && reason!=='上限' && reason!=='停滞')) return;
            const s=read(kind);
            if (initial.version!==s.version) return;
            if(!ignore&&initial.after===s.after)memory.finish(adaptive.trace,reason==='完成');
            if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='li_skill_trials'") &&
                db.get('SELECT 1 FROM li_skill_trials WHERE owner=? AND kind=? AND kept=0',userId,kind)) return;
            const success=!stalled && reason==='完成';
            const m=s.recent={...empty(),...s.recent};
            s.baseline={...empty(),...s.baseline};
            m.n++;m.ok+=Number(success);m.calls+=calls;m.ms+=elapsed;m.cost+=cost;m.errors+=errors;m.repeats+=repeats;
            s.streak=success?0:s.streak+1;
            for (const k of failed) s.misses[k]=(s.misses[k]||0)+1;
            if (s.current.length && s.streak>=2) rollback(s,'连续两次未通过，恢复前一版');
            else if(observeRegression(s,{n:1,ok:+success,calls,ms:elapsed,cost,errors,repeats}))rollback(s,'连续两个三任务窗口完成率下降或同等完成率下调用开销显著增加，恢复前一版');
            else if (m.n>=3 && s.phase==='trial') {
              if (better(m,s.baseline)) {
                candidate=s.current.at(-1);
                s.reference={...m};s.window=empty();s.regressions=0;
                s.phase='kept';s.reason='同类任务通过率提高，或持平且错误、重复或开销减少';s.misses={};s.version++;
              } else rollback(s,'三个可比样本没有改善，撤回试用');
            } else if (m.n>=3) {
              const next=(Object.keys(rules) as Rule[]).filter(k=>!s.current.includes(k) && k!==s.rejected && (s.misses[k]||0)>=2)
                .sort((a,b)=>s.misses[b]!-s.misses[a]!)[0];
              if (next && !s.regressions && rules[next].length<=100 && (next!=='run_command'||canRun)) {
                s.backup=s.current;s.current=[...s.current.slice(-1),next];s.version++;s.phase='trial';
                delete s.reference;delete s.window;delete s.regressions;
                s.reason=`${next} 在 ${s.misses[next]} 次同类任务出现低效或错误，试用一项修正`;s.streak=0;
                s.baseline=m;s.recent=empty();s.misses={};
              } else if (m.n>=12) {s.recent=empty();s.misses={};s.rejected=undefined;}
            }
            save(kind,s);
          });
          if (candidate && Object.hasOwn(rules,candidate)) propose(memoryRoot,candidate);
          if(!ctx.agentId)report();
        } catch { /* never lose a completed response to optional telemetry */ }
      }
    };
  } catch { return; }
}
