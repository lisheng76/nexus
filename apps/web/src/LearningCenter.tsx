import {useEffect,useRef,useState} from 'react';
import {api} from './api';
import LearningLibrary from './LearningLibrary';

type Agent={id:string;name:string;alias?:string;enabled:boolean};
type Mode='manual'|'auto';
type View={mode:Mode|'off';recent:number;threshold:number;minutes:number;pending:number;
  mcpNotes?:{name:string;note:string}[];
  batch?:{sessions:number;added:number};jobs:{id:string;topic:string;result?:{signal:string;changes?:string[]}}[];
  rules:{topic:string;hint:string;phase:string;version:number;canRestore:boolean}[]};
const names:Record<string,string>={edit:'连续修改',artifact:'文件交付',search:'信息核查',other:'任务纠错',candidate:'候选',trial:'试用',active:'生效',withdrawn:'已撤回',verified:'已验收',unknown:'缺少验收',gap:'未通过',failed:'复盘异常',geometry:'几何形状',runtime:'运行环境',labels:'图形标注',outputs:'交付清单',code:'编程与测试',writing:'写作与翻译',analysis:'数据分析',answer:'问答'};

export default function LearningCenter(){
  const [agents,setAgents]=useState<Agent[]>([]),[id,setId]=useState(''),[error,setError]=useState('');
  useEffect(()=>{
    void api<{agents:Agent[]}>('/api/v1/agents').then(res=>{
      const list=res.agents.filter(a=>a.enabled!==false);
      setAgents(list);setId(list.find(a=>a.id==='li')?.id||list[0]?.id||'');
      if(!list.length)setError('暂无可用智能体');
    }).catch(e=>setError(String(e)));
  },[]);
  return <section className="card">
    <div className="card-head"><h3>自主学习</h3>{agents.length>1&&<select aria-label="学习的智能体" value={id} onChange={e=>setId(e.target.value)}>
      {agents.map(a=><option key={a.id} value={a.id}>{a.alias||a.name}</option>)}
    </select>}</div>
    {error&&<div role="alert">{error}</div>}{id&&<Preferences key={id} id={id}/>}
  </section>;
}

function Preferences({id}:{id:string}){
  const path='/api/v1/agents/learning/'+encodeURIComponent(id);
  const [view,setView]=useState<View>(),[mode,setMode]=useState<Mode>('manual');
  const [recent,setRecent]=useState(''),[threshold,setThreshold]=useState('');
  const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
  const serial=useRef(0);
  async function refresh(change?:Record<string,unknown>){
    const version=++serial.current;
    if(change)setBusy(true);
    try{
      const next=await api<View>(path,change?{method:'PUT',body:JSON.stringify(change)}:undefined);
      if(version!==serial.current)return;
      setView(next);setError('');
      if(!view){setMode(next.mode==='auto'?'auto':'manual');setRecent(String(next.recent));setThreshold(String(next.threshold));}
      if(change)setMessage(next.batch?`最近 ${next.batch.sessions} 个私有会话，${next.batch.added?`新增 ${next.batch.added} 项任务`:'没有新任务需要学习'}`:'已保存');
    }catch(e){if(version===serial.current)setError(String(e));}
    finally{if(change)setBusy(false);}
  }
  useEffect(()=>{void refresh();return ()=>{serial.current++;};},[]);
  useEffect(()=>{
    if(!view?.pending||busy||error)return;
    const timer=setTimeout(()=>void refresh(),2000);return ()=>clearTimeout(timer);
  },[view,busy,error]);
  const prefs={mode,recent:Number(recent),threshold:Number(threshold)};
  const dirty=view&&(mode!==view.mode||prefs.recent!==view.recent||prefs.threshold!==view.threshold);
  return <div className="stack">
    {error&&<div role="alert">{error} <button type="button" onClick={()=>void refresh()}>重试</button></div>}
    {view&&<><form className="form grid2" onSubmit={e=>{
      e.preventDefault();const run=(e.nativeEvent as SubmitEvent).submitter?.getAttribute('value')==='run';
      void refresh({...prefs,run});
    }}>
      <label>学习模式<select value={mode} disabled={busy} onChange={e=>{setMessage('');setMode(e.target.value as Mode);if(e.target.value==='auto')setRecent(String(view.recent));}}>
        <option value="manual">手动</option><option value="auto">自动</option>
      </select></label>
      {mode==='manual'&&<label>最近会话数<input type="number" min={1} max={50} required disabled={busy} value={recent} onChange={e=>{setMessage('');setRecent(e.target.value);}}/></label>}
      <label>重复多少次后沉淀为技能<input type="number" min={1} max={100} required disabled={busy} value={threshold} onChange={e=>{setMessage('');setThreshold(e.target.value);}}/></label>
      <div className="form-actions">
        {mode==='manual'&&<button className="primary" value="run" disabled={busy||view.pending>0}>开始学习</button>}
        {dirty&&<button value="save" disabled={busy}>保存设置</button>}
      </div>
    </form>
    <small className="muted">{view.mode==='off'?'原设置已关闭，保存或开始学习后启用。':mode==='auto'?`每 ${view.minutes%1440===0?view.minutes/1440+' 天':view.minutes+' 分钟'} 自动学习新增私聊，忙时顺延。`:'只学习已结束的私聊任务，自动跳过已学习内容。'}仅统计通过验收的相同请求和操作步骤。</small>
    <div role="status">{message}{view.pending>0?` 待处理 ${view.pending} 项`:message.includes('新增')?' · 已完成':''}</div>
    <details><summary>学习记录与恢复（{view.rules.length} 条经验）</summary>
      {view.mcpNotes?.map((m,i)=><p key={i}>MCP · {m.name}　{m.note}</p>)}
      {view.jobs.slice(0,10).map(j=><p key={j.id}>{names[j.topic]} · {j.result?names[j.result.signal]:'等待中'} {j.result?.changes?.join('、')}</p>)}
      {view.rules.map(r=><p key={r.topic}>{names[r.topic]} · {names[r.phase]}　{r.hint} {r.canRestore&&<button type="button" disabled={busy} onClick={()=>void refresh({restore:r.topic})}>恢复上一版</button>}</p>)}
      <LearningLibrary path={path} rules={view.rules} names={names}/>
    </details></>}
  </div>;
}
