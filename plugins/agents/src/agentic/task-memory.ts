import type {AgenticContext} from './builtin-tools.js';
import type {Trace} from './adaptation.js';
import {device} from './experience.js';
import {outputGoal} from './delivery.js';
import {searchCoverage} from './search-coverage.js';
import {factChecklist} from './fact-checklist.js';

// Procedural memory contains only closed vocabulary and counts. Never store
// exception strings, user questions, script bodies, URLs or model instructions.
const rules={
  imports:'先用目标解释器核对模块实际位置、导出符号和版本，再运行完整脚本。',
  collision:'先检查输出是否已存在，保护旧文件，保持生成参数和验收路径一致。',
  options:'先以最小输入核对命令选项、参数顺序和结束空行。',
  syntax:'执行前检查脚本语法。报错先局部修正定位行，再复测原目标。',
  types:'先验证一个输入样本的类型、字段和维度，再处理全部数据。',
  artifact:'用原生成命令登记最终文件，先检查本次变更及结构，避免重复生成。',
  search:'保留对象和日期，首查带上此前缺失的条件，只有缺项才换关键词补查。',
};
type Rule=keyof typeof rules;
type Row={rule:Rule;failures:number;verified:number;losses:number;clean:number};
const keyFor=(output:string):Rule|undefined=>{
  if(/ImportError: cannot import name|ModuleNotFoundError|AttributeError/.test(output))return 'imports';
  if(/choose a fresh output stem|output (?:file )?already exists|assert not .*\.exists\(\)/i.test(output))return 'collision';
  if(/未知命令|unknown command|需要二维角点|指定下一点或/i.test(output))return 'options';
  if(/SyntaxError|IndentationError|ParserError/.test(output))return 'syntax';
  if(/TypeError|ValueError|IndexError/.test(output))return 'types';
  if(/产物校验失败/.test(output))return 'artifact';
};
const label=(r:Row)=>`${r.verified?'已验证恢复 '+r.verified+' 次':'易错点，尚无验证修复'}（遇到 ${r.failures} 次）${rules[r.rule]}`;
export function taskMemory(db:NonNullable<AgenticContext['db']>,owner:string,kind:string,request:string,canRun:boolean){
  db.run(`CREATE TABLE IF NOT EXISTS li_task_memory(owner TEXT,device TEXT,kind TEXT,goal TEXT,rule TEXT,
    failures INTEGER,verified INTEGER,losses INTEGER,clean INTEGER,updated INTEGER,PRIMARY KEY(owner,device,kind,goal,rule))`);
  db.run(`CREATE TRIGGER IF NOT EXISTS li_task_memory_forget AFTER DELETE ON li_personal_policy BEGIN
    DELETE FROM li_task_memory WHERE owner=OLD.owner AND kind=OLD.kind; END`);
  if(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'"))db.run(`CREATE TRIGGER IF NOT EXISTS li_task_memory_delete_user AFTER DELETE ON users BEGIN DELETE FROM li_task_memory WHERE owner=OLD.id; END`);
  const family=factChecklist(request)?'directory':searchCoverage(request)?.family;
  const app=canRun&&request.match(/\b(?:autocad|qgis|blender|python|node|matlab|comsol|gdal|flac2d|flac3d|powershell)\b/i)?.[0].toLowerCase();
  const goal=/不(?:要|用|使用|记录|保存).{0,6}记忆|禁止.{0,6}记忆|忽略记忆|禁用记忆/.test(request)?'':family||[app,outputGoal(request)].filter(Boolean).join('/');
  const pending=new Map<Rule,Set<Trace['steps'][number]>>();
  const scope=[owner,device,kind,goal];
  const since=()=>Date.now()-90*86400000;
  const active=goal?db.all<Row>(`SELECT * FROM li_task_memory WHERE owner=? AND device=? AND kind=? AND goal=? AND updated>=? AND clean<3 AND (losses<2 OR verified=0) ORDER BY verified DESC,updated DESC LIMIT 2`,...scope,since()).filter(r=>Object.hasOwn(rules,r.rule)&& (canRun||r.rule==='search')):[];
  return {
    prompt:active.length?'[相似任务记忆，仅供核对] '+active.map(label).join(' '):'',
    observe(step:Trace['steps'][number],output:string){
      if(!goal||!step.failed)return;
      const rule=step.tool==='run_command'&&canRun?keyFor(output):step.tool==='web_search'&&family&&step.cause==='检索'?'search':undefined;
      if(!rule)return;
      if(!pending.has(rule))pending.set(rule,new Set());
      pending.get(rule)!.add(step);
    },
    finish(trace:Trace,done:boolean){
      if(!goal)return;
      const searched=trace.recoveries?.filter(r=>r.family===family)||[];
      if(searched.some(r=>!r.ok)&&!pending.has('search'))pending.set('search',new Set());
      const checked=done&&!trace.partial&&(family?searched.some(r=>r.ok):!!trace.delivery&&trace.delivery.verified===trace.delivery.total&&trace.steps.some(s=>s.tool==='run_command'&&!s.failed));
      for(const [rule,steps] of pending){
        const verified=Number(checked&&(rule==='search'?searched.some(r=>r.ok&&r.turn>0):[...steps].every(s=>s.repairedBy&&(s.repairRound??0)>s.round)));
        db.run(`INSERT INTO li_task_memory VALUES(?,?,?,?,?,1,?,?,0,?) ON CONFLICT(owner,device,kind,goal,rule) DO UPDATE SET
          failures=failures+1,verified=verified+excluded.verified,losses=CASE WHEN excluded.verified=1 THEN 0 ELSE losses+1 END,clean=0,updated=excluded.updated`,...scope,rule,verified,1-verified,Date.now());
      }
      if(checked)for(const row of active)if(!pending.has(row.rule))db.run('UPDATE li_task_memory SET clean=clean+1 WHERE owner=? AND device=? AND kind=? AND goal=? AND rule=?',...scope,row.rule);
      if(pending.size)db.run('DELETE FROM li_task_memory WHERE owner=? AND updated<?',owner,since());
    },
    forget(target:string){db.run('DELETE FROM li_task_memory WHERE owner=? AND kind=?',owner,target);},
    report(){return db.all<Row&{goal:string;kind:string}>('SELECT * FROM li_task_memory WHERE owner=? AND device=? AND updated>=? ORDER BY updated DESC LIMIT 20',owner,device,since()).filter(r=>Object.hasOwn(rules,r.rule)).map(r=>`- ${r.kind} · ${r.goal} · ${r.clean>=3||r.verified&&r.losses>=2?'已暂停':'使用中'} · ${label(r)}`);}
  };
}
