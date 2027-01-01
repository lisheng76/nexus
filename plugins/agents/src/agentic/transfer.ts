import type {Trace} from './adaptation.js';
import {device} from './experience.js';
import {outputGoal} from './delivery.js';

// Learn transitions between observed states, independent of the wording or application.
// No historical arguments, filenames, source text or commands are used for planning.
type Event={state:string;action:string;verified:boolean;failed:boolean;offered?:string};
export type Transfer={device:string;events:Event[];goal?:string};
type Row={kind:string;outcome:string;tools:string;rounds:number;calls:number;ms:number};
type Stats={n:number;done:number;proof:number;losses:number;calls:number;rounds:number;ms:number};
const excluded=new Set(['skill_save','skill_revise','memory_save','memory_update','delegate']);
const empty=():Stats=>({n:0,done:0,proof:0,losses:0,calls:0,rounds:0,ms:0});

export function transfer(history:()=>Row[],allowed:Set<string>,kind:string,request:string,trace:Trace){
  const valid=(action:string)=>action.split('+').every(t=>allowed.has(t)&&!excluded.has(t));
  const scores=new Map<string,Map<string,Stats>>();
  const goal=outputGoal(request);
  const events:Event[]=[];
  const repairs=new Map<Trace['steps'][number],{state:string;start:number;event:number}>();
  trace.transfer={device,events,goal};
  const recent:string[]=[];
  let state=goal?'start/'+goal:'',offered='',offset=0;
  const seen=new Set<string>();
  function load(){
    for(const row of history().slice().reverse()){
      const past:Trace|undefined=JSON.parse(row.tools)._trace;
      if(past?.transfer?.device!==device || !['完成','未确认','上限','停滞'].includes(row.outcome))continue;
      const complete=row.outcome==='完成' && !past.partial && (!past.delivery||past.delivery.total===past.delivery.verified);
      const r=past.resources;
      if(row.kind===kind&&past.transfer.goal===goal&&r?.cycles){
        const slow=!complete&&row.ms>=30000;
        recent.push(!slow?'':r.cycles.repeated>=2?'重复证据':(r.toolBatchMs||0)>row.ms/2?'工具等待':(r.modelMs||0)>row.ms/2?'模型等待':'');
        if(recent.length>5)recent.shift();
      }
      const voted=new Set<string>();
      for(const e of past.transfer.events){
        if(!valid(e.action)||voted.has(e.state))continue;
        if(e.state.startsWith('start/')&&!/^(?:write_file|edit_file|run_command)$/.test(e.action))continue;
        if(row.kind!==kind && e.state.startsWith('gap/any/'))continue;
        voted.add(e.state);
        if(!scores.has(e.state))scores.set(e.state,new Map());
        const options=scores.get(e.state)!;
        const s=options.get(e.action)??empty();options.set(e.action,s);
        s.n++;s.done+=Number(complete&&!e.failed);s.proof+=Number(e.verified&&!e.failed);
        s.losses=e.failed||!complete?s.losses+1:0;
        s.calls+=row.calls;s.rounds+=row.rounds;s.ms+=row.ms;
      }
    }
  }
  let loaded=false;
  function suggest(){
    offered='';
    if(!state||seen.has(state)||seen.size>=8)return '';
    seen.add(state);
    if(!loaded){loaded=true;try{load();}catch{scores.clear();return '';}}
    const options=scores.get(state);if(!options)return '';
    const ranked=[...options].filter(([,s])=>s.losses<2 && s.proof>0 && (s.n<3||s.done*2>s.n))
      .sort(([,a],[,b])=>(b.done+1)/(b.n+2)-(a.done+1)/(a.n+2)||b.proof/b.n-a.proof/a.n||a.rounds/a.n-b.rounds/b.n||a.calls/a.n-b.calls/b.n||a.ms/a.n-b.ms/b.n);
    if(!ranked.length)return '';
    const [next,s]=ranked[0];offered=next;
    const label=s.proof>=3 && s.done>=3?'多次验证':'候选';
    trace.recommendations.push(`${label} ${next}（有验证 ${s.proof}/${s.n}，完成 ${s.done}/${s.n}）`);
    return `[个人步骤${label}] 相似执行条件下，下一步 ${next}，${s.done}/${s.n} 次完成。仅在仍有缺口且已授权时参考，重新确定参数，独立验证，勿重放操作。`;
  }
  return {
    start(){
      if(!loaded){loaded=true;try{load();}catch{scores.clear();recent.length=0;}}
      const route=suggest();
      if(recent.length<3||!recent.slice(-2).some(Boolean))return route;
      const issue=recent.find(v=>v&&recent.filter(x=>x===v).length>recent.length/2);
      if(!issue)return route;
      trace.recommendations.push('耗时复核 '+issue);
      const advice=issue==='重复证据'?'复用已核实结果，同一检查无新信息就换方法。':issue==='工具等待'?'先小范围验证慢操作的可行性，分批保存中间结果，独立读取并发执行。':'将已知且无依赖的检查合并到同一轮，减少往返。';
      return [route,`[同类任务耗时复盘] ${issue}。${advice}`].filter(Boolean).join('\n');
    },
    prepared(){offset=trace.steps.length;},
    // An edit by itself is not proof. Credit a single intervening step only
    // after the original failed target passes the same command check.
    repaired(step:Trace['steps'][number],via:string){
      const gap=repairs.get(step);repairs.delete(step);
      if(!gap || via!=='run_command' || trace.steps.length!==gap.start+2)return;
      const [change,check]=trace.steps.slice(gap.start);
      if(!change || change.failed || !['edit_file','write_file'].includes(change.tool) ||
         check.tool!==via || check.failed || check.round<change.round)return;
      const event=events[gap.event];
      if(event?.state===gap.state && event.action===change.tool && !event.failed)event.verified=true;
    },
    batch(pending:boolean,progress:boolean,proof:boolean){
      const steps=trace.steps.slice(offset);offset=trace.steps.length;
      const action=steps.map(s=>s.tool).sort().join('+');
      if(!steps.length||steps.length>4||!valid(action)){state='';offered='';return '';}
      const failed=steps.some(s=>s.failed)||!progress;
      if((state||proof) && events.length<24)events.push({state:state||'local/'+kind,action,failed,verified:proof&&!failed,offered:offered||undefined});
      const failure=steps.find(s=>s.failed);
      const context=goal||'any';
      state=failure ? (steps.length===1 && failure.cause && failure.cause!=='权限'?`fault/${context}/${action}/${failure.cause}`:'')
        :pending && progress?`gap/${context}/${action}`:'';
      if(state && failure?.tool==='run_command')repairs.set(failure,{state,start:offset,event:events.length});
      return suggest();
    },
    // A starting step is not a reusable route until the requested files were delivered.
    finish(done:boolean){
      if(goal && events[0]?.state==='start/'+goal){
        const first=events[0];
        const prepared=/^(write_file|edit_file)$/.test(first.action)&&events[1]?.action==='run_command'&&events[1].verified;
        first.verified=!!(done && !first.failed && trace.delivery && trace.delivery.total===trace.delivery.verified && !trace.partial && (first.verified||prepared));
      }
    }
  };
}
