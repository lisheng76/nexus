import {useEffect,useState} from 'react';
import {api} from './api';
import {encodeFile,folderInput,MAX_SKILL_UPLOAD_BYTES,uploadRaw,uploadWorkspace} from './skillUploads';

type Entry={path:string;size:number};
function FilePicker({title,folder=false,accept,choose}:{title:string;folder?:boolean;accept?:string;choose:(files:File[])=>void}){
  return <label className="attach-btn">{title}<input hidden type="file" multiple {...(folder?folderInput:{})} accept={accept} onChange={e=>{
    const files=Array.from(e.target.files||[]);e.target.value='';if(files.length)choose(files);
  }}/></label>;
}

export function SkillInstaller({onChange}:{onChange:()=>Promise<void>}){
  const [source,setSource]=useState(''),[busy,setBusy]=useState(false),[status,setStatus]=useState(''),[error,setError]=useState('');
  const [progress,setProgress]=useState<{percent:number;label:string}|null>(null);
  async function run(files?:File[]){
    setBusy(true);setError('');setStatus('');setProgress(null);
    try{
      if(files){
        setProgress({percent:0,label:`准备上传 ${files.length} 个文件`});
        const message=await uploadWorkspace(files,'skill-imports/'+Date.now(),true,(percent,_loaded,_total,name)=>{
          setProgress({percent,label:percent>=100?'正在安装…':`正在上传 ${name} · ${percent}%`});
        });
        setProgress({percent:100,label:'正在安装…'});
        setStatus(message);
      }else{
        const value=source.trim();
        const result=await api<{installed:string[]}>('/api/v1/skills/install',{method:'POST',body:JSON.stringify(/^https?:/i.test(value)?{url:value}:{path:value})});
        setStatus('已安装个人技能 '+result.installed.join('、'));setSource('');
      }
    }catch(e){setError(String(e));}finally{setProgress(null);await onChange();setBusy(false);}
  }
  return <section className="card skill-panel"><h3>安装个人技能</h3>
    <fieldset disabled={busy}>
      <form className="inline-form" onSubmit={e=>{e.preventDefault();void run();}}>
        <input aria-label="技能来源" placeholder="HTTPS 地址、GitHub 技能目录或工作区路径" value={source} onChange={e=>setSource(e.target.value)}/>
        <button type="submit" className="primary" disabled={!source.trim()}>安装</button>
      </form>
      <div className="actions"><FilePicker title="上传 ZIP 或 SKILL.md" accept=".zip,.md" choose={files=>void run(files)}/>
        <FilePicker title="上传技能文件夹" folder choose={files=>void run(files)}/></div>
    </fieldset>
    <p className="muted small">文件夹和 ZIP 需包含 SKILL.md，最多 512 个文件、解压后 1 GB，单个文件不超过 1 GB。上传原件保留在工作区 skill-imports 目录，安装后仅供本人使用。请核对来源，安装时不会运行脚本。</p>
    {error&&<div className="banner error" role="alert">{error}</div>}
    {busy&&progress?(
      <div className="upload-progress" role="status" aria-live="polite">
        <div className="upload-progress-head"><span>{progress.label}</span><span>{progress.percent}%</span></div>
        <div className="upload-progress-track" role="progressbar" aria-label="上传进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}>
          <div className="upload-progress-bar" style={{width:`${progress.percent}%`}} />
        </div>
      </div>
    ):((busy||status)&&<div role="status">{busy?'正在导入…':status}</div>)}
  </section>;
}

export default function SkillFiles({id,editable}:{id:string;editable:boolean}){
  const base='/api/v1/skills/'+encodeURIComponent(id)+'/files';
  const [files,setFiles]=useState<Entry[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(''),[status,setStatus]=useState('');
  const [path,setPath]=useState(''),[text,setText]=useState(''),[initial,setInitial]=useState(''),[editing,setEditing]=useState(false);
  const [folder,setFolder]=useState('');
  async function action(fn:()=>Promise<void>){
    setBusy(true);setError('');setStatus('');
    try{await fn();}catch(e){setError(String(e));}finally{setBusy(false);}
  }
  useEffect(()=>{void action(async()=>setFiles((await api<{files:Entry[]}>(base)).files));},[base]);
  function discard(){return !editing||initial===text||confirm('放弃当前文件的未保存修改？');}
  function edit(name:string,value:string){setPath(name);setText(value);setInitial(value);setEditing(true);}
  async function open(name:string,download=false){
    if(download){
      const a=document.createElement('a');a.href=base+'/raw?path='+encodeURIComponent(name);a.download=name.split('/').pop()!;a.click();return;
    }
    if(!discard())return;
    if((files.find(f=>f.path===name)?.size||0)>2*1024*1024)throw Error('二进制或超过 2 MB 的文件请下载后修改，再上传替换');
    const result=await api<{dataBase64:string}>(base+'?path='+encodeURIComponent(name));
    const bytes=Uint8Array.from(atob(result.dataBase64),c=>c.charCodeAt(0));
    if(bytes.includes(0))throw Error('二进制或超过 2 MB 的文件请下载后修改，再上传替换');
    try{edit(name,new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));}catch{throw Error('仅支持在线编辑 UTF-8 文本，请下载后修改');}
  }
  async function put(name:string,file:Blob,replace:boolean){
    if(file.size>MAX_SKILL_UPLOAD_BYTES)throw Error('单个文件不能超过 1 GB');
    const result=file.size>8*1024*1024
      ?await uploadRaw<{files:Entry[]}>(base+'/raw?path='+encodeURIComponent(name)+'&replace='+(replace?'1':'0'),file)
      :await api<{files:Entry[]}>(base,{method:'PUT',body:JSON.stringify({path:name,dataBase64:await encodeFile(file,MAX_SKILL_UPLOAD_BYTES),replace})});
    setFiles(result.files);
  }
  function upload(batch:File[]){void action(async()=>{
    if(!discard())return;
    const prefix=folder.trim().replace(/\/+$/,'');let count=0;
    for(const file of batch){
      const name=[prefix,file.webkitRelativePath||file.name].filter(Boolean).join('/');
      const replace=files.some(f=>f.path===name);
      if(replace&&!confirm('替换 '+name+'？'))continue;
      await put(name,file,replace);count++;if(name===path)setEditing(false);
    }
    setStatus(`已上传 ${count} 个文件`);
  });}
  return <div className="skill-panel"><h3>脚本和资源文件</h3>
    <fieldset disabled={busy}>
      {editable&&<><div className="inline-form"><input aria-label="上传目录" placeholder="上传目录，如 scripts 或 references，留空为根目录" value={folder} onChange={e=>setFolder(e.target.value)}/></div>
        <div className="actions"><FilePicker title="上传文件" choose={upload}/><FilePicker title="上传文件夹" folder choose={upload}/>
          <button type="button" onClick={()=>{if(discard())edit('','');}}>新建文本文件</button></div></>}
      {!files.length&&!busy&&<p className="muted small">暂无配套文件</p>}
      <div className="skill-assets">{files.map(f=><div key={f.path} className="actions">
        <button type="button" className="skill-link" onClick={()=>void action(()=>open(f.path))}>{f.path}</button>
        <small>{(f.size/1024).toFixed(1)} KB</small>
        <button type="button" className="small-btn" onClick={()=>void action(()=>open(f.path,true))}>下载</button>
        {editable&&<button type="button" className="danger small-btn" onClick={()=>void action(async()=>{
          if(!confirm('删除 '+f.path+'？'))return;
          setFiles((await api<{files:Entry[]}>(base+'?path='+encodeURIComponent(f.path),{method:'DELETE'})).files);
          if(f.path===path)setEditing(false);
        })}>删除</button>}
      </div>)}</div>
      {editing&&<div className="form">
        <label>文件路径<input readOnly={!editable} placeholder="scripts/example.py" value={path} onChange={e=>setPath(e.target.value)}/></label>
        <textarea aria-label="文件内容" rows={14} readOnly={!editable} spellCheck={false} value={text} onChange={e=>setText(e.target.value)}/>
        <div className="actions">{editable&&<button type="button" className="primary" disabled={!path.trim()} onClick={()=>void action(async()=>{
          const replace=files.some(f=>f.path===path);
          if(replace&&!confirm('保存并替换 '+path+'？'))return;
          await put(path,new Blob([new TextEncoder().encode(text)]),replace);setInitial(text);setStatus('文件已保存');
        })}>保存文件</button>}<button type="button" onClick={()=>{if(discard())setEditing(false);}}>关闭文件</button></div>
      </div>}
    </fieldset>
    {error&&<p role="alert" className="banner error">{error}</p>}<small role="status">{busy?'正在处理…':status}</small>
  </div>;
}
