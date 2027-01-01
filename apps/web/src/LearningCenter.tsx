import {useEffect,useState} from 'react';
import {api} from './api';
import LlmModelSelect from './LlmModelSelect';
type Budget={model:string;daily:number;online:boolean;maxCost:number;unitCost:number};

const names:Record<string,string>={edit:'追问修改',artifact:'文件交付',search:'检索',other:'综合',candidate:'候选',trial:'试用',active:'生效',withdrawn:'已回退',verified:'目标通过',unknown:'缺少独立验收',gap:'未通过',failed:'复盘异常'};
Object.assign(names,{geometry:'几何形状',runtime:'运行环境',labels:'图形标注',outputs:'交付清单'});
type Review={supported:boolean;mode:string;start:number;minutes:number;next:number;budget:Budget;usage?:{used:number;cost:number};
  rules:{topic:string;phase:string;wins:number;gaps:number;version:number;hint:string;canRestore:boolean}[];
  jobs:{id:string;manual:number;at:number;topic:string;ms:number;errors:number;tools:number;result?:{signal:string;level?:number;before?:string;after?:string;note?:string}}[]};
const localDate=(n:number)=>new Date(n-new Date(n).getTimezoneOffset()*60000).toISOString().slice(0,16);

export default function LearningCenter({id,providers}:{id:string;providers:any[]}){
  const [draft,setDraft]=useState<Budget>();
  const [mode,setMode]=useState('manual'),[start,setStart]=useState(''),[minutes,setMinutes]=useState(1440);
  const [data,setData]=useState<Review>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const path='/api/v1/agents/learning/'+encodeURIComponent(id);
  async function refresh(change?:object){
    setBusy(true);setError('');setNotice('');
    try{const next=await api<Review>(path,change?{method:'PUT',body:JSON.stringify(change)}:{});setData(next);setDraft(next.budget);setMode(next.mode);setStart(localDate(next.start||Date.now()+60000));setMinutes(next.minutes);}
    catch(e){setError(String(e));return;}finally{setBusy(false);}
    if(change)setNotice('已保存');
  }
  useEffect(()=>{void refresh();},[id]);
  return <section className="agent-personal-panel" aria-label="自主学习中心">
    <div className="actions"><strong>自主学习中心</strong><button type="button" disabled={busy} onClick={()=>void refresh()}>刷新</button></div>
    {error&&<p role="alert">{error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {data&&(!data.supported?<p>该适配器暂未接入任务证据。</p>:<>
      <fieldset disabled={busy} style={{display:'grid',gap:8}}><legend>agent-self-improvement</legend>
        <label>运行方式 <select value={mode} onChange={e=>setMode(e.target.value)}><option value="manual">手动 · 在回复下选择学习本次</option><option value="auto">定时 · 复盘启用后新增的任务</option><option value="off">关闭 · 停止复盘与经验引用</option></select></label>
        {mode==='auto'&&<><label>首次时间（本地） <input type="datetime-local" value={start} onChange={e=>setStart(e.target.value)}/></label>
        <label>每隔 <input type="number" min={1} max={43200} value={minutes} onChange={e=>setMinutes(Number(e.target.value))}/> 分钟</label>
        <small>每天 1440 分钟，每周 10080 分钟。前台任务或通话期间顺延。</small></>}
        <button type="button" disabled={!start||minutes<1||minutes>43200} onClick={()=>void refresh({mode,start:new Date(start).getTime(),minutes})}>保存运行方式</button>
        <small role="status">{data.next?'下一次 '+new Date(data.next).toLocaleString():data.mode==='manual'?'当前仅手动学习':'当前已关闭'}</small>
      </fieldset>
      <p className="muted small">仅当前账号和智能体 · 以 UTC 日计，今日预留 {data.usage?.used??0} 次 · 最近 {data.jobs.length} 项</p>
      {draft&&<details><summary>后台模型与预算</summary>
        <fieldset disabled={busy} style={{display:'grid',gap:8}}>
          <LlmModelSelect value={draft.model} providers={providers} onChange={model=>setDraft({...draft,model})} placeholder="沿用用户为此智能体指定的模型"/>
          {([['daily','每日请求上限（0 仅本地统计）'],['maxCost','每日预留上限（分，0 不限）'],['unitCost','每次预留（分）']] as const).map(([key,title])=><label key={key}>{title} <input type="number" min={0} value={draft[key]} onChange={e=>setDraft({...draft,[key]:Number(e.target.value)})}/></label>)}
          <label><input type="checkbox" checked={draft.online} onChange={e=>setDraft({...draft,online:e.target.checked})}/> 模型复盘失败案例时检索公开技术资料</label>
          <small>预留费用按填写的单价估算，实际账单由供应商决定。模型建议仅供查阅。</small>
          <button type="button" onClick={()=>void refresh({budget:draft})}>保存预算</button>
        </fieldset></details>}
      {data.rules.map(r=><div key={r.topic}><strong>{names[r.topic]} · {names[r.phase]} v{r.version}</strong>　缺项 {r.gaps} 次，试用通过 {r.wins} 次
        <p>{r.hint}</p>
        {['active','trial'].includes(r.phase)&&<div className="actions">{['memory','skill'].map(kind=><button type="button" key={kind} disabled={busy} onClick={()=>{if(confirm('复制到本人资源库，供本账号其他智能体使用？副本需在资源库单独管理。'))void refresh({topic:r.topic,publish:kind});}}>{kind==='memory'?'存为个人记忆':'存为个人技能'}</button>)}</div>}
        {r.canRestore&&<button type="button" disabled={busy} onClick={()=>void refresh({restore:r.topic})}>恢复上一版</button>}
        <button type="button" disabled={busy} onClick={()=>{if(confirm('删除这类经验和对应复盘记录？'))void refresh({remove:r.topic});}}>删除此类经验</button></div>)}
      <ol style={{maxHeight:'18rem',overflow:'auto'}}>{data.jobs.map(j=><li key={j.id}>{new Date(j.at).toLocaleString()} · {j.manual?'手动':'定时'} · {names[j.topic]} · {j.ms?(j.ms/1000).toFixed(2)+' 秒':'耗时未知'} · {j.tools} 次工具 · {j.errors} 错误 · {j.result?names[j.result.signal]:'排队中'} {j.result?.level!==undefined&&`L${j.result.level}`} {j.result?.after&&j.result.before!==j.result.after&&`→ ${names[j.result.after]}`}{j.result?.note&&<p>{j.result.note}</p>}</li>)}</ol>
    </>)}
  </section>;
}
