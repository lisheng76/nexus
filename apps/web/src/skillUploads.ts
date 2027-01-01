import {api,ApiError} from './api';

export const folderInput={webkitdirectory:''};
export const MAX_SKILL_UPLOAD_BYTES=1024*1024*1024;
export const MAX_NORMAL_UPLOAD_BYTES=32*1024*1024;
const RAW_THRESHOLD=8*1024*1024;

export type UploadProgressHandler=(percent:number,loadedBytes:number,totalBytes:number,fileName:string)=>void;

export function encodeFile(file:Blob,limit=MAX_NORMAL_UPLOAD_BYTES):Promise<string>{
  if(file.size>limit)throw Error(`单个文件不能超过 ${limit>=MAX_SKILL_UPLOAD_BYTES?'1 GB':'32 MB'}`);
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(',')[1]||'');
    reader.onerror=()=>reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function xhrUpload<T>(url:string,body:string|Blob,contentType:string,onProgress:(loaded:number,total:number)=>void,expectedSize:number):Promise<T>{
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest();
    xhr.open('POST',url,true);
    xhr.setRequestHeader('content-type',contentType);
    xhr.responseType='text';
    xhr.upload.onprogress=(ev)=>{
      const total=ev.lengthComputable&&ev.total>0?ev.total:expectedSize;
      if(total>0)onProgress(Math.min(ev.loaded,total),total);
    };
    xhr.onerror=()=>reject(new ApiError(0,'NETWORK_ERROR','上传失败，请检查网络连接'));
    xhr.onabort=()=>reject(new ApiError(0,'UPLOAD_ABORTED','上传已取消'));
    xhr.onload=()=>{
      let data:any=null;
      try{data=xhr.responseText?JSON.parse(xhr.responseText):null;}catch{data=null;}
      if(xhr.status<200||xhr.status>=300){
        const err=data?.error;
        reject(new ApiError(xhr.status,err?.code||`HTTP_${xhr.status}`,err?.message||`Request failed (${xhr.status})`,err?.details));
        return;
      }
      resolve(data as T);
    };
    xhr.send(body);
  });
}

export async function uploadRaw<T=any>(url:string,file:Blob):Promise<T>{
  const res=await fetch(url,{method:'POST',headers:{'content-type':'application/octet-stream'},body:file,credentials:'same-origin'});
  const text=await res.text();let data:any=null;try{data=text?JSON.parse(text):null;}catch{data=null;}
  if(!res.ok){const err=data?.error;throw new ApiError(res.status,err?.code||`HTTP_${res.status}`,err?.message||`Request failed (${res.status})`,err?.details);}
  return data as T;
}

export async function uploadWorkspace(files:File[],directory:string,skillPackage=false,onProgress?:UploadProgressHandler){
  const installed:string[]=[],warnings:string[]=[];
  const manifest=(file:File)=>file.name.toLowerCase()==='skill.md';
  const packaged=files.some(f=>f.webkitRelativePath&&manifest(f));
  const roots=files.filter(manifest).map(f=>f.webkitRelativePath.slice(0,-8)).sort((a,b)=>b.length-a.length);
  if(skillPackage&&files.some(f=>f.webkitRelativePath)&&!packaged)throw Error('文件夹中未找到 SKILL.md');
  const limit=skillPackage?MAX_SKILL_UPLOAD_BYTES:MAX_NORMAL_UPLOAD_BYTES;
  const tooLarge=files.find(f=>f.size>limit);
  if(tooLarge)throw Error(`单个文件不能超过 ${skillPackage?'1 GB':'32 MB'}：${tooLarge.name}`);
  const ordered=[...files].sort((a,b)=>Number(manifest(a))-Number(manifest(b)));
  const weightOf=(file:File)=>skillPackage&&file.size>RAW_THRESHOLD?Math.max(file.size,1):Math.ceil(file.size/3)*4+1024;
  const weights=new Map<File,number>(),totalWeight=ordered.reduce((sum,file)=>{const weight=weightOf(file);weights.set(file,weight);return sum+weight;},0);
  let doneWeight=0;
  const report=(file:File,fraction:number)=>{
    if(!onProgress)return;
    const weight=weights.get(file)||0;
    const loaded=Math.min(totalWeight,Math.round(doneWeight+Math.max(0,Math.min(1,fraction))*weight));
    onProgress(totalWeight?Math.min(100,Math.round(loaded/totalWeight*100)):100,loaded,totalWeight,file.name);
  };
  if(onProgress&&ordered.length)report(ordered[0],0);
  // Submit manifests after all of their referenced assets have arrived.
  for(const file of ordered){
    const path=[directory,file.webkitRelativePath||file.name].filter(Boolean).join('/');
    const root=file.webkitRelativePath.slice(0,-8);
    const skillFiles=manifest(file)?packaged?files.map(f=>f.webkitRelativePath).filter(p=>roots.find(r=>p.startsWith(r))===root).map(p=>p.slice(root.length)):[file.name]:undefined;
    const detectSkill=!packaged||manifest(file);
    const onFileProgress=onProgress?(loaded:number,total:number)=>report(file,total>0?loaded/total:1):undefined;
    let result:{installed?:string[];skillWarning?:string};
    if(skillPackage&&file.size>RAW_THRESHOLD){
      const query=new URLSearchParams({path,name:file.name,skillPackage:'1',detectSkill:detectSkill?'1':'0'});
      const url='/api/v1/files/upload-raw?'+query.toString();
      result=onFileProgress?await xhrUpload<{installed?:string[];skillWarning?:string}>(url,file,'application/octet-stream',onFileProgress,file.size):await uploadRaw<{installed?:string[];skillWarning?:string}>(url,file);
    }else{
      const body=JSON.stringify({path,name:file.name,dataBase64:await encodeFile(file,limit),skillPackage,
        skillFiles,detectSkill});
      result=onFileProgress?await xhrUpload<{installed?:string[];skillWarning?:string}>('/api/v1/files/upload',body,'application/json',onFileProgress,new Blob([body]).size):await api<{installed?:string[];skillWarning?:string}>('/api/v1/files/upload',{
        method:'POST',body});
    }
    if(onProgress)report(file,1);
    doneWeight+=weights.get(file)||0;
    installed.push(...result.installed||[]);
    if(result.skillWarning)warnings.push(`${file.name}：${result.skillWarning}`);
  }
  return [`已上传 ${files.length} 个文件`,installed.length?'已安装个人技能 '+installed.join('、'):'',...warnings].filter(Boolean).join(' · ');
}
