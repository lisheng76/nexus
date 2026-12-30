import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgenticLoop } from '../plugins/agents/src/agentic/loop.ts';
import { BUILTIN_TOOLS, execMcpTool,loadMcpToolBindings } from '../plugins/agents/src/agentic/builtin-tools.ts';
import { getMcpPool } from '../plugins/agents/src/agentic/mcp-client.ts';
import { toolMemory } from '../plugins/agents/src/agentic/tool-memory.ts';
import { LiveInput } from '../plugins/agents/src/adapters.ts';

const tool = (name, args) => ({type:'function',function:{name,arguments:JSON.stringify(args)}});
const message = (content, ...tool_calls) => Response.json({choices:[{message:{content,tool_calls}}]});
async function fixture(t, reply) {
  const workspace = await mkdtemp(join(tmpdir(),'li-test-'));
  t.after(()=>rm(workspace,{recursive:true,force:true}));
  const events=[];
  t.mock.method(globalThis,'fetch',async (_, init)=>reply(JSON.parse(init.body),init.signal));
  const run = (extra={}) => runAgenticLoop({baseUrl:'https://example.invalid',apiKey:'',model:'test',
    prompt:'test',history:[],systemPrompt:'',ctx:{workspace},timeoutMs:10000,maxIterations:5,
    onTextDelta(){},onThinkingDelta(){},onToolStart(){},onToolEnd(...args){events.push(args)},...extra});
  return {workspace,events,run};
}

test('two workers overlap, edit copies, run real code and preserve parent and result order',async t=>{
  let active=0, peak=0, reports, schemas=[];
  const {workspace,run,events}=await fixture(t,async ({messages,tools})=>{
    const names=tools.map(t=>t.function.name);
    const results=messages.filter(m=>m.role==='tool');
    if(names.includes('delegate')) {
      if(!results.length) return message('',...['left','right'].map(task=>tool('delegate',{mode:'run',task,files:['input.js']})));
      reports=results; return message('done');
    }
    schemas.push(names);
    if(results.length) return message(results.at(-1).content);
    peak=Math.max(peak,++active);
    await new Promise(r=>setTimeout(r,30)); active--;
    const label=messages[1].content.split('\n')[0];
    return message('',tool('read_file',{path:'input.js'}),tool('edit_file',{path:'input.js',oldString:'original',newString:label}),
      tool('write_file',{path:'main.js',content:'require("./input.js")'}),tool('run_command',{command:'node main.js'}));
  });
  await writeFile(join(workspace,'input.js'),'console.log("original")');
  const result=await run({ctx:{workspace,userRole:'superadmin'}});
  assert.equal(result.stopReason,'stop');assert.equal(peak,2);
  assert.deepEqual(events.filter(e=>e[3]),[]);
  assert.equal(new Set(events.map(e=>e[0])).size,10);
  assert.ok(schemas.every(s=>!s.includes('memory_save')&&!s.includes('delegate')&&!s.includes('web_search')));
  assert.match(reports[0].content,/left/);assert.match(reports[1].content,/right/);
  assert.equal(await readFile(join(workspace,'input.js'),'utf8'),'console.log("original")');
  assert.equal((await readdir(workspace)).length,3);
});

test('no permission escalation or recursive tools even for fabricated calls',async t=>{
  const {run,events}=await fixture(t,({messages,tools})=>{
    if(messages.length>2) return message('checked');
    if(tools.some(t=>t.function.name==='delegate')) return message('',tool('delegate',{task:'run',mode:'run'}),tool('delegate',{task:'edit',mode:'work'}),tool('delegate',{task:'copy',mode:'work',files:['../outside']}));
    return message('',tool('run_command',{command:'echo forbidden'}),tool('delegate',{task:'nested'}),tool('write_file',{path:'../bad',content:'bad'}));
  });
  await run();assert.equal(events.filter(e=>e[3]).length,5);
});

test('invalid writes never erase data, nonzero command exit is a failure and IDs match',async t=>{
  let followup;
  const {workspace,run,events}=await fixture(t,({messages})=>{
    if(messages.length===2) return message('',tool('write_file',{path:'a'}),tool('run_command',{command:'node -e "process.exit(3)"'}));
    followup=messages;return message('failed safely');
  });
  await writeFile(join(workspace,'a'),'keep');await run({ctx:{workspace,userRole:'superadmin'}});
  assert.equal(await readFile(join(workspace,'a'),'utf8'),'keep');
  assert.deepEqual(events.map(e=>e[3]),[true,true]);
  assert.deepEqual(followup[2].tool_calls.map(c=>c.id),followup.slice(3).map(m=>m.tool_call_id));
  assert.ok(followup.slice(3).every(m=>m.content.includes('工具失败')));
});

test('retry transient failure with tools intact, never replay partial streamed text',async t=>{
  let count=0;
  const {run}=await fixture(t,({tools})=>{
    count++;if(count===1)return new Response('',{status:503});
    if(!tools?.length) return message('unexpected');
    return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
  });
  assert.equal((await run()).stopReason,'error');assert.equal(count,2);
});

test('live input preserves completed tools, skips stale actions and drains in order',async t=>{
  const live=new LiveInput('u');let rounds=0;
  const {run,workspace}=await fixture(t,({messages})=>{
    if (++rounds===1) return message('',tool('write_file',{path:'first',content:'keep'}),tool('write_file',{path:'obsolete',content:'skip'}));
    assert.deepEqual(messages.slice(-2).map(m=>m.content),['second','third']);
    assert.equal(messages.filter(m=>m.role==='tool').length,2);
    return message('done');
  });
  const r=await run({live,onToolStart(){
    assert.equal(live.offer('other',async()=>({text:'wrong'})),false);
    for(const text of ['second','third'])live.offer('u',async()=>({text}));
  }});
  assert.equal(r.text,'done');assert.deepEqual(await readdir(workspace),['first']);
  assert.equal(live.offer('u',async()=>({text:'late'})),false);
});

test('stalled successful writes end in one tool-free answer, verified work runs only once',async t=>{
  let n=0;
  const {run,events}=await fixture(t,({tools})=>{
    n++;return tools?message('',tool('write_file',{path:'result',content:'ok'})):message('done');
  });
  assert.equal((await run()).text,'done');assert.equal(n,4);
  assert.equal(events.filter(e=>e[2].includes('已跳过')).length,2);
});

test('save once, identify conflicts and reuse the verified correction',async()=>{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE memories(id,title,content,tags_json,scope,owner_user_id,enabled,created_at,updated_at);CREATE TABLE resource_grants(resource_type,resource_id,user_id,granted)');
  const ctx={userId:'a',db:Object.fromEntries(['get','run','all'].map(k=>[k,(q,...args)=>db.prepare(q)[k](...args)]))};
  const call=(name,args)=>BUILTIN_TOOLS.find(t=>t.name===name).exec(ctx,args);
  const args={title:'editor',content:'one'};
  await call('memory_save',args);await call('memory_save',args);
  assert.equal((await call('memory_save',{...args,content:'different'})).isError,true);
  const rows=db.prepare('select id from memories').all();assert.equal(rows.length,1);
  await call('memory_update',{id:rows[0].id,content:'two'});
  assert.match((await call('memory_search',{query:'editor'})).text,/two/);db.close();
});

test('private memory stays private for admin, grant types and MCP caches are independent, revocation stops calls',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  sql.exec(`CREATE TABLE resource_grants(resource_type,resource_id,user_id,granted);
    CREATE TABLE memories(id,title,content,tags_json,scope,owner_user_id,enabled,created_at,updated_at);
    CREATE TABLE mcp_servers(id,scope,owner_user_id,enabled,updated_at,transport);
    INSERT INTO memories VALUES('same','note','privateNote','[]','user','a',1,'','');
    INSERT INTO resource_grants VALUES('skill','same','b',1);
    INSERT INTO mcp_servers VALUES('same','user','a',1,'v','http');`);
  const db=Object.fromEntries(['get','run','all'].map(k=>[k,(q,...args)=>sql.prepare(q)[k](...args)]));
  const ctx={userId:'b',userRole:'superadmin',db};
  const call=(name,args)=>BUILTIN_TOOLS.find(t=>t.name===name).exec(ctx,args);
  assert.doesNotMatch((await call('memory_search',{})).text,/privateNote/);
  db.run("INSERT INTO resource_grants VALUES('memory','same','b',1)");
  assert.match((await call('memory_search',{})).text,/privateNote/);
  assert.ok((await call('memory_update',{id:'same',content:'changed'})).isError);
  db.run('DELETE FROM resource_grants');assert.doesNotMatch((await call('memory_search',{})).text,/privateNote/);
  const pool=getMcpPool();let discoveries=0,executions=0;
  t.mock.method(pool,'listTools',async()=>{discoveries++;return [{name:'lookup'}]});
  t.mock.method(pool,'callTool',async()=>{executions++;return 'ok'});
  const bind=async principal=>(await loadMcpToolBindings([{principal,resource:'same',name:'svc',transport:'http',revision:'v'}]))[0];
  const a=await bind('a'),b=await bind('b');await bind('b');assert.equal(discoveries,2);
  assert.ok((await execMcpTool(a,{},ctx)).isError);
  db.run("INSERT INTO resource_grants VALUES('mcp','same','b',1)");
  assert.ok(!(await execMcpTool(b,{},ctx)).isError);
  db.run('DELETE FROM resource_grants');assert.ok((await execMcpTool(b,{},ctx)).isError);assert.equal(executions,1);
});

test('user Markdown merges sessions, remembers recovery, preserves notes, retires and forgets',async t=>{
  const {workspace}=await fixture(t,()=>message('ok'));
  const ctx={memoryRoot:workspace,userId:'u',workspace};
  const first=toolMemory(ctx), second=toolMemory(ctx);
  first.record('edit_file','oldString 在文件中未找到 private-data',true,'secret-path');
  assert.equal(toolMemory(ctx).prompt,'');
  second.record('edit_file','oldString 在文件中未找到',true,'secret-path');
  second.record('read_file','private-data',false);
  second.record('edit_file','ok',false,'secret-path');
  first.record('web_search','HTTP 429 rate limit',true);
  const path=join(workspace,'li-tool-memory.md');
  const text=await readFile(path,'utf8');
  assert.match(text,/edit_file \| 匹配 \| 2 \| 1/);
  assert.doesNotMatch(text,/private-data|secret-path|web_search/);
  await writeFile(path,text+'USER_NOTE\n');
  const current=toolMemory(ctx);
  assert.match(current.prompt,/read_file/);assert.doesNotMatch(current.prompt,/USER_NOTE/);
  current.record('edit_file','ok',false);current.record('edit_file','ok',false);
  assert.equal(toolMemory(ctx).prompt,'');
  const retired=await readFile(path,'utf8');assert.match(retired,/暂停/);assert.match(retired,/USER_NOTE/);
  await writeFile(path,retired.replace(/\d{4}-\d\d-\d\d/,'2000-01-01'));
  toolMemory(ctx);assert.doesNotMatch(await readFile(path,'utf8'),/edit_file/);
});

test('repeated errors are stopped, recorded without raw data and recalled next turn',async t=>{
  let requests=0, prompt='';
  const {workspace,events,run}=await fixture(t,({messages})=>{
    prompt=messages[0].content;
    return ++requests<=3 ? message('',tool('read_file',{path:'secret-missing.txt'})) : message('stop');
  });
  const ctx={workspace,memoryRoot:workspace,userId:'u'};
  await run({ctx});assert.match(events[2][2],/已跳过/);
  await run({ctx});assert.match(prompt,/近期重复错误提示/);assert.doesNotMatch(prompt,/secret-missing/);
  const path=join(workspace,'li-tool-memory.md');
  assert.match(await readFile(path,'utf8'),/read_file \| 路径 \| 2/);
  await writeFile(path,'personal file');assert.equal(toolMemory(ctx),undefined);
  assert.equal(await readFile(path,'utf8'),'personal file');
});
