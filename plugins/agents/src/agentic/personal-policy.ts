import type { AgenticContext } from './builtin-tools.js';
import { join } from 'node:path';
import { lstatSync,readFileSync,writeFileSync,renameSync,rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

// Learn only from enumerated tool outcomes. Stored text and model output can
// never introduce instructions, change permissions, or redefine evaluation.
const rules = {
  edit_file:'编辑前读取目标片段，选唯一匹配，保存后核对改动。',
  write_file:'先确认输出目录与文件名，写入后读回一次关键内容。',
  read_file:'先用 list_dir 确认相对路径，再分段读取。',
  grep:'先确定检索目录，优先用短的字面关键词定位文件。',
  run_command:'先核对脚本、依赖与工作目录，再运行最小验证命令。',
  web_search:'使用明确的主题与来源关键词，优先核对原始链接。',
  skill_load:'优先使用推荐的准确技能 ID，读取后核对适用条件。',
} as const;
type Rule=keyof typeof rules;
type Metrics={n:number; ok:number; calls:number; ms:number; cost:number};
const empty=():Metrics=>({n:0,ok:0,calls:0,ms:0,cost:0});
type State={version:number; current:Rule[]; backup:Rule[]; phase:'collect'|'trial'|'kept'; baseline:Metrics;
  recent:Metrics; misses:Partial<Record<Rule,number>>; streak:number; reason:string; rejected?:Rule};
const fresh=():State=>({version:0,current:[],backup:[],phase:'collect',baseline:empty(),recent:empty(),misses:{},streak:0,reason:'收集基线'});
function better(a:Metrics,b:Metrics) {
  if (a.ok*b.n!==b.ok*a.n) return a.ok*b.n>b.ok*a.n;
  if (a.calls*b.n!==b.calls*a.n) return a.calls*b.n<b.calls*a.n;
  return a.ms*b.n<b.ms*a.n*0.9 && a.cost*b.n<=b.cost*a.n;
}
export const category=(q:string)=>/搜索|联网|查询资料|检索|search\b/i.test(q)?'检索':/测试|调试|运行|命令|执行|test\b|run\b/i.test(q)?'执行':/编辑|修改|写入|生成|保存|创建|edit\b|write\b/i.test(q)?'编辑':'读取';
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

export function personalPolicy(ctx:AgenticContext,request:string) {
  const {db,userId,memoryRoot}=ctx;
  if (!db || !userId || !memoryRoot || ctx.shared || ctx.childMode || !db.transaction) return;
  const started=Date.now(), kind=category(request);
  const file=join(memoryRoot,'li-rsi.md');
  const marker='<!-- li-rsi:v1 -->';
  function report(){
    const st=lstatSync(file,{throwIfNoEntry:false});
    if (st && (!st.isFile() || st.nlink!==1 || st.size>64000 || !readFileSync(file,'utf8').startsWith(marker))) return;
    const rows=db!.all<{kind:string;state:string}>('SELECT kind,state FROM li_personal_policy WHERE owner=? ORDER BY kind',userId);
    const lines=[marker,'# li 个人策略','','发送“回退个人策略 编辑”等指令可撤回。li-review-*.patch 只供人工审核，未自动应用。',''];
    for (const row of rows) {
      const s:State=JSON.parse(row.state);
      lines.push(`## ${row.kind} · v${s.version} · ${{collect:'收集',trial:'试用',kept:'保留'}[s.phase]}`,s.reason,
        `基线 ${s.baseline.ok}/${s.baseline.n}，近期 ${s.recent.ok}/${s.recent.n}，连续失败 ${s.streak}。`,
        ...s.current.map(k=>`- ${rules[k]}`),`上个稳定版本的规则：${s.backup.join('、')||'默认'}`,'');
    }
    const tmp=file+'.'+randomUUID();
    try {writeFileSync(tmp,lines.join('\n'),{flag:'wx',mode:0o600});renameSync(tmp,file);} finally {rmSync(tmp,{force:true});}
  }
  try {
    db.run('CREATE TABLE IF NOT EXISTS li_personal_policy(owner TEXT,kind TEXT,state TEXT NOT NULL,PRIMARY KEY(owner,kind))');
    const read=(k:string):State=>JSON.parse(db.get<{state:string}>('SELECT state FROM li_personal_policy WHERE owner=? AND kind=?',userId,k)?.state||'null') || fresh();
    const save=(k:string,s:State)=>db.run('INSERT OR REPLACE INTO li_personal_policy VALUES(?,?,?)',userId,k,JSON.stringify(s));
    function rollback(s:State,reason:string){
      const rejected=s.current.at(-1);
      Object.assign(s,{...fresh(),version:s.version+1,current:s.backup,backup:s.backup.slice(0,-1),rejected,reason});
    }
    function correct(q:string){
      if (!correction(q)) return;
      try {
        const target=['检索','执行','编辑','读取'].find(k=>q.includes(k)) || kind;
        const s=read(target);
        if (s.current.length) {rollback(s,'用户明确撤回');save(target,s);report();}
      } catch { /* optional user report */ }
    }
    correct(request);
    const initial=read(kind);
    const active=initial.current.filter(k=>Object.hasOwn(rules,k) && (k!=='run_command'||ctx.userRole==='superadmin'));
    const failed=new Set<Rule>();
    let calls=0,cost=0,ignore=correction(request),finished=false;
    const unresolved=new Set<string>();
    return {
      prompt:active.length?'[个人工具策略 · '+kind+'] '+active.map(k=>rules[k]).join(' '):'',correct,
      observe(name:string,error:boolean,output:string,target='') {
        if (!Object.hasOwn(rules,name)) return;
        if (error && /限流|timeout|超时|ECONN|HTTP (429|5\d\d)|已中止/i.test(output)) {ignore=true;return;}
        calls++;cost+=output.length;
        if (error){ failed.add(name as Rule);unresolved.add(name+target); }
        else unresolved.delete(name+target);
      },
      finish(stalled:boolean){
        if (ignore || finished || !calls) return;
        finished=true;
        try {
          let candidate:Rule|undefined;
          db.transaction!(()=>{
            const s=read(kind);
            if (initial.version!==s.version) return;
            if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='li_skill_trials'") &&
                db.get('SELECT 1 FROM li_skill_trials WHERE owner=? AND kind=? AND kept=0',userId,kind)) return;
            const success=!stalled && !unresolved.size;
            const m=s.recent;
            m.n++;m.ok+=Number(success);m.calls+=calls;m.ms+=Date.now()-started;m.cost+=cost;
            s.streak=success?0:s.streak+1;
            for (const k of failed) s.misses[k]=(s.misses[k]||0)+1;
            if (s.current.length && s.streak>=2) rollback(s,'连续两次未通过，恢复前一版');
            else if (m.n>=3 && s.phase==='trial') {
              if (better(m,s.baseline)) {
                candidate=s.current.at(-1);
                s.phase='kept';s.reason='同类任务通过率提高，或持平且开销降低';s.misses={};s.version++;
              } else rollback(s,'三个可比样本没有改善，撤回试用');
            } else if (m.n>=3) {
              const next=(Object.keys(rules) as Rule[]).filter(k=>!s.current.includes(k) && k!==s.rejected && (s.misses[k]||0)>=2)
                .sort((a,b)=>s.misses[b]!-s.misses[a]!)[0];
              if (next && rules[next].length<=100 && (next!=='run_command'||ctx.userRole==='superadmin')) {
                s.backup=s.current;s.current=[...s.current.slice(-1),next];s.version++;s.phase='trial';
                s.reason=`${next} 在 ${s.misses[next]} 次同类任务发生错误，试用一项修正`;s.streak=0;
                s.baseline=m;s.recent=empty();s.misses={};
              } else if (m.n>=12) {s.recent=empty();s.misses={};s.rejected=undefined;}
            }
            save(kind,s);
          });
          if (candidate && Object.hasOwn(rules,candidate)) propose(memoryRoot,candidate);
          report();
        } catch { /* never lose a completed response to optional telemetry */ }
      }
    };
  } catch { return; }
}
