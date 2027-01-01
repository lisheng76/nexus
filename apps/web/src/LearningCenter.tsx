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
Object.assign(names,{curveEdit:'曲线参数修改',solidEdit:'圆柱尺寸修改',polygonEdit:'多边形数量修改',textEdit:'文本内容修改'});
function Scorecard({data,recent}:{data:Comparison;recent:number}){
  const paired=data.before.n>0;
  const a=paired?data.before:data.baseline,b=paired?data.after:data.used;
  const time=(s:{ms:number|null})=>s.ms==null?'无计时':s.ms<1000?`${Math.round(s.ms)} 毫秒`:`${(s.ms/1000).toFixed(2)} 秒`;
  const total=data.overall??data.historical;
  const calls=(s:Stats)=>s.tools==null?'—':`${+s.tools.toFixed(2)} 次`;
  const signed=(value:number)=>`${value>0?'+':''}${+value.toFixed(1)}`;
  const change=(x:number|null,y:number|null,unit:string)=>{
    if(!paired)return '待配对';
    if(x==null||y==null)return '缺计时';
    if(x===y)return '持平';
    if(!x)return `+${+y.toFixed(2)} ${unit}`;
    const percent=(y-x)/x*100;
    return Math.abs(percent)<0.05?(percent>0?'微增':'微降'):`${signed(percent)}%`;
  };
  const completion=(s:Stats)=>s.unknown===s.n?'待验收':`${+(100*s.passed/s.n).toFixed(1)}%`;
  const counts=(x:number,y:number)=>!paired?'待配对':x===y?'持平':`${signed(y-x)} 项`;
  const metrics:[string,(s:Stats)=>string,string][]=[
    ['平均完成时间',time,change(a.ms,b.ms,'毫秒')],
    ['平均工具调用',calls,change(a.tools,b.tools,'次')],
    ['任务完成度',completion,!paired?'待配对':a.unknown||b.unknown?'待验收':a.passed===b.passed?'持平':`${signed(100*(b.passed-a.passed)/a.n)} 个百分点`],
    ['已验收',s=>`${s.passed} 项`,counts(a.passed,b.passed)],
    ['失败',s=>`${s.failed} 项`,counts(a.failed,b.failed)],
    ['待验收',s=>`${s.unknown} 项`,counts(a.unknown,b.unknown)],
  ];
  return <section className="stack" aria-label="手动复盘考核">
    <strong>学习前后对比 · {paired?`${a.n} 对相同请求`:'待配对'}</strong>
    <small className="muted">最近 {recent} 个私有会话，最多展示 200 项任务。{paired?'仅对比相同请求的配对记录。':!total.n?'暂无已结束任务，可扩大范围。':a.n&&b.n?'两组请求不同，暂不计算变化。':!a.n&&!b.n?'历史任务缺少经验使用记录。':a.n?'等待相同请求使用学习经验。':'缺少学习前的同一请求记录。'}</small>
    <table className="learning-comparison" aria-label="学习前后指标对比">
      <thead><tr><th scope="col">考核指标</th><th scope="col">学习前<small>{a.n} 项</small></th><th scope="col">学习后<small>{b.n} 项</small></th><th scope="col">变化</th></tr></thead>
      <tbody>{metrics.map(([label,format,delta])=><tr key={label}>
        <th scope="row">{label}</th><td>{a.n?format(a):'—'}</td><td>{b.n?format(b):'—'}</td><td>{delta}</td>
      </tr>)}</tbody>
      {total.n>0&&<tfoot><tr><td colSpan={4}>全部 {total.n} 项 · 平均耗时 {time(total)} · 平均调用 {calls(total)}（共 {Math.round((total.tools??0)*total.n)} 次）<br/>已验收 {total.passed} 项 · 失败 {total.failed} 项 · 待验收 {total.unknown} 项{data.historical.n>0&&<><br/>其中 {data.historical.n} 项经验使用情况未知，仅计入汇总。</>}</td></tr></tfoot>}
    </table>
    <small className="muted">学习后指已提供个人经验或复用方法。完成度按已验收数占任务总数计算，仍有待验收任务时暂不计算完成度变化。{(a.timed<a.n||b.timed<b.n)&&`有效计时样本为学习前 ${a.timed} 项、学习后 ${b.timed} 项。`}</small>
    {!!data.tasks?.length&&<details><summary>逐项实测（最近优先）</summary>{data.tasks.map((t,i)=><p key={i}>{i+1}. {names[t.topic]||t.topic} · {time(t)} · {t.tools} 次 · {t.status==='verified'?'已验收':t.status==='failed'?'失败':'待验收'} · {t.used==null?'经验使用情况未知':t.used?'已提供经验':'未提供经验'}</p>)}</details>}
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
