import {api,ApiError} from './api';

export const folderInput={webkitdirectory:''};
export const MAX_SKILL_UPLOAD_BYTES=1024*1024*1024;
export const MAX_NORMAL_UPLOAD_BYTES=32*1024*1024;
const RAW_THRESHOLD=8*1024*1024;

export function encodeFile(file:Blob,limit=MAX_NORMAL_UPLOAD_BYTES):Promise<string>{
  if(file.size>limit)throw Error(`单个文件不能超过 ${limit>=MAX_SKILL_UPLOAD_BYTES?'1 GB':'32 MB'}`);
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(',')[1]||'');
    reader.onerror=()=>reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export async function uploadRaw<T=any>(url:string,file:Blob):Promise<T>{
  const res=await fetch(url,{method:'POST',headers:{'content-type':'application/octet-stream'},body:file,credentials:'same-origin'});
  const text=await res.text();let data:any=null;try{data=text?JSON.parse(text):null;}catch{data=null;}
  if(!res.ok){const err=data?.error;throw new ApiError(res.status,err?.code||`HTTP_${res.status}`,err?.message||`Request failed (${res.status})`,err?.details);}
  return data as T;
}

export async function uploadWorkspace(files:File[],directory:string,skillPackage=false){
  const installed:string[]=[],warnings:string[]=[];
  const manifest=(file:File)=>file.name.toLowerCase()==='skill.md';
  const packaged=files.some(f=>f.webkitRelativePath&&manifest(f));
  const roots=files.filter(manifest).map(f=>f.webkitRelativePath.slice(0,-8)).sort((a,b)=>b.length-a.length);
  if(skillPackage&&files.some(f=>f.webkitRelativePath)&&!packaged)throw Error('文件夹中未找到 SKILL.md');
  const limit=skillPackage?MAX_SKILL_UPLOAD_BYTES:MAX_NORMAL_UPLOAD_BYTES;
  const tooLarge=files.find(f=>f.size>limit);
  if(tooLarge)throw Error(`单个文件不能超过 ${skillPackage?'1 GB':'32 MB'}：${tooLarge.name}`);
  // Submit manifests after all of their referenced assets have arrived.
  for(const file of [...files].sort((a,b)=>Number(manifest(a))-Number(manifest(b)))){
    const path=[directory,file.webkitRelativePath||file.name].filter(Boolean).join('/');
    const root=file.webkitRelativePath.slice(0,-8);
    const skillFiles=manifest(file)?packaged?files.map(f=>f.webkitRelativePath).filter(p=>roots.find(r=>p.startsWith(r))===root).map(p=>p.slice(root.length)):[file.name]:undefined;
    const detectSkill=!packaged||manifest(file);
    let result:{installed?:string[];skillWarning?:string};
    if(skillPackage&&file.size>RAW_THRESHOLD){
      const query=new URLSearchParams({path,name:file.name,skillPackage:'1',detectSkill:detectSkill?'1':'0'});
      result=await uploadRaw<{installed?:string[];skillWarning?:string}>('/api/v1/files/upload-raw?'+query.toString(),file);
    }else{
      result=await api<{installed?:string[];skillWarning?:string}>('/api/v1/files/upload',{
        method:'POST',body:JSON.stringify({path,name:file.name,dataBase64:await encodeFile(file,limit),skillPackage,
          skillFiles,detectSkill})});
    }
    installed.push(...result.installed||[]);
    if(result.skillWarning)warnings.push(`${file.name}：${result.skillWarning}`);
  }
  return [`已上传 ${files.length} 个文件`,installed.length?'已安装个人技能 '+installed.join('、'):'',...warnings].filter(Boolean).join(' · ');
}
