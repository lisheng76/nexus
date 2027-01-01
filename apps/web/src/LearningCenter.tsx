import {useEffect,useRef,useState} from 'react';
import {api} from './api';
import LearningLibrary from './LearningLibrary';

type Agent={id:string;name:string;alias?:string;enabled:boolean};
type Mode='manual'|'auto';
type Stats={n:number;timed:number;ms:number|null;tools:number|null;passed:number;failed:number;unknown:number};
type Pair={before:Stats;after:Stats};
type Comparison=Pair&{overall?:Stats;tasks?:{topic:string;ms:number|null;tools:number;used:number|null;status:string}[];baseline:Stats;used:Stats;historical:Stats;pairs:(Pair&{topic:string})[]};
type View={mode:Mode|'off';recent:number;threshold:number;minutes:number;pending:number;
  comparison?:Comparison;scope?:number;
  mcpNotes?:{name:string;note:string}[];
  batch?:{sessions:number;added:number};jobs:{id:string;topic:string;result?:{signal:string;changes?:string[]}}[];
  rules:{topic:string;hint:string;phase:string;version:number;canRestore:boolean}[]};
const names:Record<string,string>={edit:'连续修改',artifact:'文件交付',search:'信息核查',other:'任务纠错',candidate:'候选',trial:'试用',active:'生效',withdrawn:'已撤回',verified:'已验收',unknown:'缺少验收',gap:'未通过',failed:'复盘异常',geometry:'几何形状',runtime:'运行环境',labels:'图形标注',outputs:'交付清单',code:'编程与测试',writing:'写作与翻译',analysis:'数据分析',answer:'问答'};

names.imagePdf='图片转 PDF';names.contourEdit='修改等高距';
function Scorecard({data,recent}:{data:Comparison;recent:number}){
  const paired=data.before.n>0;
  const a=paired?data.before:data.baseline,b=paired?data.after:data.used;
  const time=(s:{ms:number|null})=>s.ms==null?'无计时':s.ms<1000?`${Math.round(s.ms)} 毫秒`:`${(s.ms/1000).toFixed(2)} 秒`;
  const total=data.overall??data.historical;
  const calls=(s:Stats)=>s.tools==null?'—':`${+s.tools.toFixed(2)} 次`;
  const done=(s:Stats)=>s.n?`${s.passed}/${s.n} 已验收`:'—';
  const delta=(x:number|null,y:number|null)=>!paired||x==null||y==null||!x?'':`（${y>x?'+':''}${((y/x-1)*100).toFixed(1)}%）`;
  return <section className="stack" aria-label="手动复盘考核">
    <strong>近期实测 · {total.n} 项已结束任务</strong>
    {total.n>0?<>
      <table aria-label="复盘实测" style={{width:'100%',textAlign:'left',lineHeight:1.9,fontVariantNumeric:'tabular-nums'}}><tbody>
        <tr><th>平均完成时间</th><td>{time(total)}{total.timed<total.n&&`（${total.timed} 项有计时）`}</td></tr>
        <tr><th>平均工具调用</th><td>{calls(total)}（共 {Math.round((total.tools??0)*total.n)} 次）</td></tr>
        <tr><th>任务完成度</th><td>{total.unknown===total.n?'全部待验收':done(total)}</td></tr>
        <tr><th>失败 / 待验收</th><td>{total.failed} / {total.unknown}</td></tr>
      </tbody></table>
      {!!data.tasks?.length&&<details><summary>逐项实测（最近优先）</summary>{data.tasks.map((t,i)=><p key={i}>{i+1}. {names[t.topic]||t.topic} · {time(t)} · {t.tools} 次 · {t.status==='verified'?'已验收':t.status==='failed'?'失败':'待验收'} · {t.used==null?'经验使用情况未知':t.used?'已提供经验':'未提供经验'}</p>)}</details>}
    </>:<small>所选会话暂无已结束的任务，可增加最近会话数。</small>}
    <strong>学习前后对比 · {paired?`${a.n} 对相同请求`:'待配对'}</strong>
    <small className="muted">最近 {recent} 个私有会话，最多展示 200 项任务。{paired?'按请求原文一对一匹配，文件和运行环境可能不同。':'任务结束后即可查看。相同请求有学习前后两次记录时才计算变化。'}</small>
    {!paired&&[a,b].map((s,i)=>s.n>0&&<div key={i}><strong>{i?'学习后':'学习前'} · {s.n} 项</strong><div>{time(s)} · 平均调用 {calls(s)} · {done(s)}，待验收 {s.unknown} 项</div></div>)}
    {!paired&&<small>未提供经验 {a.n} 项 · 已提供经验 {b.n} 项 · 使用情况未知 {data.historical.n} 项</small>}
    {paired&&<><div style={{overflowX:'auto'}}><table style={{width:'100%',textAlign:'left',lineHeight:1.9,fontVariantNumeric:'tabular-nums'}}>
      <thead><tr><th>考核指标</th><th>学习前 · {a.n} 项</th><th>学习后 · {b.n} 项</th></tr></thead>
      <tbody><tr><th>平均完成时间</th><td>{time(a)}</td><td>{time(b)}{delta(a.ms,b.ms)}</td></tr>
      <tr><th>平均工具调用</th><td>{calls(a)}</td><td>{calls(b)}{delta(a.tools,b.tools)}</td></tr>
      <tr><th>任务完成度</th><td>{done(a)}</td><td>{done(b)}</td></tr>
      <tr><th>失败 / 待验收</th><td>{a.failed} / {a.unknown}</td><td>{b.failed} / {b.unknown}</td></tr></tbody>
    </table></div>
    <small className="muted">学习后指实际提供了个人经验或复用了方法。耗时含失败任务，计时样本 {a.timed} / {b.timed}。缺少验收不判为失败。复盘不会重跑命令。</small>
    </>}
    {paired&&<details><summary>逐项对比</summary>{data.pairs.map((p,i)=><p key={i}>{i+1}. {names[p.topic]||p.topic} · {time(p.before)} → {time(p.after)} · {calls(p.before)} → {calls(p.after)} · {[p.before,p.after].map(s=>s.passed?'已验收':s.failed?'失败':'待验收').join(' → ')}</p>)}</details>}
  </section>;
}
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
      const next=await api<View>(path+(!change&&recent&&mode==='manual'?'?recent='+encodeURIComponent(recent):''),change?{method:'PUT',body:JSON.stringify(change)}:undefined);
      if(version!==serial.current)return;
      setView(next);setError('');
      if(!view){setMode(next.mode==='auto'?'auto':'manual');setRecent(String(next.recent));setThreshold(String(next.threshold));}
      if(change)setMessage(next.batch?`最近 ${next.batch.sessions} 个私有会话，${next.batch.added?`新增 ${next.batch.added} 项任务`:'没有新任务需要学习'}`:'已保存');
    }catch(e){if(version===serial.current)setError(String(e));}
    finally{if(change)setBusy(false);}
  }
  useEffect(()=>{void refresh();return ()=>{serial.current++;};},[]);
  useEffect(()=>{
    if(!view||mode!=='manual'||busy||error||!Number.isInteger(+recent)||+recent<1||+recent>50||+recent===(view.scope??view.recent))return;
    const timer=setTimeout(()=>void refresh(),300);return ()=>clearTimeout(timer);
  },[recent,mode,view,busy,error]);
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
        {mode==='manual'&&<button className="primary" value="run" disabled={busy||view.pending>0}>手动复盘并学习</button>}
        {dirty&&<button value="save" disabled={busy}>保存设置</button>}
      </div>
    </form>
    <small className="muted">{view.mode==='off'?'原设置已关闭，保存或开始学习后启用。':mode==='auto'?`每 ${view.minutes%1440===0?view.minutes/1440+' 天':view.minutes+' 分钟'} 自动学习新增私聊，忙时顺延。`:'只学习已结束的私聊任务，自动跳过已学习内容。'}</small>
    <div role="status">{message}{view.pending>0?` 待处理 ${view.pending} 项`:message.includes('新增')?' · 已完成':''}</div>
    {view.comparison&&<Scorecard data={view.comparison} recent={view.scope??view.recent}/>}
    <details><summary>学习记录与恢复（{view.rules.length} 条经验）</summary>
      {view.mcpNotes?.map((m,i)=><p key={i}>MCP · {m.name}　{m.note}</p>)}
      {view.jobs.slice(0,10).map(j=><p key={j.id}>{names[j.topic]} · {j.result?names[j.result.signal]:'等待中'} {j.result?.changes?.join('、')}</p>)}
      {view.rules.map(r=><p key={r.topic}>{names[r.topic]} · {names[r.phase]}　{r.hint} {r.canRestore&&<button type="button" disabled={busy} onClick={()=>void refresh({restore:r.topic})}>恢复上一版</button>}</p>)}
      <LearningLibrary path={path} rules={view.rules} names={names}/>
    </details></>}
  </div>;
}
