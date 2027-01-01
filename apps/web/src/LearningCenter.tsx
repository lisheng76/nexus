import {useEffect,useState} from 'react';
import {api} from './api';
import LlmModelSelect from './LlmModelSelect';
import LearningLibrary from './LearningLibrary';
type Budget={model:string;daily:number;online:boolean;maxCost:number;unitCost:number};

const names:Record<string,string>={edit:'追问修改',artifact:'文件交付',search:'检索',other:'综合',candidate:'候选',trial:'试用',active:'生效',withdrawn:'已回退',verified:'目标通过',unknown:'缺少独立验收',gap:'未通过',failed:'复盘异常'};
Object.assign(names,{geometry:'几何形状',runtime:'运行环境',labels:'图形标注',outputs:'交付清单',code:'编程与测试',writing:'写作与翻译',analysis:'数据分析',answer:'问答'});
type Review={supported:boolean;mode:string;start:number;minutes:number;next:number;budget:Budget;usage?:{used:number;cost:number};
  rules:{topic:string;phase:string;wins:number;gaps:number;version:number;hint:string;canRestore:boolean}[];
  jobs:{id:string;manual:number;at:number;topic:string;ms:number;errors:number;tools:number;result?:{signal:string;level?:number;before?:string;after?:string;note?:string}}[]};
const localDate=(n:number)=>new Date(n-new Date(n).getTimezoneOffset()*60000).toISOString().slice(0,16);

type Task={id:string;createdAt:string;title:string;question?:string;status:string;reviewed?:number};
export default function LearningCenter({id,providers,onPublish}:{id:string;providers:any[];onPublish?:()=>Promise<void>}){
  const [tasks,setTasks]=useState<Task[]>([]);
  const [messageId,setMessageId]=useState('');
  const [batch,setBatch]=useState(false);
  const [watch,setWatch]=useState<string[]>([]);
  const [editing,setEditing]=useState<{topic:string;version:number;text:string}>();
  const [lesson,setLesson]=useState('');
  const [feedback,setFeedback]=useState('inspect');
  const [taskError,setTaskError]=useState('');
  const [draft,setDraft]=useState<Budget>();
  const [mode,setMode]=useState('manual'),[start,setStart]=useState(''),[minutes,setMinutes]=useState(1440);
  const [data,setData]=useState<Review>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const path='/api/v1/agents/learning/'+encodeURIComponent(id);
  async function refresh(change?:{messageId?:string;publish?:string;[key:string]:unknown}){
    setBusy(true);setError('');setNotice('');
    try{
      const next=await api<Review>(path,change?{method:'PUT',body:JSON.stringify(change)}:{});
      setData(next);
      if(change?.editRule||change?.restore||change?.remove)setEditing(undefined);
      if(!change||change.budget)setDraft(next.budget);
      if(!change||change.mode){setMode(next.mode);setStart(localDate(next.start||Date.now()+60000));setMinutes(next.minutes);}
      if(change?.publish==='skill')await onPublish?.();
      if(change?.messageId||Array.isArray(change?.messageIds)){
        const ids=change.messageId?[change.messageId]:change.messageIds as string[];
        setLesson('');setFeedback('inspect');setBatch(false);
        setTasks(old=>old.map(t=>ids.includes(t.id)?{...t,reviewed:1}:t));
        setWatch(ids);
      }
      if(!change||change.mode||change.remove){
        setTaskError('');setBatch(false);setWatch([]);setTasks([]);setLesson('');setFeedback('inspect');
        if(next.mode!=='off'){
          try{
            const list=(await api<{tasks:Task[]}>('/api/v1/skills/agent-self-improvement/tasks?agentId='+encodeURIComponent(id))).tasks;
            setTasks(list);setMessageId(old=>list.some(t=>t.id===old)?old:list[0]?.id||'');
          }
          catch(e){setTaskError(String(e));}
        }
      }
    }
    catch(e){setError(String(e));return;}finally{setBusy(false);}
    if(change)setNotice(change.messageId||change.messageIds?'已提交，前台任务或通话期间会排队':'已保存');
  }
  useEffect(()=>{void refresh();},[id]);
  useEffect(()=>{
    if(!watch.length||busy)return;
    let closed=false,timer:number;
    async function check(){
      try{
        const next=await api<Review>(path);
        if(closed)return;
        setData(next);
        const done=next.jobs.filter(j=>watch.includes(j.id)&&j.result);
        setNotice(`复盘进度 ${done.length}/${watch.length} · 目标通过 ${done.filter(j=>j.result?.signal==='verified').length} · 未通过 ${done.filter(j=>j.result?.signal==='gap').length} · 缺少验收 ${done.filter(j=>j.result?.signal==='unknown').length} · 异常 ${done.filter(j=>j.result?.signal==='failed').length}`);
        if(!watch.every(id=>next.jobs.some(j=>j.id===id))){setNotice('部分记录已不在最近列表中，请刷新核对。');setWatch([]);return;}
        if(done.length===watch.length){setWatch([]);return;}
        timer=window.setTimeout(check,1800);
      }catch(e){if(!closed){setError(String(e));setWatch([]);}}
    }
    timer=window.setTimeout(check,500);
    return ()=>{closed=true;window.clearTimeout(timer);};
  },[watch,path,busy]);
  const pending=tasks.filter(t=>!t.reviewed).slice(0,20);
  return <section className="agent-personal-panel" aria-label="自主学习中心">
    <div className="actions"><strong>自主学习中心</strong><button type="button" disabled={busy} onClick={()=>void refresh()}>刷新</button></div>
    {error&&<p role="alert">{error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {data&&(!data.supported?<p>该适配器暂未接入任务证据。</p>:<>
      <fieldset disabled={busy} style={{display:'grid',gap:8}}><legend>agent-self-improvement</legend>
        <label>运行方式 <select value={mode} onChange={e=>setMode(e.target.value)}><option value="manual">手动 · 选择任务后启动</option><option value="auto">定时 · 复盘启用后新增的任务</option><option value="off">关闭 · 停止复盘与经验引用</option></select></label>
        {mode==='auto'&&<><label>首次时间（本地） <input type="datetime-local" value={start} onChange={e=>setStart(e.target.value)}/></label>
        <label>每隔 <input type="number" min={1} max={43200} value={minutes} onChange={e=>setMinutes(Number(e.target.value))}/> 分钟</label>
        <small>每天 1440 分钟，每周 10080 分钟。前台任务或通话期间顺延。</small></>}
        <button type="button" disabled={mode==='auto'&&(!start||minutes<1||minutes>43200)} onClick={()=>void refresh({mode,start:mode==='auto'?new Date(start).getTime():data.start,minutes:mode==='auto'?minutes:data.minutes})}>保存运行方式</button>
        <small role="status">{data.next?'下一次 '+new Date(data.next).toLocaleString():data.mode==='manual'?'当前仅手动学习':'当前已关闭'}</small>
      </fieldset>
      {data.mode!=='off'&&<fieldset disabled={busy} style={{display:'grid',gap:8,minWidth:0}}><legend>手动复盘</legend>
        {taskError?<small role="alert">{taskError}</small>:!tasks.length?<small>暂无可复盘的非共享单聊任务</small>:<>
          <small>默认选中最近一次单聊。复盘会检查完成情况、耗时和工具错误，已有记录不会重复计分。</small>
          {pending.length>0&&<label><input type="checkbox" checked={batch} onChange={e=>setBatch(e.target.checked)}/> 批量复盘最近 {pending.length} 项未复盘任务（每批最多 20 项）</label>}
          {!batch&&<><select style={{width:'100%',minWidth:0}} aria-label="选择任务" value={messageId} onChange={e=>{setMessageId(e.target.value);setLesson('');setFeedback('inspect');setNotice('');}}>
            {tasks.map(t=><option key={t.id} value={t.id}>{new Date(t.createdAt).toLocaleString()} · {t.question||t.title} {t.status==='error'?'（出错）':''}{t.reviewed?'（已有记录）':''}</option>)}
          </select>
          <select aria-label="复盘方式" value={feedback} onChange={e=>setFeedback(e.target.value)}>
            <option value="inspect">根据完成情况学习</option>
            {tasks.find(t=>t.id===messageId)?.status==='done'&&<option value="pass">结果正确，学习方法</option>}
            <option value="fail">未达目标，学习纠错</option>
          </select>
          <input aria-label="个人纠正" maxLength={300} placeholder="可选，填写下次应怎样做" value={lesson} onChange={e=>setLesson(e.target.value)}/>
          </>}
          <button type="button" className="primary" onClick={()=>void refresh(batch?{messageIds:pending.map(t=>t.id).reverse()}:{messageId,feedback,lesson})}>开始复盘</button>
        </>}
      </fieldset>}
      <LearningLibrary path={path} rules={data.rules} names={names} onPublish={onPublish}/>
      <p className="muted small">仅当前账号和智能体 · 以 UTC 日计，今日预留 {data.usage?.used??0} 次 · 最近 {data.jobs.length} 项</p>
      {data.jobs.length>0&&<div className="learning-summary">已验收 {data.jobs.filter(j=>j.result?.signal==='verified').length} 项 · 缺少验收 {data.jobs.filter(j=>j.result?.signal==='unknown').length} 项 · 未通过 {data.jobs.filter(j=>j.result?.signal==='gap').length} 项 · 工具错误 {data.jobs.reduce((n,j)=>n+j.errors,0)} 次 · 原任务累计 {(data.jobs.reduce((n,j)=>n+j.ms,0)/1000).toFixed(1)} 秒</div>}
      {draft&&<details><summary>后台模型与预算</summary>
        <fieldset disabled={busy} style={{display:'grid',gap:8}}>
          <LlmModelSelect value={draft.model} providers={providers} onChange={model=>setDraft({...draft,model})} placeholder="沿用用户为此智能体指定的模型"/>
          {([['daily','每日请求上限（0 仅本地统计）'],['maxCost','每日预留上限（分，0 不限）'],['unitCost','每次预留（分）']] as const).map(([key,title])=><label key={key}>{title} <input type="number" min={0} value={draft[key]} onChange={e=>setDraft({...draft,[key]:Number(e.target.value)})}/></label>)}
          <label><input type="checkbox" checked={draft.online} onChange={e=>setDraft({...draft,online:e.target.checked})}/> 模型复盘失败案例时检索公开技术资料</label>
          <small>预留费用按填写的单价估算，实际账单由供应商决定。模型建议仅供查阅。</small>
          <button type="button" onClick={()=>void refresh({budget:draft})}>保存预算</button>
        </fieldset></details>}
      <strong>经验规则（{data.rules.length}）</strong>
      <small>试用和生效的经验只在相关任务中引用。试用累计验收通过 3 次后生效，连续未通过 2 次后撤回。</small>
      {data.rules.map(r=><div key={r.topic} className="learning-editor"><strong>{names[r.topic]} · {names[r.phase]} v{r.version}</strong>　缺项 {r.gaps} 次，试用通过 {r.wins} 次
        <p>{r.hint}</p>
        {editing?.topic===r.topic?<><textarea aria-label="编辑经验" rows={5} maxLength={600} value={editing.text} onChange={e=>setEditing({...editing,text:e.target.value})}/>
          <button type="button" disabled={busy||!editing.text.trim()||editing.text===r.hint} onClick={()=>void refresh({editRule:r.topic,version:editing.version,text:editing.text})}>保存并试用</button>
          <button type="button" onClick={()=>setEditing(undefined)}>取消</button></>:<button type="button" disabled={busy} onClick={()=>setEditing({topic:r.topic,version:r.version,text:r.hint})}>编辑经验</button>}
        {['active','trial'].includes(r.phase)&&<div className="actions">{['memory','skill'].map(kind=><button type="button" key={kind} disabled={busy} onClick={()=>{if(confirm('复制到本人资源库，供本账号其他智能体使用？副本需在资源库单独管理。'))void refresh({topic:r.topic,publish:kind});}}>{kind==='memory'?'存为个人记忆':'存为个人技能'}</button>)}</div>}
        {r.canRestore&&<button type="button" disabled={busy} onClick={()=>void refresh({restore:r.topic})}>恢复上一版</button>}
        <button type="button" disabled={busy} onClick={()=>{if(confirm('删除这类经验和对应复盘记录？'))void refresh({remove:r.topic});}}>删除此类经验</button></div>)}
      <ol style={{maxHeight:'18rem',overflow:'auto'}}>{data.jobs.map(j=><li key={j.id}>{tasks.find(t=>t.id===j.id)?.question} · {new Date(j.at).toLocaleString()} · {j.manual?'手动':'定时'} · {names[j.topic]} · {j.ms?(j.ms/1000).toFixed(2)+' 秒':'耗时未知'} · {j.tools} 次工具 · {j.errors} 错误 · {j.result?names[j.result.signal]:'排队中'} {j.result?.level!==undefined&&`L${j.result.level}`} {j.result?.after&&j.result.before!==j.result.after&&`→ ${names[j.result.after]}`}{j.result?.note&&<p>{j.result.note}</p>}</li>)}</ol>
    </>)}
  </section>;
}
