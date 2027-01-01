import {createHash} from 'node:crypto';
import {hostname,release} from 'node:os';
import {classify} from './tool-memory.js';
import {formatOf} from './artifacts.js';
import type {AgenticContext} from './builtin-tools.js';

// Closed vocabulary. No paths, command strings, prompt fragments or model-authored instructions.
const launchers=['python','node','matlab','powershell','pwsh','Rscript','julia','bash','sh','java','dotnet'] as const;
export const device=createHash('sha256').update([hostname(),process.arch,process.platform,release(),process.versions.node].join('/')).digest('hex').slice(0,20);
const formats=['png','jpg','shp','json','pdf','csv','text'];
export function profile(q:string){
  if(/画图|绘制|绘图|画.{0,10}(?:图|曲线)|制图|可视化|(?:生成|渲染|导出).{0,32}(?:图片文件|为图片|为图像)|plot\b|chart\b/i.test(q))return '制图';
  if(/本机|本地环境|硬件|内存|cpu\b|gpu\b|是否安装|是否可调用|系统资源/i.test(q))return '环境';
  if(/统计|计算|分析数据|数据分析|数据处理|换算|拟合|求解|模拟/i.test(q))return '分析';
  return '';
}
function launcher(command:string){
  const first=command.trim().replace(/^cd\s+(?:\/d\s+)?(?:"[^"\r\n]+"|[^&|;\r\n]+)\s*&&\s*/i,'').match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const exe=(first?.[1]||first?.[2]||first?.[3]||'').split(/[\\/]/).pop()!.replace(/\.(?:exe|cmd|bat)$/i,'').replace(/^python3(?:\.\d+)?$/i,'python');
  return launchers.find(t=>t.toLowerCase()===exe.toLowerCase());
}
export function faultKey(name:string,text:string,command:unknown=''){
  const kind=classify(name,text);if(!kind)return '';
  const last=text.match(/^[\w.]+(?:Error|Exception):[^\n]+/gm)?.at(-1);
  const exit=text.match(/\[退出码 \d+\]/)?.[0];
  const detail=last || (kind==='命令'?[String(command).trim().split(/\s/)[0],text.split(/\r?\n/).filter(l=>l.trim() && l!==exit).at(-1),exit].join(' '):'');
  return [name,kind,detail.replace(/0x[\da-f]+|\bline \d+/gi,'#').trim().slice(0,220)].join('/');
}
type DB=NonNullable<AgenticContext['db']>;
type Recipe={method:string;success:number;attempts:number;streak:number;cost:number};
function valid(method:string){const [runtime,mode,format,...rest]=method.split('/');return !rest.length && formats.includes(format) && (/^skill-[a-f0-9]{24}$/.test(runtime)?mode==='技能入口':(launchers as readonly string[]).includes(runtime) && ['脚本','内联','隔离导入','项目导入'].includes(mode));}
function describe(r:Recipe){return `${r.success>=3 && r.success*2>r.attempts?'稳定':'候选'} ${r.method.split('/').join(' → ')} 结构校验 ${r.success}/${r.attempts}`;}
export function experience(db:DB,owner:string,kind:string,admin:boolean,request:string){
  db.run(`CREATE TABLE IF NOT EXISTS li_methods(owner TEXT,device TEXT,kind TEXT,method TEXT,success INTEGER,attempts INTEGER,streak INTEGER,cost INTEGER,updated INTEGER,PRIMARY KEY(owner,device,kind,method))`);
  db.run(`CREATE TABLE IF NOT EXISTS li_daily(owner TEXT,day TEXT,kind TEXT,tasks INTEGER,done INTEGER,calls INTEGER,errors INTEGER,ms INTEGER,reused INTEGER,partial INTEGER,PRIMARY KEY(owner,day,kind))`);
  if(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'"))db.run(`CREATE TRIGGER IF NOT EXISTS li_experience_delete AFTER DELETE ON users BEGIN DELETE FROM li_methods WHERE owner=OLD.id;DELETE FROM li_daily WHERE owner=OLD.id; END`);
  const recent=Date.now()-30*86400000;
  const rows=admin?db.all<Recipe>(`SELECT method,success,attempts,streak,cost FROM li_methods WHERE owner=? AND device=? AND kind=? AND updated>? AND success>0 AND streak<2 ORDER BY success*1.0/attempts DESC,success DESC,cost*1.0/attempts`,owner,device,kind,recent).filter(r=>valid(r.method)):[];
  const words=request.toLowerCase().match(/[a-z][a-z0-9_-]*/g)||[];
  const required=launchers.filter(t=>words.some(w=>w===t.toLowerCase()));
  const requested=formats.filter(t=>new RegExp(`\\b${t}\\b`,'i').test(request));
  const selected=rows.find(r=>{
    const [runtime,,format]=r.method.split('/');
    return !runtime.startsWith('skill-') && (required.length||requested.length||kind==='制图'&&!words.length) && (!required.length||required.some(t=>t===runtime)) && (!requested.length||requested.includes(format));
  });
  const votes=new Map<string,{ok:boolean;ms:number}>();
  let driver='',reused='';
  return {
    bindSkill(id:string,prefix:string,goal:string){
      if(!admin)return '';
      driver='skill-'+createHash('sha256').update(JSON.stringify([id,prefix])).digest('hex').slice(0,24);
      const row=rows.find(r=>r.method.startsWith(driver+'/') && (goal==='image'?/\/(png|jpg)$/.test(r.method):!!goal&&r.method.endsWith('/'+goal)));
      if(!row)return '';
      reused=row.method;
      return `本机相同技能入口已通过 ${row.method.split('/')[2]} 结构检查 ${row.success}/${row.attempts} 次，本次仍需核验。`;
    },
    prompt:selected?`[本机个人方法] ${describe(selected)}。仅作方法参考，核对当前环境及目标。候选须重新验证，不重放操作。`:'',
    forget(target:string){db.run('DELETE FROM li_methods WHERE owner=? AND device=? AND kind=?',owner,device,target);},
    observe(args:Record<string,unknown>,formatsPassed:string[],ms:number,skill=false){
      if(!admin || !Array.isArray(args.outputs))return;
      const command=String(args.command),runtime=skill?driver:launcher(command);if(!runtime)return;
      const mode=skill?'技能入口':runtime==='python'?(args.localImports?'项目导入':'隔离导入'):/\s-(?:e|c|batch|command)\s/i.test(command)?'内联':'脚本';
      for(const path of args.outputs){
        if(typeof path!=='string')continue;
        const format=formatOf(path),method=`${runtime}/${mode}/${format}`;
        if(!valid(method))continue;
        const prev=votes.get(method);
        votes.set(method,{ok:formatsPassed.filter(f=>f===format).length===args.outputs.filter(p=>typeof p==='string' && formatOf(p)===format).length,ms:ms+(prev?.ms||0)});
      }
    },
    commit(done:boolean,calls:number,errors:number,ms:number,partial:boolean,eligible:boolean){
      const now=Date.now(),day=new Date(now+8*3600000).toISOString().slice(0,10);
      if(eligible)for(const [method,v] of votes){
        db.run(`INSERT INTO li_methods VALUES(?,?,?,?,?,1,?,?,?) ON CONFLICT(owner,device,kind,method) DO UPDATE SET
          success=success+excluded.success,attempts=attempts+1,streak=CASE WHEN excluded.success=1 THEN 0 ELSE streak+1 END,cost=cost+excluded.cost,updated=excluded.updated`,owner,device,kind,method,+v.ok,+!v.ok,v.ms,now);
      }
      db.run('DELETE FROM li_methods WHERE owner=? AND updated<?',owner,recent);
      if(!calls||!eligible)return;
      db.run(`INSERT INTO li_daily VALUES(?,?,?,1,?,?,?,?,?,?) ON CONFLICT(owner,day,kind) DO UPDATE SET tasks=tasks+1,done=done+excluded.done,calls=calls+excluded.calls,errors=errors+excluded.errors,ms=ms+excluded.ms,reused=reused+excluded.reused,partial=partial+excluded.partial`,owner,day,kind,+done,calls,errors,ms,Number(votes.get(reused)?.ok===true || (!!selected && votes.get(selected.method)?.ok===true)),+partial);
      db.run("DELETE FROM li_daily WHERE owner=? AND day<date(?,'-89 days')",owner,day);
    },
    report(){
      const lines=['## 本机方法与每日工具任务（北京时间）',''];
      if(admin)for(const r of db.all<Recipe & {kind:string}>('SELECT * FROM li_methods WHERE owner=? AND device=? AND success>0 AND updated>? ORDER BY updated DESC LIMIT 12',owner,device,recent)){
        if(valid(r.method))lines.push(`- ${r.kind} · ${describe(r)}${r.streak>=2?' · 已停用':''}`);
      }
      for(const r of db.all<any>('SELECT day,sum(tasks) n,sum(done) ok,sum(calls) calls,sum(errors) errors,sum(ms) ms,sum(reused) reused,sum(partial) partial FROM li_daily WHERE owner=? GROUP BY day ORDER BY day DESC LIMIT 14',owner))lines.push(`- ${r.day} · 完成 ${r.ok}/${r.n}，部分 ${r.partial}，调用 ${r.calls}，错误 ${r.errors}，平均 ${Math.round(r.ms/r.n)}ms，推荐方法再验证通过 ${r.reused}`);
      return lines;
    }
  };
}
