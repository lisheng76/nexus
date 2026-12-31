import type {SearchTrace} from './web-search.js';
import {classify} from './tool-memory.js';
import {device} from './experience.js';

// Records contain only tool identifiers normalized by personalPolicy and numeric outcomes.
type Step={tool:string;failed:boolean;ms:number;round:number;cause?:string;repairedBy?:string};
type Attempt=SearchTrace & {turn:number};
type QueryShape='original'|'compact';
export type Trace={steps:Step[];sources:Attempt[];recommendations:string[];online?:{repairs:number;changes:number};partial?:boolean;modelFirst?:boolean;queries?:{family:string;turn:number;shape:QueryShape}[];delivery?:{total:number;verified:number;recovered:number};transfer?:import('./transfer.js').Transfer};
type Sample={outcome:string;tools:string};
type Score={n:number;ok:number;ms:number;streak:number;calls:number};
function sample(table:Map<string,Score>,key:string,ok:boolean,ms:number,calls=1){
  const s=table.get(key)??{n:0,ok:0,ms:0,streak:0,calls:0};
  s.n++;s.ok+=Number(ok);s.ms+=ms;s.calls+=calls;s.streak=ok?0:s.streak+1;
  table.set(key,s);
}
function best(table:Map<string,Score>){
  return [...table].filter(([,s])=>s.n>=3 && s.ok>s.n/2 && s.streak<2)
    .sort(([,a],[,b])=>b.ok/b.n-a.ok/a.n||a.calls/a.n-b.calls/b.n||a.ms/a.n-b.ms/b.n).map(([k])=>k);
}

// Each independent task votes once per option. A later recovery must also lead to a completed run.
export function adaptation(rows:Sample[],allowed:Set<string>){
  const sources=new Map<string,Score>(),recovery=new Map<string,Map<string,Score>>();
  const fallback=new Map<string,Score>();
  const modes=new Map<string,Score>();
  const queries=new Map<string,Map<string,Score>>();
  const paths=new Map<string,Map<string,Score>>();
  const pitfalls=new Map<string,number>();
  const repairs=new Map<string,Map<string,Score>>();
  const coverage:boolean[]=[];
  for(const row of rows.slice().reverse()){
    if(!['完成','未确认','停滞','上限'].includes(row.outcome))continue;
    const trace:Trace|undefined=JSON.parse(row.tools)._trace;
    if(!trace)continue;
    const covered=!trace.delivery || trace.delivery.verified===trace.delivery.total;
    const done=row.outcome==='完成' && !trace.partial && covered;
    if(trace.delivery && trace.delivery.total>1)coverage.push(covered);
    // Compare only runs with the same observed prefix. Concurrent calls form one unordered batch.
    const batches=new Map<number,string[]>();
    for(const step of trace.steps){
      if(!batches.has(step.round))batches.set(step.round,[]);
      batches.get(step.round)!.push(step.tool);
    }
    const path=[...batches.values()].map(batch=>batch.sort().join('+'));
    for(let i=1;i<Math.min(path.length,5);i++){
      const prefix=path.slice(0,i).join(' → '),next=path[i];
      if(!path.slice(0,i+1).every(batch=>batch.split('+').every(t=>allowed.has(t))))break;
      if(!paths.has(prefix))paths.set(prefix,new Map());
      sample(paths.get(prefix)!,next,done,trace.steps.reduce((sum,s)=>sum+s.ms,0),trace.steps.length);
    }
    const bySource=new Map<string,Attempt[]>();
    const unavailable=new Set(trace.sources.filter(e=>e.source==='Exa'&&['skipped','limited','offline'].includes(e.status)).map(e=>e.turn));
    for(const e of trace.sources){
      if(e.status==='skipped'||e.status==='limited'||e.status==='offline')continue;
      if(!bySource.has(e.source))bySource.set(e.source,[]);
      bySource.get(e.source)!.push(e);
    }
    for(const [source,events] of bySource){
      sample(sources,source,done && events.some(e=>e.status==='hit'),events.reduce((sum,e)=>sum+e.ms,0));
      const backup=events.filter(e=>unavailable.has(e.turn));
      if(backup.length && (!trace.transfer||trace.transfer.device===device)){
        sample(fallback,source,done&&backup.some(e=>e.status==='hit'),backup.reduce((sum,e)=>sum+e.ms,0));
      }
    }
    const actual=trace.sources.filter(e=>e.status==='hit'||e.status==='weak');
    if(trace.transfer?.device===device)for(const {family,turn,shape} of trace.queries||[]){
      const attempts=actual.filter(e=>e.turn===turn);
      if(!attempts.length)continue;
      if(!queries.has(family))queries.set(family,new Map());
      sample(queries.get(family)!,shape,done&&attempts.some(e=>e.status==='hit'),attempts.reduce((sum,e)=>sum+e.ms,0),attempts.length);
    }
    if(actual.length){
      const hit=actual.find(e=>e.status==='hit');
      sample(modes,trace.modelFirst?'model':'default',done && !!hit,actual.reduce((s,e)=>s+e.ms,0),actual.length);
      sample(modes,'first',done && hit?.turn===0,0);
    }
    const voted=new Set<string>();
    for(const step of trace.steps){
      const key=step.tool+'/'+step.cause;
      if(!step.failed || !step.cause || !allowed.has(step.tool) || voted.has(key))continue;
      voted.add(key);
      pitfalls.set(key,(pitfalls.get(key)||0)+1);
      if(step.repairedBy && allowed.has(step.repairedBy)){
        if(!repairs.has(key))repairs.set(key,new Map());
          sample(repairs.get(key)!,step.repairedBy,step.tool!=='web_search'||done,step.ms);
      }else if(repairs.has(key)){
        for(const option of repairs.get(key)!.keys())sample(repairs.get(key)!,option,false,step.ms);
      }
      const next=trace.steps.find(e=>e.round>step.round);
      if(!next || batches.get(step.round)?.length!==1 || batches.get(next.round)?.length!==1 || !allowed.has(next.tool))continue;
      if(!recovery.has(key))recovery.set(key,new Map());
      sample(recovery.get(key)!,next.tool,done&&!next.failed,next.ms);
    }
  }
  const trace:Trace={steps:[],sources:[],recommendations:[]};
  const candidates=[...fallback].filter(([,s])=>s.ok && !s.streak && s.n<3).sort(([,a],[,b])=>b.ok-a.ok||a.ms/a.n-b.ms/b.n).map(([k])=>k);
  const order=[...new Set([...best(fallback),...best(sources),...candidates])].filter(name=>name!=='Exa' && (fallback.get(name)?.streak||0)<2);
  const weak=[...sources].filter(([name,s])=>name!=='Exa' && (s.streak>=3||(fallback.get(name)?.streak||0)>=2)).map(([name])=>name);
  const first=modes.get('first'),trial=modes.get('model');
  const comparable=new Map([...modes].filter(([k])=>k!=='first'));
  const preferModel=trial && (trial.n>=3 || trial.streak>=2) ? best(comparable)[0]==='model' :
    !!trial || !!(first && first.n>=3 && first.ok*2<first.n);
  const repair=(key:string)=>{
    const options=repairs.get(key);if(!options)return '';
    const next=best(options)[0]||[...options].find(([,s])=>s.n<3 && !s.streak)?.[0];
    if(!next)return '';
    const s=options.get(next)!;
    return `${s.n<3?'候选':'已多次验证'}：${key} 后由 ${next} 在同一目标通过局部校验 ${s.ok}/${s.n}。仅限相同目标，先核对权限和当前状态。`;
  };
  const lessons=[...pitfalls].filter(([key,n])=>n>=2||repair(key)).sort((a,b)=>b[1]-a[1]).slice(0,3).map(([key,n])=>{
    if(repair(key))return repair(key);
    const options=recovery.get(key);
    const next=options && best(options)[0];
    return `${key} 在 ${n} 个任务出现`+(next?`，之后使用 ${next} 的任务有 ${options!.get(next)!.ok}/${options!.get(next)!.n} 完成`:'，暂无稳定恢复方法');
  });
  const recent=coverage.slice(-5);
  const earlyReview=recent.length>=3 && recent.filter(ok=>!ok).length>recent.length/2 && !recent.slice(-2).every(Boolean);
  if(earlyReview)lessons.unshift(`近期 ${recent.length} 次多项交付中 ${recent.filter(ok=>!ok).length} 次有缺项。优先检查缺项，避免反复处理已有结果。`);
  return {
    trace,order,preferModel,lessons,earlyReview,
    compactFirst(family:string){
      const scores=queries.get(family),compact=scores?.get('compact'),original=scores?.get('original');
      if(!compact||!original||compact.streak>=2||!compact.ok)return false;
      return compact.n<3 ? !compact.streak&&original.streak>0 : best(scores!)[0]==='compact';
    },
    recordQuery(family:string,turn:number,shape:QueryShape){(trace.queries??=[]).push({family,turn,shape});},
    continuation(){
      if(!trace.steps.length || trace.steps.some(s=>s.failed))return '';
      const rounds=[...new Set(trace.steps.map(s=>s.round))];
      const prefix=rounds.map(r=>trace.steps.filter(s=>s.round===r).map(s=>s.tool).sort().join('+')).join(' → ');
      const options=paths.get(prefix);if(!options || options.size<2)return '';
      const next=best(options)[0];if(!next)return '';
      const s=options.get(next)!;
      const suggestion=`${prefix} → ${next}`;
      trace.recommendations.push(suggestion);
      return `同类轨迹 ${suggestion} 后有 ${s.ok}/${s.n} 次任务完成。仅在仍有未满足要求且用户已授权时参考，不要为了沿用路径增加步骤。`;
    },
    advice(tool:string,output:string){
      const key=tool+'/'+classify(tool,output),local=repair(key);
      if(local){trace.recommendations.push(local);return local;}
      const choices=recovery.get(key);if(!choices)return '';
      const next=best(choices)[0];if(!next)return '';
      const s=choices.get(next)!;
      trace.recommendations.push(`${tool} → ${next}`);
      return `同类任务在 ${tool} 失败后，${s.ok}/${s.n} 次改用${next===tool?'修正参数后的同一工具':next}并完成。仅供参考，先确认适用性与权限，勿重放有副作用的操作。`;
    },
    search(turn:number){
      const recent=new Map(trace.sources.filter(e=>e.source!=='Exa'&&e.status!=='skipped').map(e=>[e.source,e.status]));
      const local=[...recent].filter(([,status])=>status==='hit').map(([name])=>name);
      const demoted=[...recent].filter(([,status])=>status!=='hit').map(([name])=>name);
      return {order:[...new Set([...local,...order])],weak:[...new Set([...weak,...demoted])].filter(name=>!local.includes(name)),record(event:SearchTrace){
      if(trace.sources.length<60)trace.sources.push({...event,turn});
    }};},
    observe(tool:string,failed:boolean,ms:number,round:number,output:string){
      if(trace.steps.length<80)trace.steps.push({tool,failed,ms,round,cause:failed?classify(tool,output):undefined});
    }
  };
}
