import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skillLearning } from '../plugins/agents/src/agentic/skill-learning.ts';
import { runAgenticLoop } from '../plugins/agents/src/agentic/loop.ts';
import { personalPolicy } from '../plugins/agents/src/agentic/personal-policy.ts';
import { adaptation } from '../plugins/agents/src/agentic/adaptation.ts';
import {failureAdvice,onlineLearning} from '../plugins/agents/src/agentic/online-learning.ts';
import {repairContext} from '../plugins/agents/src/agentic/context-selection.ts';
import {classify} from '../plugins/agents/src/agentic/tool-memory.ts';

test('a partial retry is not credited as a verified repair in procedural memory',async t=>{
  const {ctx,db}=fixture(t);
  const {BUILTIN_TOOLS}=await import('../plugins/agents/src/agentic/builtin-tools.ts');
  let n=0;
  t.mock.method(BUILTIN_TOOLS.find(b=>b.name==='web_search'),'exec',async()=>++n%2?{isError:true,text:'搜索失败：未提供所需事实'}:{isError:false,text:'Title: 北方博物馆\nURL: https://museum.example/info\n地址：沈阳市和平区文化路12号。'+(n===4?'电话：024-12345678':'')});
  const run=()=>runAgenticLoop({ctx,history:[],prompt:'北方博物馆的地址和电话',baseUrl:'https://example.invalid',model:'mock',apiKey:'',onToolStart(){},onToolEnd(){},onTextDelta(){},onThinkingDelta(){}});
  await run();
  const latest=()=>db.get('SELECT outcome,tools FROM li_task_metrics ORDER BY id DESC LIMIT 1');
  assert.equal(latest().outcome,'未确认');assert.equal(JSON.parse(latest().tools)._trace.steps[0].repairedBy,undefined);
  assert.equal(db.get('SELECT verified FROM li_task_memory').verified,0);
  await run();assert.equal(latest().outcome,'完成');assert.equal(JSON.parse(latest().tools)._trace.steps[0].repairRound,2);
  assert.equal(db.get('SELECT verified FROM li_task_memory').verified,1);
});

test('repair after a local edit uses the new line and the exact input even with an absolute command',()=>{
  assert.match(failureAdvice('AssertionError: Choose a fresh output stem'),/未占用/);
  assert.match(failureAdvice('指定下一点或 [圆弧]'),/结束空行/);
  const live=onlineLearning(tmpdir()),path=join(tmpdir(),'map.py');
  const error=`File "${path}", line 2\nImportError: cannot import name 'BadSymbol' from 'qgis.core' (/apps/qgis/core/__init__.py)\n[退出码 1]`;
  assert.equal(classify('run_command','File "/session-workspaces/x.py"\n'+error),'接口');
  live.edited('map.py','first\nold');live.edited('map.py','first\nnewLine',true);
  assert.match(live.diagnose(`python "${path}"`,error,'x'),/只读检查模块.*newLine/s);
  live.edited('map.py','first\nfixed',true);assert.ok(live.changedInput('x','python map.py'));
  assert.equal(live.diagnose('python map.py',error.replace(path,join(tmpdir(),'other','map.py'))),'');
});

test('verified recovery after edit immediately feeds the next request without storing content',async t=>{
  const {ctx,db}=fixture(t);
  const calls=[['write_file',{path:'repair.cjs',content:'const a = ;'}],['run_command',{command:'node repair.cjs',outputs:['out.json']}],
    ['edit_file',{path:'repair.cjs',oldString:'const a = ;',newString:`require('fs').writeFileSync('out.json','[7]')`}],['run_command',{command:'node repair.cjs',outputs:['out.json']}]];
  const inputs=[];
  t.mock.method(globalThis,'fetch',async(_,init)=>{
    inputs.push(JSON.parse(init.body).messages.at(-1).content);
    const next=calls.shift();return Response.json({choices:[{message:next?{tool_calls:[{function:{name:next[0],arguments:JSON.stringify(next[1])}}]}:{content:'已完成'}}]});
  });
  await runAgenticLoop({ctx,history:[],prompt:'生成 out.json',baseUrl:'https://example.invalid',model:'mock',apiKey:'',onToolStart(){},onToolEnd(){},onTextDelta(){},onThinkingDelta(){}});
  assert.match(inputs[2],/本轮脚本定位/);
  const row=db.get('SELECT outcome,tools FROM li_task_metrics');assert.equal(row.outcome,'完成');
  const trace=JSON.parse(row.tools)._trace;
  assert.equal(trace.steps[1].repairRound,4);assert.ok(trace.transfer.events.some(e=>e.action==='edit_file'&&e.verified));
  const p=personalPolicy(ctx,'生成 different.json');p.planner.start();p.round();p.observe('run_command',true,'SyntaxError','',5,'x');
  assert.match(p.planner.batch(true,false,false),/候选.*edit_file/);
  assert.doesNotMatch(row.tools,/repair.cjs|out.json|writeFileSync/);
});

test('first failure recalls only matching own resources once, no shared or cross-user recall',t=>{
  const {ctx,db}=fixture(t);
  db.run('ALTER TABLE skills ADD COLUMN description TEXT');
  db.run('CREATE TABLE memories(id,title,content,scope,owner_user_id,enabled,updated_at)');
  db.run("INSERT INTO memories VALUES ('id1','QGIS ImportError','verified hint','user','u',1,1),('id2','QGIS ImportError','private other','user','other',1,1)");
  const error="ImportError: cannot import name 'BadSymbol'";
  const read=repairContext(ctx,'QGIS 绘图','');const hint=read(error);
  assert.match(hint,/verified hint/);assert.doesNotMatch(hint,/private other/);assert.equal(read(error),'');
  assert.equal(repairContext({...ctx,shared:true},'QGIS 绘图','')(error),'');
  assert.equal(repairContext(ctx,'QGIS 绘图','[id1]')(error),'');
});

test('task memory separates pitfalls from verified repairs, scopes by goal, and retires regressions',t=>{
  const {ctx,db}=fixture(t),q='QGIS 绘制地图保存为图片文件';
  const trial=(ok)=>{
    const p=personalPolicy(ctx,q);p.round();p.observe('run_command',true,"ImportError: cannot import name 'SecretName'",'',1,'key');
    if(ok){p.round();p.observe('run_command',false,'ok','',1,'changed');p.resolveStep('key','run_command',true);}
    p.adaptive.trace.delivery={total:1,verified:Number(ok),recovered:Number(ok)};p.finish(!ok,ok?'完成':'未确认');
  };
  trial(false);assert.match(personalPolicy(ctx,q).prompt,/易错点，尚无验证修复/);
  trial(true);assert.match(personalPolicy(ctx,q).prompt,/已验证恢复 1 次/);
  assert.doesNotMatch(personalPolicy(ctx,q.replace('QGIS','AutoCAD')).prompt,/相似任务记忆/);
  assert.doesNotMatch(personalPolicy({...ctx,userId:'second'},q).prompt,/相似任务记忆/);
  assert.doesNotMatch(JSON.stringify(db.all('SELECT * FROM li_task_memory')),/SecretName/);
  trial(false);trial(false);assert.doesNotMatch(personalPolicy(ctx,q).prompt,/相似任务记忆/);
  personalPolicy(ctx,'回退个人策略 制图');assert.equal(db.get('SELECT count(*) AS n FROM li_task_memory').n,0);
});

test('same-turn diagnosis follows script content across renames and unlocks corrected input',()=>{
  const live=onlineLearning('.');
  live.edited('a.py','first\nbroken(\n');
  assert.match(live.diagnose('python a.py','File "a.py", line 2\nSyntaxError: invalid syntax\n[退出码 1]'),/第 2 行.*[\s\S]*broken/);
  live.edited('b.py','first\nbroken(\n');
  assert.ok(live.unchanged('python b.py'));
  assert.equal(live.unchanged('python -I b.py'),false);
  live.edited('b.py','print(1)');assert.equal(live.unchanged('python b.py'),false);
  assert.equal(live.diagnose('python b.py','File "external.py", line 1\nSyntaxError\n[退出码 1]'),'');
  assert.deepEqual(live.metrics(),{changes:0,repairs:0,diagnosed:1,avoided:1});
});

test('kept policies roll back after two degraded windows even without consecutive failures',t=>{
  const {ctx,db}=fixture(t);
  function task(ok,partial=false){const p=personalPolicy(ctx,'修改');p.observe('edit_file',!ok,'');p.adaptive.trace.partial=partial;p.finish(!ok);}
  const state=()=>JSON.parse(db.get('SELECT state FROM li_personal_policy').state);
  for(const ok of [false,false,true,true,true,true])task(ok);
  assert.equal(state().phase,'kept');
  const canceled=personalPolicy(ctx,'修改');canceled.observe('edit_file',true,'');canceled.finish(true,'中止');
  for(let i=0;i<2;i++){
    task(true,true);assert.equal(db.get('SELECT outcome FROM li_task_metrics ORDER BY id DESC').outcome,'未确认');
    task(true);task(true);
    if(!i)assert.equal(state().regressions,1);
  }
  assert.deepEqual(state().current,[]);assert.match(state().reason,/窗口/);
});

test('driver feedback is scoped to this user, launcher, goal and verified outcomes',t=>{
  const {ctx,db}=fixture(t);
  const open=(userId='u')=>personalPolicy({...ctx,userId},'绘制曲线');
  function sample(ok){const p=open();p.methods.bindSkill('skl_test','private command','image');p.observe('run_command',!ok,'');p.methods.observe({outputs:['personal.png']},ok?['png']:[],20,true);p.finish(!ok);}
  sample(true);assert.match(open().methods.bindSkill('skl_test','private command','image'),/1\/1/);
  assert.equal(open('v').methods.bindSkill('skl_test','private command','image'),'');
  assert.equal(open().methods.bindSkill('skl_test','other','image'),'');
  assert.equal(open().methods.bindSkill('skl_test','private command','pdf'),'');
  assert.doesNotMatch(JSON.stringify(db.all('SELECT * FROM li_methods')),/private command|personal.png/);
  sample(false);sample(false);assert.equal(open().methods.bindSkill('skl_test','private command','image'),'');
});

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'li-skill-'));
  const sql=new DatabaseSync(':memory:');
  t.after(()=>{sql.close();rmSync(root,{recursive:true,force:true});});
  sql.exec(`CREATE TABLE skills(id TEXT PRIMARY KEY, name, scope, owner_user_id, content, updated_at, enabled INTEGER);
    CREATE TABLE resource_grants(resource_type,resource_id,user_id,granted INTEGER);
    INSERT INTO skills VALUES ('skl_test','sample','user','u','Run check.js first.','initial',1);`);
  const db={dataDir:root,...Object.fromEntries(['get','run','all'].map(k=>[k,(q,...args)=>sql.prepare(q)[k](...args)])),
    transaction(fn){sql.exec('BEGIN IMMEDIATE');try{const r=fn();sql.exec('COMMIT');return r;}catch(e){sql.exec('ROLLBACK');throw e;}}};
  const ctx={db,userId:'u',userRole:'superadmin',workspace:root,memoryRoot:root};
  const row=()=>db.get('SELECT * FROM skills');
  const start=(prompt)=>{const l=skillLearning(ctx,prompt);l.load(row());return l;};
  return {ctx,db,row,start,mirror:join(root,'skills/user/skl_test/SKILL.md'),report:join(root,'li-skill-feedback.md')};
}

test('real script failure, renamed retry and verified repair update skill feedback within one task',async t=>{
  const {ctx,db}=fixture(t);
  db.run("ALTER TABLE skills ADD COLUMN description TEXT DEFAULT ''");
  db.run("ALTER TABLE skills ADD COLUMN tags_json TEXT DEFAULT '[]'");
  db.run('UPDATE skills SET tags_json=?',JSON.stringify(['driver:node']));
  const bad='const x = ;';
  const calls=[['write_file',{path:'a.cjs',content:bad}],['run_command',{command:'node a.cjs',outputs:'result.json'}],
    ['write_file',{path:'b.cjs',content:bad}],['run_command',{command:'node b.cjs',outputs:['result.json']}],
    ['write_file',{path:'b.cjs',content:`require('fs').writeFileSync('result.json','[1]')`}],['run_command',{command:'node b.cjs',outputs:['result.json']}]];
  const observations=[];
  t.mock.method(globalThis,'fetch',async(_,init)=>{
    observations.push(JSON.parse(init.body).messages.at(-1).content);
    const next=calls.shift();return Response.json({choices:[{message:next?{tool_calls:[{function:{name:next[0],arguments:JSON.stringify(next[1])}}]}:{content:'已完成'}}]});
  });
  await runAgenticLoop({ctx,history:[],prompt:'使用 sample 生成 result.json',baseUrl:'https://example.invalid',model:'mock',apiKey:'',onToolStart(){},onToolEnd(){},onTextDelta(){},onThinkingDelta(){}});
  assert.match(observations[2],/本轮脚本定位/);assert.match(observations[4],/未再次执行/);
  const row=db.get('SELECT outcome,tools FROM li_task_metrics');assert.equal(row.outcome,'完成');
  assert.equal(JSON.parse(row.tools)._trace.online.avoided,1);
  const trace=JSON.parse(row.tools)._trace;
  assert.equal(trace.resources.modelCalls,observations.length);
  assert.ok(trace.steps.some(s=>s.repairRound>s.round));
  assert.equal(db.get("SELECT recovered FROM li_skill_feedback WHERE tool='run_command'").recovered,1);
  assert.doesNotMatch(row.tools,/result.json|\.cjs|const x/);
});

test('a diagnosed repair teaches the next task only after a verified rerun of the original target',async t=>{
  const {ctx,db}=fixture(t);
  const calls=[['write_file',{path:'check.cjs',content:'const x = ;'}],['run_command',{command:'node check.cjs',outputs:['out.json']}],
    ['write_file',{path:'check.cjs',content:`require('fs').writeFileSync('out.json','[2]')`}],['run_command',{command:'node check.cjs',outputs:['out.json']}]];
  t.mock.method(globalThis,'fetch',async()=>{
    const next=calls.shift();return Response.json({choices:[{message:next?{tool_calls:[{function:{name:next[0],arguments:JSON.stringify(next[1])}}]}:{content:'已完成'}}]});
  });
  await runAgenticLoop({ctx,history:[],prompt:'生成 out.json',baseUrl:'https://example.invalid',model:'mock',apiKey:'',onToolStart(){},onToolEnd(){},onTextDelta(){},onThinkingDelta(){}});
  const row=db.get('SELECT outcome,tools FROM li_task_metrics');assert.equal(row.outcome,'完成');
  const events=JSON.parse(row.tools)._trace.transfer.events;
  assert.ok(events.some(e=>e.state==='fault/json/run_command/语法'&&e.action==='write_file'&&e.verified),JSON.stringify(events));
  const p=personalPolicy(ctx,'生成 other.json');p.planner.start();p.round();p.observe('run_command',true,'SyntaxError','',5,'x');
  assert.match(p.planner.batch(true,false,false),/候选.*write_file/);
});

test('verified steps transfer across categories and names, retire after losses and respect permissions',t=>{
  const {ctx,db}=fixture(t);
  const start=(q='计算后保存为 private.json')=>personalPolicy(ctx,q);
  function sample(tool,ok=true,ms=4){
    const p=start();p.round();p.observe(tool,!ok,'output','path',ms,'target');
    p.planner.batch(!ok,ok,ok);p.adaptive.trace.delivery={total:1,verified:+ok,recovered:0};p.finish(!ok);
  }
  sample('run_command');
  const other='新建文件 inventory.json';
  assert.match(start(other).prompt,/步骤候选.*run_command/);
  assert.doesNotMatch(start('新建文件 inventory.csv').prompt,/个人步骤/);
  assert.doesNotMatch(personalPolicy({...ctx,userRole:'user'},other).prompt,/run_command/);
  assert.match(personalPolicy({...ctx,userRole:'user',canRunCommands:true},other).prompt,/run_command/);
  assert.doesNotMatch(personalPolicy({...ctx,userId:'other'},other).prompt,/个人步骤/);
  sample('run_command');sample('run_command');assert.match(start(other).prompt,/步骤多次验证/);
  sample('run_command',false);sample('run_command',false);assert.doesNotMatch(start(other).prompt,/个人步骤/);
  sample('write_file');assert.match(start(other).prompt,/步骤候选.*write_file/);
  assert.doesNotMatch(JSON.stringify(db.all('SELECT tools FROM li_task_metrics')),/private|inventory|output/);
  start('回退个人策略 分析');assert.doesNotMatch(start(other).prompt,/个人步骤/);
});

test('cross-category fault recovery needs proven repair and no matching operation is replayed',t=>{
  const {ctx}=fixture(t);
  function fault(q){
    const p=personalPolicy(ctx,q);p.observe('edit_file',true,'未找到','',1,'id');
    const hint=p.planner.batch(true,false,false);return {p,hint};
  }
  const {p}=fault('修改记录');p.observe('write_file',false,'ok','',1,'id');p.planner.batch(false,true,true);p.finish(false);
  const next=fault('分析报告');assert.match(next.hint,/候选.*write_file/);
  assert.equal(next.p.adaptive.trace.steps.length,1);
  next.p.finish(true,'中止');assert.match(fault('分析报告').hint,/候选.*write_file/);
});

test('actual verified output guides the first model request on a different task without exposing prior content',async t=>{
  const {ctx}=fixture(t);let count=0;
  t.mock.method(globalThis,'fetch',async(_,init)=>{
    const body=JSON.parse(init.body);count++;
    if(count===1)return Response.json({choices:[{message:{tool_calls:[{function:{name:'write_file',arguments:JSON.stringify({path:'private.json',content:'[12345]'})}}]}}]});
    if(count===3){assert.match(body.messages[0].content,/个人步骤候选.*write_file/);assert.doesNotMatch(JSON.stringify(body),/private.json|12345/);}
    return Response.json({choices:[{message:{content:'ok'}}]});
  });
  const run=prompt=>runAgenticLoop({ctx,history:[],prompt,baseUrl:'https://example.invalid',model:'mock',apiKey:'',systemPrompt:'',onToolStart(){},onToolEnd(){},onTextDelta(){},onThinkingDelta(){}});
  await run('计算后保存为 private.json');assert.equal(count,2);
  await run('新建文件 public.json');assert.ok(count>=3);
});

test('a type-only request learns from a changed artifact and keeps the required engine independent of the file',async t=>{
  const {ctx,db}=fixture(t);
  db.run('ALTER TABLE skills ADD COLUMN description TEXT DEFAULT \'\'');
  db.run('ALTER TABLE skills ADD COLUMN tags_json TEXT DEFAULT \'[]\'');
  db.run('UPDATE skills SET tags_json=?,content=?',JSON.stringify(['driver:node build.cjs']),'engine instructions');
  const bytes='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  let n=0,correct=true,initial='';
  t.mock.method(globalThis,'fetch',async(_,init)=>{
    const {messages}=JSON.parse(init.body);n++;
    if(n===1){initial=messages[0].content;assert.match(messages.at(-1).content,/engine instructions/);}
    const script=correct?'build.cjs':'alternate.cjs';
    const action=n===1?['write_file',{path:script,content:`require('fs').writeFileSync('out.png',Buffer.from('${bytes}','base64'))`}]:n===2?['run_command',{command:`node ${script}`,outputs:[]}]:null;
    return Response.json({choices:[{message:action?{tool_calls:[{function:{name:action[0],arguments:JSON.stringify(action[1])}}]}:{content:'全部完成'}}]});
  });
  const run=async()=>{n=0;return runAgenticLoop({ctx,history:[],prompt:'sample 绘制对象，保存为图片文件',baseUrl:'https://example.invalid',model:'mock',apiKey:'',systemPrompt:'',onToolStart(){},onToolEnd(){},onTextDelta(){},onThinkingDelta(){}});};
  assert.equal((await run()).text,'全部完成');
  const first=JSON.parse(db.get('SELECT tools FROM li_task_metrics').tools)._trace;
  assert.equal(first.delivery.verified,2);assert.ok(first.transfer.events.every(e=>e.verified));
  correct=false;const next=await run();assert.match(initial,/个人步骤候选.*write_file/);
  assert.match(next.text,/指定方法 sample/);assert.doesNotMatch(next.text,/全部完成/);
  assert.equal(db.get('SELECT outcome FROM li_task_metrics ORDER BY id DESC').outcome,'未确认');
});

test('partial delivery teaches local verified recovery without promoting the whole task',t=>{
  const {ctx}=fixture(t);
  const p=personalPolicy(ctx,'修改文档');p.round();p.observe('edit_file',true,'未找到','private',1,'item1');
  p.round();p.observe('write_file',false,'ok','private',1,'item2');p.resolveStep('item1','write_file');
  p.adaptive.trace.partial=true;p.finish(true,'未确认');
  const open=()=>personalPolicy(ctx,'修改文档');
  assert.match(open().prompt,/候选.*write_file/);assert.doesNotMatch(open().prompt,/private/);
  assert.equal(personalPolicy({...ctx,userId:'other'},'修改文档').prompt,'');
  personalPolicy(ctx,'回退个人策略 编辑');assert.equal(open().prompt,'');
});

test('verified command method survives partial delivery, learns across tasks and withdraws on regression',async t=>{
  const {ctx,db}=fixture(t);
  let calls=[];
  t.mock.method(globalThis,'fetch',async()=>{const next=calls.shift();return Response.json({choices:[{message:next?{tool_calls:[{function:{name:next[0],arguments:JSON.stringify(next[1])}}]}:{content:'已完成'}}]});});
  const prompt='生成 JSON 数据';
  async function attempt(good){
    calls=[['write_file',{path:'secret.cjs',content:`require('fs').writeFileSync('private.json','${good?'[1]':'[]'}')`}],['run_command',{command:'node secret.cjs',taskItems:['数据','解释'],taskItem:1}]];
    await runAgenticLoop({ctx,history:[],prompt,baseUrl:'https://example.invalid',model:'mock',apiKey:'',systemPrompt:'',onToolStart(){},onToolEnd(){},onTextDelta(){},onThinkingDelta(){}});
  }
  const hint=()=>personalPolicy(ctx,prompt).prompt;
  await attempt(true);assert.match(hint(),/候选 node/);
  assert.doesNotMatch(personalPolicy({...ctx,userRole:'user'},prompt).prompt,/候选 node/);
  assert.doesNotMatch(personalPolicy({...ctx,userId:'other'},prompt).prompt,/候选 node/);
  await attempt(true);await attempt(true);assert.match(hint(),/稳定 node/);
  assert.equal(db.get('SELECT sum(reused) n FROM li_daily').n,2);
  assert.doesNotMatch(JSON.stringify(db.all('SELECT * FROM li_methods')),/secret|private/);
  await attempt(false);await attempt(false);assert.doesNotMatch(hint(),/稳定 node|候选 node/);
  assert.equal(db.get('SELECT sum(done) n FROM li_daily').n,0);
  personalPolicy(ctx,'回退个人策略 编辑');assert.equal(db.all('SELECT * FROM li_methods').length,0);
});

test('explicitly named private skill is loaded before the first model request',async t=>{
  const {ctx}=fixture(t);let n=0;
  t.mock.method(globalThis,'fetch',async(_,init)=>{n++;assert.match(JSON.parse(init.body).messages.at(-1).content,/Run check.js first/);return Response.json({choices:[{message:{content:'ok'}}]});});
  await runAgenticLoop({ctx,history:[],prompt:'使用 sample 技能检查环境',baseUrl:'https://example.invalid',model:'mock',apiKey:'',systemPrompt:'',onToolStart(){},onToolEnd(){},onTextDelta(){},onThinkingDelta(){}});
  assert.equal(n,1);
});

test('RSI responds to recurring delivery gaps and withdraws the extra review after consistent coverage',t=>{
  const {ctx}=fixture(t);
  const open=()=>personalPolicy(ctx,'修改文档');
  const record=(verified)=>{const p=open();p.observe('write_file',false,'');p.adaptive.trace.delivery={total:2,verified,recovered:0};p.finish(verified<2,verified<2?'未确认':'完成');};
  record(1);record(1);assert.equal(open().adaptive.earlyReview,false);
  record(1);assert.equal(open().adaptive.earlyReview,true);
  record(2);record(2);assert.equal(open().adaptive.earlyReview,false);
});

test('RSI credits a verified replacement on the same file and keeps separate incomplete work out of success',async t=>{
  const {ctx,db}=fixture(t);
  const calls=[];
  t.mock.method(globalThis,'fetch',async()=>{
    const next=calls.shift();
    const message=next?{tool_calls:[{function:{name:next[0],arguments:JSON.stringify(next[1])}}]}:{content:'已全部完成'};
    return Response.json({choices:[{message}]});
  });
  for(const complete of [true,false]){
    const path=complete?'private-a':'private-b';
    calls.push(['edit_file',{path,oldString:'a',newString:'b',taskItems:['secret-a','secret-b'],taskItem:1}],
      ['write_file',{path,content:'b',taskItem:1}]);
    if(complete)calls.push(['write_file',{path:'other',content:'a',taskItem:2}]);
    const r=await runAgenticLoop({ctx,history:[],prompt:'修改文档',baseUrl:'https://example.invalid',model:'mock',apiKey:'',systemPrompt:'',onToolStart(){},onToolEnd(){},onTextDelta(){},onThinkingDelta(){}});
    const row=db.get('SELECT outcome,tools FROM li_task_metrics ORDER BY id DESC LIMIT 1');
    assert.equal(row.outcome,complete?'完成':'未确认');assert.doesNotMatch(row.tools,/private-|secret-/);
    const trace=JSON.parse(row.tools)._trace;
    assert.deepEqual(trace.delivery,{total:2,verified:complete?2:1,recovered:1});assert.equal(trace.partial,!complete);
    if(!complete){assert.match(r.text,/private-b[\s\S]*secret-b/);assert.doesNotMatch(r.text,/已全部完成/);}
  }
});

test('actual loop runs a failing command, repairs its input, retests, revises and restores',async t=>{
  const {ctx,db,row,start,mirror,report}=fixture(t);
  const calls=[['skill_load',{name:'skl_test'}],['run_command',{command:'node check.js'}],
    ['write_file',{path:'check.js',content:'console.log(42)'}],['run_command',{command:'node check.js'}],
    ['skill_revise',{id:'skl_test',before:'Run check.js first.',after:'Create check.js before running it. Check for 42.'}]];
  t.mock.method(globalThis,'fetch',async()=>{
    const next=calls.shift();
    const message=next ? {tool_calls:[{function:{name:next[0],arguments:JSON.stringify(next[1])}}]} : {content:'done'};
    return Response.json({choices:[{message}]});
  });
  const events=[];
  const result=await runAgenticLoop({ctx,history:[],prompt:'check',baseUrl:'https://example.invalid',model:'mock',apiKey:'',systemPrompt:'',
    onToolStart(){},onToolEnd(...args){events.push(args)},onTextDelta(){},onThinkingDelta(){}});
  assert.equal(result.stopReason,'stop');assert.deepEqual(events.map(e=>e[3]),[false,true,false,false,false]);
  assert.match(events[3][2],/42/);assert.match(row().content,/Create/);assert.equal(readFileSync(mirror,'utf8'),row().content);
  assert.match(readFileSync(report,'utf8'),/版本 1/);assert.doesNotMatch(readFileSync(report,'utf8'),/check.js/);
  assert.throws(()=>start().revise('skl_test','','',1),/用户/);
  assert.throws(()=>start('不要恢复版本 1').revise('skl_test','','',1),/用户/);
  start('恢复版本 1').revise('skl_test','','',1);
  assert.equal(row().content,'Run check.js first.');assert.equal(readFileSync(mirror,'utf8'),row().content);
  assert.equal(db.all('select * from li_skill_versions').length,2);
});

test('count once per run, ignore outages, require matching evidence, reject stale updates and shared skills',t=>{
  const {ctx,db,row,start}=fixture(t);
  const a=start();a.observe('read_file','p',true,'timeout');
  assert.equal(db.all('select * from li_skill_feedback').length,0);
  const revise=l=>l.revise('skl_test','first','last');
  for(const l of [a,start()]){
    l.observe('read_file','p',true,'ENOENT');l.observe('read_file','p',true,'ENOENT');
    l.observe('read_file','other',false,'ok');assert.throws(()=>revise(l),/证据/);
    l.observe('read_file','p',false,'ok');
  }
  assert.match(skillLearning(ctx).load(row()),/2 次任务/);
  assert.throws(()=>a.revise('skl_test','first','password=example'),/凭据/);
  db.run("update skills set content='manual edit'");assert.throws(()=>revise(a),/变更/);
  const b=start();b.observe('read_file','p',true,'ENOENT');b.observe('read_file','p',false,'ok');
  db.run("insert into resource_grants values ('skill','skl_test','someone',1)");
  assert.throws(()=>revise(b),/变更/);assert.throws(()=>revise(start()),/未共享/);
  assert.equal(skillLearning({...ctx,userId:'other'}).load(row()),'');
  assert.equal(row().content,'manual edit');
});

test('manual changes retire stale advice, retain only five backups and cascade deletion',t=>{
  const {db,start,row}=fixture(t);
  for(let i=0;i<2;i++) start().observe('edit_file','p',true,'no match');
  db.run("update skills set updated_at='edited'");
  assert.equal(start().load(row()),'');
  for(let i=0;i<7;i++) {
    const l=start();l.observe('edit_file','p',true,'no match');l.observe('edit_file','p',false,'ok');
    l.revise('skl_test',row().content,`step ${i}`);
    const competing=start();competing.observe('edit_file','p',true,'no match');competing.observe('edit_file','p',false,'ok');
    assert.throws(()=>competing.revise('skl_test',row().content,'other'),/试用/);
    for(let j=0;j<3;j++){const x=start();x.observe('edit_file','p',false,'ok');x.finish(true);}
  }
  assert.deepEqual(db.all('select version from li_skill_versions order by version').map(r=>r.version),[3,4,5,6,7]);
  db.run('delete from skills');assert.equal(db.all('select * from li_skill_versions').length,0);
});

test('trial skill improves after three observations then rolls back on two failures',t=>{
  const {db,row,start,mirror}=fixture(t);
  const l=start();l.observe('read_file','p',true,'not found');l.observe('read_file','p',false,'ok');l.revise('skl_test','first','last');
  const sample=error=>{const x=start();x.observe('read_file','p',error,'result');x.finish(!error,error);};
  sample(false);sample(false);assert.equal(db.get('SELECT kept FROM li_skill_trials').kept,0);
  sample(false);assert.equal(db.get('SELECT kept FROM li_skill_trials').kept,1);
  sample(true);sample(true);assert.match(row().content,/first/);assert.equal(readFileSync(mirror,'utf8'),row().content);
});

test('skill_revise accepts explicit user-requested optimization and same-run restore',t=>{
  const {start,row}=fixture(t);
  const l=start('帮我优化完善这个技能，完成后恢复到版本 1');
  l.revise('skl_test','first','last');
  assert.equal(row().content,'Run check.js last.');
  l.revise('skl_test','','',1);
  assert.equal(row().content,'Run check.js first.');
});

test('skill_revise accepts recovered feedback from an earlier run and tracks normal li tasks',async t=>{
  const {ctx,start,row}=fixture(t);
  const a=start();a.observe('read_file','p',true,'ENOENT');a.observe('read_file','p',false,'ok');
  assert.match(skillLearning(ctx).load(row()),/重试成功/);
  const b=start('优化这个技能');
  b.revise('skl_test','first','last');
  assert.equal(row().content,'Run check.js last.');
  const {startLearning}=await import('../plugins/agents/src/agentic/learning-session.ts');
  const learning=startLearning({...ctx,agentId:'li'},'普通绘图任务',undefined).resources().learning;
  assert.ok(learning);
});

test('RSI records exhausted loops, latency and tool outcomes, without arguments, results or shared activity',async t=>{
  const {ctx,db}=fixture(t);let n=0;
  t.mock.method(globalThis,'fetch',async(_,init)=>{
    const {tools}=JSON.parse(init.body);
    const message=tools?{tool_calls:[{function:{name:'write_file',arguments:JSON.stringify({path:'private-path'+n++,content:'private-output'})}}]}:{content:'incomplete'};
    return Response.json({choices:[{message}]});
  });
  const run=ctx=>runAgenticLoop({ctx,maxIterations:4,history:[],prompt:'修改',baseUrl:'https://example.invalid',model:'mock',apiKey:'',systemPrompt:'',onToolStart(){},onToolEnd(){},onTextDelta(){},onThinkingDelta(){}});
  await run(ctx);await run({...ctx,shared:true,userId:undefined,db:undefined});
  const rows=db.all('SELECT * FROM li_task_metrics');assert.equal(rows.length,1);
  const m=rows[0];assert.equal(m.outcome,'上限');assert.equal(m.rounds,4);assert.equal(m.calls,3);
  assert.equal(JSON.parse(m.tools).write_file.n,3);assert.ok(m.ms>=m.first_ms && m.first_ms!==null);
  assert.doesNotMatch(JSON.stringify(rows),/private-path|private-output/);
  assert.equal(JSON.parse(db.get('SELECT state FROM li_personal_policy').state).recent.ok,0);
  assert.match(readFileSync(join(ctx.memoryRoot,'li-rsi.md'),'utf8'),/上限/);
});

test('RSI learns a recovery from independent completed tasks, isolates users and withdraws it on regression',t=>{
  const {ctx,db}=fixture(t);
  const open=()=>personalPolicy(ctx,'修改文档');
  const attempt=(done)=>{
    const p=open();p.round();p.observe('edit_file',true,'oldString 未找到 secret-data','opaque');
    p.round();p.observe('read_file',false,'secret-data','opaque');
    p.round();p.observe('edit_file',!done,'secret-data','opaque');p.finish(!done);
  };
  const hint=p=>p.adaptive.advice('edit_file','未找到');
  attempt(true);attempt(true);assert.equal(hint(open()),'');attempt(true);
  assert.match(hint(open()),/read_file/);
  assert.equal(open().adaptive.advice('edit_file','权限被拒绝'),'');
  assert.equal(hint(personalPolicy({...ctx,userId:'another'},'修改文档')),'');
  assert.doesNotMatch(JSON.stringify(db.all('SELECT tools FROM li_task_metrics')),/opaque|secret-data/);
  attempt(false);attempt(false);assert.equal(hint(open()),'');
});

test('RSI ranks completed paths after the same prefix and clears history on explicit rollback',t=>{
  const {ctx}=fixture(t);
  for(const next of ['grep','list_dir','grep','grep']){
    const p=personalPolicy(ctx,'修改文档');p.round();p.observe('read_file',false,'');p.round();p.observe(next,false,'');p.finish(next==='list_dir');
  }
  const hint=()=>{const p=personalPolicy(ctx,'修改文档');p.round();p.observe('read_file',false,'');return p.adaptive.continuation();};
  assert.match(hint(),/read_file → grep/);personalPolicy(ctx,'回退个人策略 编辑');assert.equal(hint(),'');
});

test('search recovery learns which controlled query action works after failure and reports it without raw text',t=>{
  const {ctx,db}=fixture(t);
  const sample=(outcome,recoveries)=>({outcome,tools:JSON.stringify({_trace:{sources:[],steps:[],recoveries}})});
  const ok=[{family:'ticket',turn:0,action:'planned',ok:false},{family:'ticket',turn:1,action:'alternative',ok:true}];
  const bad=[{family:'ticket',turn:0,action:'planned',ok:false},{family:'ticket',turn:1,action:'retry',ok:false}];
  const p=personalPolicy(ctx,'天气');
  db.run('INSERT INTO li_task_metrics(owner,kind,version,at,outcome,rounds,calls,errors,repeats,first_ms,ms,tools) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)','u','快速查询',0,new Date().toISOString(),'完成',1,2,0,0,1,2,JSON.stringify({_trace:JSON.parse(sample('完成',ok).tools)._trace}));
  const learned=adaptation([sample('完成',ok),sample('完成',ok),sample('未确认',bad)],new Set(['web_search']));
  assert.deepEqual(learned.recoveryOrder('ticket'),['alternative']);
  assert.match(learned.recoveryReport.ticket.join(' '),/alternative/);
  assert.doesNotMatch(JSON.stringify(learned.recoveryReport),/private|query/i);
  p.round();p.finish(false);
  assert.match(readFileSync(join(ctx.memoryRoot,'li-rsi.md'),'utf8'),/搜索失败后恢复顺序|恢复顺序/);
});

test('unsupported weekend quotes cannot stream or promote a false completion',async t=>{
  const {ctx,db}=fixture(t);let shown='';
  t.mock.method(globalThis,'fetch',async()=>Response.json({choices:[{message:{content:'这个周末是2020-01-01，房价999元。'}}]}));
  const r=await runAgenticLoop({baseUrl:'https://example.invalid',model:'mock',apiKey:'',ctx,history:[],prompt:'帮我查一下天沐君澜这个周末的价格',onTextDelta:s=>shown+=s,onThinkingDelta(){},onToolStart(){},onToolEnd(){}});
  assert.equal(shown,r.text);assert.doesNotMatch(shown,/2020-01|999/);assert.match(shown,/没有核实/);
  assert.equal(db.get('select outcome from li_task_metrics').outcome,'未确认');
});

test('source outcomes are recorded in configured order without changing later provider order',async t=>{
  const {ctx}=fixture(t);
  const {createSearch}=await import('../plugins/agents/src/agentic/web-search.ts');
  let clock=0;const log=[];
  const source=(name,value)=>({name,async run(){log.push(name);if(!value)throw Error('HTTP 429');return `Title: ${value}\nURL: https://example.org/article\n新闻报道`;}});
  const search=createSearch([source('Exa'),source('360 搜索','体育'),source('必应','航天新闻')],()=>clock);
  const goal='搜索航天新闻';
  for(let i=0;i<3;i++){
    const p=personalPolicy(ctx,goal);p.round();const result=await search('query'+i,5,'u',false,goal,p.adaptive.search(0));
    assert.deepEqual(p.adaptive.trace.sources.map(s=>s.status),['limited','weak','hit']);
    p.observe('web_search',false,result);p.finish(false);
  }
  assert.deepEqual(log,['Exa','360 搜索','必应','Exa','360 搜索','必应','Exa','360 搜索','必应']);
  clock=150000;log.length=0;const p=personalPolicy(ctx,goal);
  await search('fresh',5,'u',false,goal,p.adaptive.search(0));assert.deepEqual(log,['Exa','360 搜索','必应']);
  assert.match(readFileSync(join(ctx.memoryRoot,'li-rsi.md'),'utf8'),/限流.*不足.*命中/);
});

test('repeated weak results cause a model-led search trial, followed by rollback on regression',t=>{
  const {ctx}=fixture(t);
  const open=()=>personalPolicy(ctx,'搜索参考资料');
  const miss=()=>{const p=open();p.adaptive.trace.modelFirst=p.adaptive.preferModel;
    p.adaptive.search(0).record({source:'Exa',status:'weak',ms:1});p.observe('web_search',true,'无有效结果');p.finish(true);};
  miss();miss();assert.equal(open().adaptive.preferModel,false);miss();assert.equal(open().adaptive.preferModel,true);
  miss();miss();assert.equal(open().adaptive.preferModel,false);
});

test('search source trial requires comparable success and rolls back after regression',t=>{
  const {ctx,db}=fixture(t);
  const open=()=>personalPolicy(ctx,'搜索航天新闻');
  function observe(error){const p=open();p.round();p.observe('web_search',error,'private','query',20);p.finish(error);}
  observe(true);observe(true);observe(false);assert.equal(open().alternate,true);
  const canceled=open();canceled.observe('web_search',true,'failed');canceled.finish(true,'中止');
  const state=()=>JSON.parse(db.get('SELECT state FROM li_personal_policy').state);
  assert.equal(state().recent.n,0);
  observe(false);observe(false);observe(false);assert.equal(state().phase,'kept');
  observe(true);observe(true);assert.equal(open().alternate,false);
  for(let i=0;i<101;i++){const p=open();p.round();p.finish(true,'追加');}
  assert.equal(db.all('SELECT * FROM li_task_metrics').length,100);
});

test('personal policies collect, trial, promote, correct and never learn raw text across accounts',t=>{
  const {ctx,db}=fixture(t);
  const run=(error)=>{const p=personalPolicy(ctx,'修改');p.observe('edit_file',error,'private input');p.finish(false);};
  const state=()=>JSON.parse(db.get('SELECT state FROM li_personal_policy').state);
  run(true);run(true);run(false);assert.equal(state().phase,'trial');
  assert.match(personalPolicy(ctx,'编辑').prompt,/唯一匹配/);
  assert.equal(personalPolicy({...ctx,userId:'v'},'编辑').prompt,'');
  assert.equal(personalPolicy({...ctx,shared:true},'编辑'),undefined);
  run(false);run(false);run(false);assert.equal(state().phase,'kept');
  assert.doesNotMatch(JSON.stringify(state()),/private input/);
  personalPolicy(ctx,'回退个人策略 编辑');assert.deepEqual(state().current,[]);
});
