import {resolve} from 'node:path';
import {readdirSync,lstatSync} from 'node:fs';
import {formatOf} from './artifacts.js';
import {requestedOutputs} from './result-checks.js';
import type {AgenticContext,ToolExecResult} from './builtin-tools.js';
import {canRunHostCommands} from './permissions.js';

// Target types, never task-specific filenames. Only classify requests for new outputs.
export function outputKind(q:string){
  if(/不要|无需|禁止|不必|如何|怎么|示例|讲解|是否|能否|解释|教程|do not|how to/i.test(q))return '';
  if(!/保存|生成|制作|输出|导出|绘制|画图|画一下|画出|另存|export|render|save|create/i.test(q))return '';
  if(/(?:导出|另存|保存|输出)(?:为|成)?\s*STL(?:文件|模型)?[。！!\s]*$/i.test(q))return 'stl';
  if(/(?:导出|另存|保存|输出)(?:为|成)?\s*PNG(?:图片|图像|文件)[。！!\s]*$/i.test(q))return 'png';
  if(/图片文件|图像文件|为图片|成图片|为图像|as (?:an? )?image/i.test(q))return 'image';
  const ext=q.match(/(?:保存为|输出为|导出为|生成|另存为|save as|export to)\s*(png|jpeg|jpg|pdf|csv|json|shp)\b/i)?.[1];
  if(ext)return formatOf('.out.'+ext);
  return /(?:绘制|生成|画出|画一下).{0,36}(?:曲线|抛物线|折线图|柱状图|散点图|热图|热力图|分布图|等高线图|地图)|(?:曲线|分布图|等高线图|地图)画一下/.test(q)&&!/代码|脚本|教程|源文件|交互|模型|网页|svg|pdf/i.test(q)?'image':'';
}
export function outputGoal(q:string){
  const types=[...new Set(requestedOutputs(q).map(formatOf))].sort();
  return types.length&&!types.includes('other')?types.join('+'):outputKind(q);
}

// The planner identifies the last operation. It cannot waive missing evidence.
export function immediateReceipt(request:string,paths:string[],driver?:string){
  if(!paths.length||!outputGoal(request)||request.length>240||/[\n;；？?]|解释|说明|分析|对比|比较|验证|检查|告诉|汇报|总结|列出|回答|原因|步骤|过程|附上|同时|另外|以及|并且|然后|再将|发送|上传|发布|部署|测试|explain|report|verify|compare|upload|send|then|also/i.test(request))return '';
  if(paths.some(p=>!/^[-\w.\u4e00-\u9fff /]+$/.test(p)||p.includes('..')||p.startsWith('/')))return '';
  return `${driver?driver+' 已执行，':''}已生成并通过文件结构检查：${paths.map(p=>'`'+p+'`').join('、')}。`;
}

// A private skill may describe the launcher it expects. This only checks an
// observed invocation and never constructs or authorizes a command.
export function skillDriver(ctx:AgenticContext,id:string,request:string){
  if(!ctx.db||!ctx.userId||ctx.shared||ctx.childMode||!canRunHostCommands(ctx))return;
  try{
    const row=ctx.db.get<{name:string;tags_json:string}>(`SELECT name,tags_json FROM skills WHERE id=? AND enabled=1 AND scope='user' AND owner_user_id=?
      AND NOT EXISTS(SELECT 1 FROM resource_grants WHERE resource_type='skill' AND resource_id=? AND granted=1 AND user_id<>?)`,id,ctx.userId,id,ctx.userId);
    if(!row||!/^[-a-z0-9_]{3,40}$/i.test(row.name)||!request.toLowerCase().split(/[^a-z0-9_-]+/).includes(row.name.toLowerCase()))return;
    const tags:unknown=JSON.parse(row.tags_json);
    const prefix=Array.isArray(tags)&&tags.find(t=>typeof t==='string'&&t.startsWith('driver:'))?.slice(7).trim();
    if(prefix && prefix.length<240 && !/[\r\n&|<>]/.test(prefix))return {name:row.name,prefix};
  }catch{/* optional resource */}
}

export function delivery(workspace:string,request:string,driver?:{name:string;prefix:string;executable?:boolean}){
  const named=new Set(requestedOutputs(request).filter(f=>formatOf(f)!=='other').map(f=>resolve(workspace,f)));
  const kind=named.size?'':outputKind(request);
  const image=(f:string)=>f==='png'||f==='jpg';
  const accepts=(f:string)=>kind==='image'?image(f):kind===f;
  const needsDriver=driver && !/如何|怎么|讲解|教程|示例|只写|无需执行|不用运行|能否|是否|how to/i.test(request) && (kind||named.size||/绘制|画图|画一|制图|生成|导出|计算|执行|运行|求解|模拟|render|draw|export/i.test(request));
  const candidates=new Map<string,{version:string;native:boolean}>();
  const relevant=(p:string)=>named.has(resolve(workspace,p))||accepts(formatOf(p));
  const results=new Map<string,{type:string;native:boolean}>();
  let invoked=false;
  const matches=(cmd:string)=>{
    if(!driver)return true;
    const line=cmd.trim().replace(/\s+2>&1$/,'').replaceAll('/','\\').toLowerCase(),prefix=driver.prefix.replaceAll('/','\\').toLowerCase();
    if(driver.executable){
      const launch=line.match(/^(?:"([^"]+)"|(\S+))\s+(.+)$/);
      return !!launch && !/[&|;\r\n]/.test(line.replace(/"[^"\r\n]*"/g,'')) &&
        (launch[1]||launch[2]).split('\\').pop()!.replace(/\.exe$/,'')===prefix && !/^[-/\\]*(?:v|version|help|ver|h)\b/i.test(launch[3]);
    }
    return (line===prefix||line.startsWith(prefix+' '))&&!/[&|\r\n]/.test(line)&&!/^[-/\\]*(?:v|version|help|ver|h)\b/i.test(line.slice(prefix.length).trim());
  };
  function snapshot(folder=''){
    if(!kind&&!named.size)return;
    const found=new Map<string,string>();
    try{
      const dir=resolve(workspace,folder);
      if(folder&&!lstatSync(dir,{throwIfNoEntry:false})?.isDirectory())return;
      const list=readdirSync(dir,{withFileTypes:true});if(list.length>4096)return;
      for(const e of list)if(e.isFile()){
        const path=folder?folder+'/'+e.name:e.name;
        if(!relevant(path))continue;
        const s=lstatSync(resolve(workspace,path));if(s.nlink===1)found.set(path,`${s.ino}/${s.size}/${s.mtimeMs}/${s.ctimeMs}`);
      }
      return found;
    }catch{return;}
  }
  return {
    matches,
    requiresDriver:!!needsDriver,
    target:relevant,
    pending(){
      const missing=[];
      if(kind && ![...results.values()].some(r=>accepts(r.type)))missing.push(`本轮新生成并通过检查的${kind==='image'?'图片':kind}文件`);
      if(needsDriver && driver && (!invoked || [...named].some(p=>!results.get(p)?.native) || (kind && ![...results.values()].some(r=>r.native&&accepts(r.type)))))missing.push(`指定方法 ${driver.name} 的实际执行与交付证据，替代实现须明确说明`);
      return missing;
    },
    forget(path:string){const p=resolve(workspace,path);results.delete(p);candidates.delete(p);},
    confirm(path:string,write:boolean){
      const p=resolve(workspace,path),candidate=candidates.get(p);
      const folder=path.match(/^([-\w\u4e00-\u9fff]+)\//)?.[1];
      if(!relevant(path)||(!write&&(!candidate||snapshot(folder)?.get(path)!==candidate.version)))return false;
      const native=!write&&!!candidate?.native;
      results.set(p,{type:formatOf(p),native});candidates.delete(p);
      return !needsDriver||native;
    },
    accept(command:string,paths:string[],output=''){
      const native=matches(command);if(native&&(paths.length||output.trim()&&!output.startsWith('[命令完成，无输出]')))invoked=true;
      for(const path of paths)results.set(resolve(workspace,path),{type:formatOf(path),native});
      return !needsDriver||native;
    },
    async execute(name:string,args:Record<string,unknown>,checkWrite:boolean,run:()=>Promise<ToolExecResult>,verify:(path:string)=>Promise<ToolExecResult>){
      const command=name==='run_command';
      const folder=String(args.command||'').match(/^\s*cd\s+([-\w\u4e00-\u9fff]+)\s*&&\s*/)?.[1];
      const before=command && (!Array.isArray(args.outputs)||!args.outputs.length)?snapshot(folder):undefined;
      const r=await run();
      if(r.isError)return r;
      // A script or intermediate file without a validator cannot invalidate a
      // checked primary deliverable. Never waive an explicit or broken output.
      if(command && r.deferred?.length && !r.partial && !checkWrite && r.checkedPaths?.some(relevant) &&
        r.deferred.every(p=>!request.toLowerCase().includes(p.toLowerCase()) && !request.toLowerCase().includes('.'+p.split('.').at(-1)!.toLowerCase()) && !/脚本|源代码|源码|源文件|script|source code/i.test(request))){
        args.outputs=r.checkedPaths;
        return {...r,unchecked:false};
      }
      let path=(name==='write_file'||name==='edit_file') && typeof args.path==='string' && (checkWrite||relevant(args.path)) && formatOf(args.path)!=='other'?args.path:'';
      if(before){
        const changed=[...(snapshot(folder)||[])].filter(([p,v])=>before.get(p)!==v);
        if(changed.length===1){path=changed[0][0];args.outputs=[path];}
        else if(changed.length>1&&!r.partial){
          for(const [file,version] of changed){
            results.delete(resolve(workspace,file));
            candidates.set(resolve(workspace,file),{version,native:matches(String(args.command))});
          }
          return {...r,text:r.text+'\n有多个文件变更，请用 verify_artifact 单独检查本次目标，不要重新生成。'};
        }
      }
      if(!path)return r;
      const audit=await verify(path);
      return {...r,text:r.text+'\n'+(command?'[本轮变更] '+JSON.stringify(path)+' ':'')+audit.text,unchecked:audit.isError,partial:r.partial||audit.isError,verified:audit.verified,checkedPaths:command&&!audit.isError&&audit.verified?.length?[path]:r.checkedPaths};
    }
  };
}

// A succession of distinct commands and script edits can still be one stalled attempt.
export function reviewBudget(){
  let sinceProof=0,errors=0,level=0;
  return (verified:boolean,failed:boolean)=>{
    if(verified){sinceProof=errors=level=0;return '';}
    sinceProof++;errors+=Number(failed);
    if(level===0 && (errors>=3||sinceProof>=7)){
      level++;return '暂停试错。列出已有证据和缺少的最终成果。先核查已加载技能、记忆中的可用入口，选择最短可验证路径。不要重复环境探测。';
    }
    if(level===1 && (errors>=5||sinceProof>=12)){
      level++;return '仍无新增验收证据。放弃当前失败路径，缩减到满足用户硬性条件的最小实现。先验证关键产物，再补细节。不能擅自替换指定方法。';
    }
    return '';
  };
}
