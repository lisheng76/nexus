import {resolve} from 'node:path';
import {classify,recoveryHint} from './tool-memory.js';
import {formatOf} from './artifacts.js';

// Per invocation only. Never feed generated text, commands or file names back
// into the system prompt. An output repair must cover every failed target.
export function onlineLearning(workspace:string){
  const open=new Map<string,{targets:Set<string>;item?:number;cause:string}>();
  const counts=new Map<string,number>();
  const learned=new Map<string,string>();
  const rejected=new Map<string,number>();
  const revisions=new Map<string,number>();
  const failedFiles=new Set<string>();
  let warning='',warningId='',repairs=0,changes=0;
  const key=(path:string)=>resolve(workspace,path);
  return {
    edited(path:string){const file=key(path);failedFiles.delete(file);revisions.set(file,(revisions.get(file)||0)+1);},
    depends(command:string){return [...failedFiles].some(p=>command.toLowerCase().includes(p.split(/[\\/]/).at(-1)!.toLowerCase()));},
    version(command:string){
      const files=[...revisions].filter(([p])=>command.toLowerCase().includes(p.split(/[\\/]/).at(-1)!.toLowerCase()));
      return files.map(([p,n])=>`${p}:${n}`).join('|');
    },
    reject(signature:string){rejected.set(signature,(rejected.get(signature)||0)+1);},
    blocked(signature:string){return (rejected.get(signature)||0)>=2;},
    fail(id:string,tool:string,text:string,paths:string[],item?:number){
      if(tool==='edit_file'||tool==='write_file')for(const p of paths)failedFiles.add(key(p));
      const cause=classify(tool,text);
      if(!cause||cause==='权限')return;
      const count=(counts.get(cause)||0)+1;counts.set(cause,count);
      if(count===2)changes++;
      warningId=id;
      warning=`${cause}（${count} 次）。${recoveryHint(cause)}${count>=2?'暂停原路径，先取能区分根因的新证据，优先复用已验证入口。':''}`;
      if(paths.length && (tool==='verify_artifact'||tool==='run_command'))open.set(id,{targets:new Set(paths.map(key)),item,cause});
    },
    corrected(id:string,tool:string){
      if(warningId!==id || !warning || (tool!=='edit_file' && tool!=='web_search'))return;
      warning='';repairs++;
      learned.set(tool,tool==='edit_file'?'编辑已在原目标成功，后续匹配失败先读回原文。':'检索调整后取得相关资料，仍须对照原任务确认覆盖范围。');
    },
    prove(paths:string[],via:string,item?:number){
      const resolved:string[]=[];
      if(!paths.length)return resolved;
      const targets=new Set(paths.map(key));
      for(const [id,gap] of open){
        if(gap.item!==item||![...gap.targets].every(p=>targets.has(p)))continue;
        open.delete(id);resolved.push(id);repairs++;
        counts.delete(gap.cause);
        learned.set(gap.cause,`${gap.cause} 已由 ${via} 对同一目标验证恢复`);
      }
      if(resolved.includes(warningId))warning='';
      for(const path of paths){const format=formatOf(path);if(format!=='other')learned.set(format,`${via} 已验证 ${format}`);}
      return resolved;
    },
    prompt(){
      const facts=[...learned.values()].slice(-5);
      return [warning&&`[当前故障] ${warning}`,facts.length?`[本轮经验] ${facts.join('；')}。相同条件下沿用已验证做法，按新目标改参数。不要重复执行已完成步骤。`:''].filter(Boolean).join('\n');
    },
    metrics(){return {repairs,changes};}
  };
}
