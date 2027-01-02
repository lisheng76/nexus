// Vendor Python launchers can reset PYTHONPATH and append an empty directory.
// Preserve vendor libraries, argv and cwd. Do not reinterpret compound shell commands.
export function isolatedLauncher(command:string):string{
  const simple=command.replace(/\s+2>&1\s*$/,'');
  if(simple!==command&&!/[&|<>]/.test(simple)){
    const isolated=isolatedLauncher(simple);
    return isolated===simple?command:isolated+' 2>&1';
  }
  const m=command.match(/^("(?:[^"\r\n&|<>]*[\\/])?python[-_][\w.-]+\.(?:bat|cmd)"|python[-_][\w.-]+\.(?:bat|cmd))\s+(.+)$/i);
  if(!m||/[&|<>^%!\r\n]/.test(command))return command;
  const init="import sys,os;sys.path[:]=[p for p in sys.path if p and os.path.normcase(os.path.realpath(p))!=os.path.normcase(os.path.realpath(os.getcwd()))];";
  if(/^-c "[^"\r\n]+"$/.test(m[2]))return `${m[1]} -c "${init}${m[2].slice(4)}`;
  if(!/^(?:"[\w. :\\/-]+\.py"|[\w.\\/-]+\.py)(?:\s+(?:"[\w. :\\/#-]+"|[\w.:\\/#-]+))*$/i.test(m[2]))return command;
  return `${m[1]} -c "${init}import runpy;sys.argv.pop(0);runpy.run_path(sys.argv[0],run_name='__main__')" ${m[2]}`;
}

export function shellAdvice(){
  return process.platform==='win32'?'所有工具共享当前会话工作区：优先使用工作区相对路径，用 write_file 写脚本，禁止 heredoc 或把多行代码塞进 -c（Windows 下多行 run_command 会被拒绝），执行脚本用单行命令，避免 Unix 管道。':'所有工具共享当前会话工作区：优先使用工作区相对路径，多行程序先用 write_file 保存为脚本，再用单行命令执行。';
}

// Limit only an ordinary foreground GET. Do not modify uploads, downloads,
// scripts, pipelines, explicit deadlines or requests to wait.
export function boundedLookup(command:string,request:string){
  if(/等待|慢速|下载|上传|传输|超时|轮询|timeout|curl|download|wait/i.test(request))return command;
  if(!/^curl(?:\.exe)?(?:\s+-[fsSL]+)*\s+"https?:\/\/[^"\r\n<>`$%!^]+"(?:\s+2>&1)?$/i.test(command))return command;
  return command.replace(/^curl(?:\.exe)?/i,'$& --connect-timeout 4 --max-time 10');
}

// One preflight per task for model-generated serial network scripts. Allow
// an intentional slow operation on resubmission or when explicitly requested.
export function retrievalBudget(request:string){
  const scripts=new Set<string>();let warned=false;
  const network=(s:string)=>/urlopen\(|requests\.get\(|httpx\.get\(|overpass-api\./i.test(s);
  const expensive=(s:string)=>/timeout\s*[=:]\s*(?:[3-9]\d|\d{3,})\b|time\.sleep\(|for .{1,50} in /i.test(s)&&!/ThreadPool|asyncio\.gather|concurrent\.futures/.test(s);
  return {
    save(path:string,content:string){
      if(!/\.py$/i.test(path))return;
      const name=path.split(/[\\/]/).at(-1)!;
      if(network(content)&&expensive(content))scripts.add(name);else scripts.delete(name);
    },
    review(command:string,seconds:number){
      if(warned||seconds<=60||/等待|长时间|完整下载|批量下载|轮询|按原样|原样执行|分钟|小时内|wait for/i.test(request))return '';
      if(!(network(command)&&expensive(command))&&![...scripts].some(s=>command.includes(s)))return '';
      warned=true;
      return '检测到可能持续数分钟的串行网络抓取，本次尚未执行。先用小范围请求确认可用性，设置单次连接和读取超时，复用已有数据。遵守服务限额，独立来源限并发，分批保存结果。优先取得必要图层和主体数据。确需长时间运行可按原参数再次提交。';
    }
  };
}

// An explicit runtime in an execution request must be seen at the executable
// position. A filename, example snippet or echo is not execution evidence.
export function runtimeRequest(request:string){
  const name=request.match(/^(?:请|帮我|请帮我)?(?:用|使用|调用)?\s*(python3?|matlab|node|julia|rscript|pwsh|powershell)\s*(?=计算|绘制|生成|运行|求解|模拟|执行)/i)?.[1];
  if(!name||/示例|代码|脚本怎么|如何|不要|不用|只写|教程|解释|讲解|不执行|无需|是否/.test(request))return;
  return {name,prefix:name,executable:true};
}
