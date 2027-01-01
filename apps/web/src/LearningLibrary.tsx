import {useEffect,useState} from 'react';
import {api} from './api';
import SkillFiles from './SkillFiles';

type Doc={id:string;title:string;content:string};
type View={current:Doc;list:Doc[];version:string;restore?:Doc};
type Rule={topic:string;hint:string;phase:string;version:number};
const kinds={prompt:'个人提示词',memory:'个人记忆',skill:'个人技能'};
type Kind=keyof typeof kinds;
export default function LearningLibrary({path,rules,names,onPublish}:{path:string;rules:Rule[];names:Record<string,string>;onPublish?:()=>Promise<void>}){
  const [kind,setKind]=useState<Kind>(),[target,setTarget]=useState(''),[topic,setTopic]=useState('');
  const [view,setView]=useState<View>(),[title,setTitle]=useState(''),[text,setText]=useState('');
  const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
  const [revision,reload]=useState(0);
  const url=path+'/library/'+kind+'?target='+encodeURIComponent(target);
  const limit=kind==='prompt'?2000:kind==='skill'?200000:50000;
  const dirty=view&&(view.current.content!==text||view.current.title!==title);
  const discard=()=>!dirty||confirm('放弃尚未保存的修改？');
  const rule=rules.find(r=>r.topic===topic);
  useEffect(()=>{
    if(!kind)return;
    let closed=false;
    setBusy(true);setError('');setView(undefined);
    void api<View>(url).then(v=>{if(!closed){setView(v);setText(v.current.content);setTitle(v.current.title);}})
      .catch(e=>{if(!closed)setError(String(e));}).finally(()=>{if(!closed)setBusy(false);});
    return ()=>{closed=true;};
  },[kind,url,revision]);
  async function save(restore=false){
    if(!view||!kind||!confirm(restore?'恢复到所示上一版？':`应用到${kinds[kind]}？${kind==='prompt'?'只影响当前智能体。':'同一账号的其他智能体也可读取。'}`))return;
    setError('');setBusy(true);setMessage('');
    try{
      const result=await api<{id:string}>(url,{method:'PUT',body:JSON.stringify({version:view.version,content:text,title,restore})});
      setMessage(restore?'已恢复上一版':'已保存，下次执行时可使用');
      if(kind!=='prompt')setTarget(result.id);
      reload(n=>n+1);await onPublish?.();
    }catch(e){setError(String(e));}finally{setBusy(false);}
  }
  return <section className="skill-panel learning-editor"><strong>把复盘结果用于后续任务</strong>
    <div className="actions">{(Object.keys(kinds) as Kind[]).map(k=><button key={k} type="button" disabled={busy} aria-pressed={kind===k} className={kind===k?'primary':''} onClick={()=>{
      if(!discard())return;setKind(kind===k?undefined:k);setTarget('');setMessage('');setError('');setView(undefined);
    }}>{kinds[k]}</button>)}</div>
    {error&&<div role="alert">{error}</div>}{message&&<small role="status">{message}</small>}
    {kind&&view&&<fieldset disabled={busy} className="form">
      {kind==='prompt'?<small>当前智能体的个人指令会用于后续对话。仅把长期适用的要求写在这里。</small>:<>
        <select aria-label="个人资源" value={target} onChange={e=>{if(discard()){setTarget(e.target.value);setMessage('');}}}>
          <option value="">新建{kinds[kind]}</option>{view.list.map(v=><option key={v.id} value={v.id}>{v.title}</option>)}
        </select>
        <input aria-label="资源名称" placeholder="名称" value={title} maxLength={kind==='skill'?120:160} onChange={e=>setTitle(e.target.value)}/>
      </>}
      {rules.length>0&&<><select aria-label="选用经验" value={topic} onChange={e=>setTopic(e.target.value)}><option value="">选择复盘经验添加到草稿</option>
        {rules.map(r=><option key={r.topic} value={r.topic}>{names[r.topic]} · {names[r.phase]} v{r.version}</option>)}
      </select>{rule&&<><small>{rule.hint}</small><button type="button" disabled={!rule.hint||text.includes(rule.hint)} onClick={()=>{
        const heading=names[rule.topic]+'经验';if(!title)setTitle(kind==='skill'?'learned-'+rule.topic:heading);
        setText(old=>(old?old+'\n\n':kind==='skill'?'# '+heading+'\n\n':'')+rule.hint);
      }}>追加到草稿</button></>}</>}
      {view.current.content&&<details><summary>查看保存前的原文</summary><pre>{view.current.content}</pre></details>}
      <label>{kind==='skill'?'SKILL.md':kinds[kind]}草稿<textarea aria-label="修改草稿" rows={8} value={text} onChange={e=>setText(e.target.value)}/></label>
      <small>{text.length} / {limit} 字符 · 请勿保存密钥或密码</small>
      <button type="button" className="primary" disabled={!dirty||text.length>limit||!title.trim()||kind!=='prompt'&&!text.trim()} onClick={()=>void save()}>确认应用修改</button>
      {view.restore&&<details><summary>查看上一版</summary><strong>{view.restore.title}</strong><pre>{view.restore.content||'（空）'}</pre><button type="button" onClick={()=>void save(true)}>恢复上一版</button></details>}
    </fieldset>}
    {kind==='skill'&&target&&view&&<SkillFiles key={target} id={target} editable/>}
  </section>;
}
