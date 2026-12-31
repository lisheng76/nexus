// Vendor Python launchers can reset PYTHONPATH and append an empty directory.
// Preserve vendor libraries, argv and cwd. Do not reinterpret compound shell commands.
export function isolatedLauncher(command:string){
  const m=command.match(/^("(?:[^"\r\n&|<>]*[\\/])?python[-_][\w.-]+\.(?:bat|cmd)"|python[-_][\w.-]+\.(?:bat|cmd))\s+(.+)$/i);
  if(!m||/[&|<>^%!\r\n]/.test(command))return command;
  const init="import sys,os;sys.path[:]=[p for p in sys.path if p and os.path.normcase(os.path.realpath(p))!=os.path.normcase(os.path.realpath(os.getcwd()))];";
  if(/^-c "[^"\r\n]+"$/.test(m[2]))return `${m[1]} -c "${init}${m[2].slice(4)}`;
  if(!/^(?:"[\w. :\\/-]+\.py"|[\w.\\/-]+\.py)(?:\s+(?:"[\w. :\\/#-]+"|[\w.:\\/#-]+))*$/i.test(m[2]))return command;
  return `${m[1]} -c "${init}import runpy;sys.argv.pop(0);runpy.run_path(sys.argv[0],run_name='__main__')" ${m[2]}`;
}

export function shellAdvice(){
  return process.platform==='win32'?'命令在工作区根目录由 Windows cmd.exe 执行。用 write_file 写脚本，禁止用 heredoc 或把多行代码塞进 -c，避免 Unix 管道。':'在工作区根目录执行。多行程序先用 write_file 保存为脚本。';
}

// An explicit runtime in an execution request must be seen at the executable
// position. A filename, example snippet or echo is not execution evidence.
export function runtimeRequest(request:string){
  const name=request.match(/^(?:请|帮我|请帮我)?(?:用|使用|调用)?\s*(python3?|matlab|node|julia|rscript|pwsh|powershell)\s*(?=计算|绘制|生成|运行|求解|模拟|执行)/i)?.[1];
  if(!name||/示例|代码|脚本怎么|如何|不要|不用|只写|教程|解释|讲解|不执行|无需|是否/.test(request))return;
  return {name,prefix:name,executable:true};
}
