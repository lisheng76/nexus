import {cpus,totalmem,freemem,release,uptime} from 'node:os';

export function beijingDay(now=Date.now()){return new Date(now+8*3600000).toISOString().slice(0,10);}
// Keep endpoint evidence in memory only. Never repeat a URL with credentials or query parameters.
export function sourceChecks(){
  const failed=new Set<string>(),seen=new Set<string>();
  function hosts(text:string){
    const result=new Set<string>();
    for(const token of text.match(/https?:\/\/[a-z0-9.-]+/gi)||[]){
      try{result.add(new URL(token).hostname.toLowerCase());}catch{/* malformed */}
    }
    return result;
  }
  return {
    clear(){failed.clear();seen.clear();},
    observe(tool:string,error:boolean,output:string,command:unknown){
      if(tool==='web_search' && !error)for(const host of hosts(output))seen.add(host);
      if(tool!=='run_command')return;
      if(error || /timed? out|timeout|ECONN|fetch failed|请求失败|超时/i.test(output)){
        for(const host of hosts(String(command)+'\n'+output))failed.add(host);
      }else if(output.trim() && !output.startsWith('[命令完成'))for(const host of hosts(String(command)))seen.add(host);
    },
    get pending(){return [...failed].some(h=>!seen.has(h));},
    unsupported(line:string){
      if(/未能|无法|失败|未使用|未获取|超时|不可用|未核实|failed|timeout/i.test(line))return false;
      return [...hosts(line)].some(h=>failed.has(h)&&!seen.has(h));
    }
  };
}
// Recognize explicit output names only, never convert references to input files into write instructions.
export function requestedOutputs(request:string){
  if(/不要|禁止|无需|如何|怎么|示例|举例|如果|是否|能否|解释|教程|do not|how to/i.test(request))return [];
  const paths=new Set<string>();
  for(const clause of request.split(/[；;。\n]/)){
    const match=clause.match(/(?:保存为|另存为|写入到|导出为|输出到|创建文件|新建文件|save as|export to)\s*[:：]?\s*(.+)/i)
      ??clause.match(/生成(?:文件)?\s*[:：]?\s*(.+)/);
    if(!match)continue;
    for(const part of match[1].split(/[、,，]|\s+(?:和|及|and)\s+/i)){
      const path=part.trim().match(/^[`“"']?([\w\u4e00-\u9fff./-]+\.[a-zA-Z0-9]{1,10})(?=[`”"'\s]|$)/)?.[1];
      if(!path || path.includes('..') || path.startsWith('/'))break;
      paths.add(path);
    }
  }
  return [...paths].slice(0,12);
}
export function simpleHostRequest(request:string){
  return /^(?:请|帮我|请帮我)?(?:显示|查看|查询|看看|查一下)?(?:当前|现在)?(?:本机|本地|这台电脑|系统)?(?:当前)?(?:的)?(?:硬件信息|内存使用情况|内存占用情况|内存使用率|CPU型号|逻辑核数|系统运行时间)(?:是多少|如何)?[。？?]?$/i.test(request.replace(/\s/g,''));
}
export function hostSnapshot(){
  const cores=cpus(),total=totalmem(),free=freemem(),used=total-free;
  const gib=(n:number)=>(n/1073741824).toFixed(2);
  return `本机系统 ${process.platform} ${release()} ${process.arch}\nCPU ${cores[0]?.model||'型号不可用'}，${cores.length} 个逻辑核\n内存总计 ${gib(total)} GiB，空闲 ${gib(free)} GiB，总量减空闲 ${gib(used)} GiB（${(100*used/total).toFixed(1)}%，可能含缓存）\n系统已运行 ${(uptime()/3600).toFixed(1)} 小时。`;
}

// Only compare an unambiguous, complete hourly series. Never infer missing samples.
export function hourlySeries(text:string){
  const values=new Map<number,number>();
  for(const m of text.matchAll(/^\s*\|\s*(\d{1,2}):00\s*(AM|PM)?\s*\|\s*(-?\d+(?:\.\d+)?)\s*(?:°([CF])|℃)\s*\|/gim)){
    const hour=m[2]?Number(m[1])%12+(m[2].toUpperCase()==='PM'?12:0):Number(m[1]);
    if(hour>23||values.has(hour))return;
    values.set(hour,m[4]?.toUpperCase()==='F'?(Number(m[3])-32)*5/9:Number(m[3]));
  }
  if(values.size!==24)return;
  return Array.from({length:24},(_,h)=>values.get(h)!);
}
export function checkSeries(text:string,series:number[]){
  const round=(n:number)=>Number(n.toFixed(1));
  const max=Math.max(...series),min=Math.min(...series);
  const issues=new Set<string>();
  for(const line of text.split('\n')){
    if(/体感|预警|温差|历史|昨日|明天/.test(line))continue;
    for(const m of line.matchAll(/(-?\d+(?:\.\d+)?)\s*(?:℃|°C)/gi)){
      const n=Number(m[1]),margin=m[1].includes('.')?0.051:0.51;
      const label=line.slice(0,m.index).replace(/[*_]/g,'').match(/(最高|最低)(?:气温|温度|温)?\s*(?:约为|为|约|[:：])?\s*$/);
      const extreme=label?.[1]==='最高'?max:min;
      if(n>max+margin||n<min-margin || (label && Math.abs(n-extreme)>margin))issues.add((label?.[1]||'')+m[0]);
    }
  }
  return issues.size?`逐小时表换算后最低 ${round(min)}℃，最高 ${round(max)}℃。数值或极值标注 ${[...issues].slice(0,5).join('、')} 未获该表支持。`:'';
}
