import {api} from './api';

export const folderInput={webkitdirectory:''};
export function encodeFile(file:Blob):Promise<string>{
  if(file.size>32*1024*1024)throw Error('单个文件不能超过 32 MB');
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(',')[1]||'');
    reader.onerror=()=>reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export async function uploadWorkspace(files:File[],directory:string,skillPackage=false){
  const installed:string[]=[],warnings:string[]=[];
  const manifest=(file:File)=>file.name.toLowerCase()==='skill.md';
  const packaged=files.some(f=>f.webkitRelativePath&&manifest(f));
  const roots=files.filter(manifest).map(f=>f.webkitRelativePath.slice(0,-8)).sort((a,b)=>b.length-a.length);
  if(skillPackage&&files.some(f=>f.webkitRelativePath)&&!packaged)throw Error('文件夹中未找到 SKILL.md');
  // Submit manifests after all of their referenced assets have arrived.
  for(const file of [...files].sort((a,b)=>Number(manifest(a))-Number(manifest(b)))){
    const path=[directory,file.webkitRelativePath||file.name].filter(Boolean).join('/');
    const root=file.webkitRelativePath.slice(0,-8);
    const skillFiles=manifest(file)?packaged?files.map(f=>f.webkitRelativePath).filter(p=>roots.find(r=>p.startsWith(r))===root).map(p=>p.slice(root.length)):[file.name]:undefined;
    const result=await api<{installed?:string[];skillWarning?:string}>('/api/v1/files/upload',{
      method:'POST',body:JSON.stringify({path,name:file.name,dataBase64:await encodeFile(file),skillPackage,
        skillFiles,detectSkill:!packaged||manifest(file)})});
    installed.push(...result.installed||[]);
    if(result.skillWarning)warnings.push(`${file.name}：${result.skillWarning}`);
  }
  return [`已上传 ${files.length} 个文件`,installed.length?'已安装个人技能 '+installed.join('、'):'',...warnings].filter(Boolean).join(' · ');
}
