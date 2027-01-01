import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {LearningHost} from '../plugins/agents/src/learning/host.ts';
import {followUp} from '../plugins/agents/src/agentic/follow-up.ts';
import {shapePlan} from '../skills/qgis-render/shapes.ts';
import {observe,review,evolve} from '../skills/agent-self-improvement/scripts/review.mjs';
import {learn,recall} from '../skills/agent-self-improvement/scripts/learn.mjs';
import {liveReview,parameterEdit,identifierEdit} from '../skills/agent-self-improvement/scripts/live.mjs';
import {inspectArtifact} from '../plugins/agents/src/agentic/artifacts.ts';
import {relevant} from '../skills/agent-self-improvement/scripts/review.mjs';

test('adjacent parameter revisions keep their original application and stop at a new task',()=>{
  for(const [app,base,change] of [['Blender','生成圆柱导出STL','圆柱高度改为4'],['MATLAB','绘制抛物线保存为PNG','把二次项系数改为4，其余不变，重新出图'],['AutoCAD','绘制2个多边形保存为PNG','把多边形数量改为4个，重新保存为PNG']]){
    const pair=content=>[{role:'user',content},{role:'assistant',content:'ok'}];
    const history=[...pair(app+base),...pair(change)];
    assert.equal(parameterEdit(change,history).app,app);
    assert.equal(parameterEdit(change,[...history,...pair('新任务')]),undefined);
    assert.equal(parameterEdit(change+'，再上传',history),undefined);
    assert.equal(parameterEdit(change,pair(app+'不要'+base)),undefined);
    assert.equal(relevant(observe(app+base,[],'done',1).topic,change),true);
    assert.equal(relevant('textEdit',change),false);
  }
});

test('learn identifier method only from accepted writes and use a unique current destination',()=>{
  const q='把 A-1 保存为 a.txt 文件，只保留这个编号',next='将刚才的文件内容改为 B-2，只保留这个编号';
  const blocks=[{type:'toolCall',name:'write_file',args:{path:'a.txt'}},{type:'file',path:'a.txt'}];
  const state=feedback=>evolve(undefined,review(observe(q,blocks,'done',50,feedback)));
  assert.equal(state('inspect').method,undefined);
  assert.equal(state('pass').method,'identifier-v1');
  const history=[{role:'user',content:q},{role:'assistant',content:'a.txt',turnFiles:{files:['a.txt']}}];
  assert.deepEqual(identifierEdit(next,history),{path:'a.txt',oldString:'A-1',newString:'B-2'});
  assert.equal(identifierEdit(next+'并发布',history),undefined);
  history[1].turnFiles.files.push('b.txt');assert.equal(identifierEdit(next,history),undefined);
});

test('STL checks reject nonfinite coordinates and incomplete facets',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'stl-')),file=join(dir,'mesh.stl');
  try{
    const b=Buffer.alloc(134);b.writeUInt32LE(1,80);b.writeFloatLE(1,108);b.writeFloatLE(1,124);
    writeFileSync(file,b);assert.equal((await inspectArtifact(file)).format,'stl');
    b.writeFloatLE(NaN,108);writeFileSync(file,b);await assert.rejects(inspectArtifact(file));
    writeFileSync(file,'solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid x');
    assert.equal((await inspectArtifact(file)).format,'stl');
    writeFileSync(file,'solid x\nendsolid x');await assert.rejects(inspectArtifact(file));
  }finally{rmSync(dir,{recursive:true,force:true});}
});
import {compareRuns,requestKey} from '../skills/agent-self-improvement/scripts/review.mjs';

test('learn from failed CAD exports and unverified GIS sidecars without promoting failures',()=>{
  const cad=learn({task:{request:'把圆台保存为PDF文件',status:'done',tools:['accoreconsole ErrorStatus=76','命令超时被终止'].map(error=>({name:'shell',failed:true,error}))}});
  assert.equal(cad.state.cadExportFailed,true);assert.equal(cad.state.method,undefined);
  const gis=learn({task:{request:'等高距改成10米',status:'done',tools:[{name:'shell',failed:true,output:'[结构校验通过] a.png png 120 字节\n[未做结构检查] a.gpkg 已更新'}]}});
  assert.equal(gis.state.sidecarFailed,true);
});

test('manual review compares private matched requests, preserving missing times and unknown outcomes',async t=>{
  const {db,add}=fixture(t),host=new LearningHost(db);await host.ready();
  for(const [id,used] of [['legacy',null],['before',false],['after',true]]){
    add(id,'li','streaming');
    if(used!==null)host.recordUse('u','li',id,used);
    host.recordUse('other','li',id,true);
    db.run("UPDATE chat_messages SET status='done',created_at='2027-01-01T00:00:00Z' WHERE id=?",id);
    if(used!==null)db.run("INSERT INTO chat_events VALUES('s',?,'run_end',?)",id,used?'2027-01-01T00:00:01Z':'2027-01-01T00:00:05Z');
    if(used)db.run('INSERT INTO learning_verified VALUES(?)',id);
  }
  const preview=host.snapshot('u','li',1);
  assert.equal(preview.scope,1);assert.equal(preview.recent,5);assert.equal(preview.jobs.length,0);
  assert.equal(preview.comparison.before.ms,5000);assert.equal(preview.comparison.after.passed,1);assert.equal(preview.comparison.overall.tools,2);
  assert.equal(db.get('SELECT count(*) n FROM learning_history').n,0);
  host.update('u','li','manual',5,3,true);
  for(let i=0;i<8;i++)await host.tick();
  const c=host.snapshot('u','li').comparison;
  assert.equal(c.overall.n,3);assert.equal(c.overall.ms,3000);assert.equal(c.overall.timed,2);
  db.run("UPDATE learning_jobs SET payload=json_set(json_remove(payload,'$.timed','$.requestKey'),'$.ms',1234) WHERE id='legacy'");
  assert.equal(host.snapshot('u','li').comparison.historical.ms,1234);
  assert.equal(c.before.ms,5000);assert.equal(c.after.ms,1000);assert.equal(c.before.unknown,1);assert.equal(c.after.passed,1);assert.equal(c.after.tools,2);assert.equal(c.historical.ms,null);assert.equal(c.historical.n,1);
  assert.equal(host.snapshot('u','other').comparison.before.n,0);
  db.run("UPDATE chat_sessions SET share_token='public'");assert.equal(host.snapshot('u','li').comparison.before.n,0);
  assert.equal(compareRuns([{key:requestKey('10米'),used:0,tools:0},{key:requestKey('5米'),used:1,tools:1}]).before.n,0);
});
test('seven historical mobile tasks remain visible without exposure or verified delivery',()=>{
  const rows=[4022,396044,3082,2121,3201,49060,45143].map((ms,i)=>({topic:'other',ms,tools:[1,11,1,1,1,9,11][i],used:null,signal:'unknown'}));
  const c=compareRuns(rows);
  assert.equal(c.overall.ms.toFixed(2),'71810.43');assert.equal(c.overall.tools,5);assert.equal(c.overall.unknown,7);
  assert.equal(c.tasks.length,7);assert.equal(c.tasks[0].ms,45143);assert.equal(c.pairs.length,0);
});

test('verified method survives restart and rephrasing but cannot cross owners, agents or print contracts',async t=>{
  const {db,add}=fixture(t),host=new LearningHost(db);await host.ready();
  host.configure('u','li','manual',0,60);
  const blocks=[{type:'toolCall',name:'run_command',args:{command:'private'},output:'PDF_PIXELS_OK '+'a'.repeat(64)},{type:'file',path:'private.pdf'}];
  for(const id of ['unknown','verified']){
    add(id);
    db.run('UPDATE chat_messages SET content_json=? WHERE id=?',JSON.stringify([{type:'text',text:'把圆台保存为PDF文件'}]),id+'q');
    db.run('UPDATE chat_messages SET content_json=? WHERE id=?',JSON.stringify(blocks),id);
    if(id==='verified')db.run('INSERT INTO learning_verified VALUES(?)',id);
    await host.manual('u','li',id,'inspect');await host.tick();
    if(id==='unknown')assert.equal(host.method('u','li','imagePdf'),undefined);
  }
  const next=new LearningHost(db);await next.ready();
  assert.equal(next.method('u','li','imagePdf'),'png-page-v1');
  assert.match(next.hints('u','li','请将图片转成 PDF'),/回读像素/);
  assert.doesNotMatch(next.hints('u','li','转PDF'),/private/);
  assert.equal(next.method('v','li','imagePdf'),undefined);assert.equal(next.method('u','other','imagePdf'),undefined);
  for(const q of ['保存成矢量PDF','请按1:100打印PDF','生成财务报告 PDF','把上图转成SVG'])assert.equal(next.hints('u','li',q),'');
  next.configure('u','li','off',0,60);assert.equal(next.method('u','li','imagePdf'),undefined);
});

test('live skill reacts to renamed failing scripts, duplicate content and fresh proof',()=>{
  const c=liveReview('导出PDF');
  for(const path of ['a.py','b.py']){
    c.observe('write_file',{path,content:'AutoCAD.Application'},'',false,1);
    c.observe('run_command',{command:'python '+path},'ErrorStatus=76',true,1000);
  }
  assert.ok(c.before('run_command',{command:'python b.py'}).reason);
  assert.ok(!c.before('run_command',{command:'python convert.py'}).reason);
  c.checkpoint(true);assert.ok(!c.before('run_command',{command:'python b.py'}).reason);
  c.artifact('b'.repeat(64));c.artifact('b'.repeat(64));assert.match(c.checkpoint(false).hint,/相同内容/);
  assert.equal(liveReview('导出PDF').metrics().duplicates,0);
});

test('mobile tasks use distinct location attempts and bounded public evidence, exempt explicit research',()=>{
  const c=liveReview('我的当前位置');
  for(const p of ['gps','network']){
    const args={command:`timeout 110 termux-location -p ${p}`};
    assert.equal(c.before('run_command',args).limit,8);c.observe('run_command',args,'命令超时被终止',true,8000);
    assert.equal(c.checkpoint(false).stop,p==='network');
  }
  const food=liveReview('阜新美食');
  for(let i=0;i<2;i++)food.observe('web_search',{},'URL: https://example.org/'+i,false,1);
  assert.match(food.checkpoint(false).hint,/同一网站/);
  assert.ok(food.checkAnswer('当地特色美食有玛瑙宴。'));
  assert.ok(food.checkAnswer('将玛瑙宴和荞麦面列为“地道美食”。\n推荐店家和价格都未核实。'));
  assert.equal(food.checkAnswer('玛瑙宴属于观赏石展品，不是美食。'),'');
  assert.equal(food.checkAnswer('当地小吃有荞面。'),'');
  const bus=liveReview('帽盔山公园怎么走？从振兴区坐几路公交');
  assert.ok(bus.before('run_command',{command:'curl example.org'}).reason);
  for(const q of ['多源研究公交线路','写一个公交线路脚本','我的美食笔记','离线查询特色菜'])assert.equal(liveReview(q).lookup,false);
});

test('different contour interval values share the method only after matching independent checks',()=>{
  const task=(request,n)=>learn({task:{request,status:'done',verified:true,files:['plot.png'],tools:[{name:'shell',error:`DEM range 0 200 interval ${n} contours 28\nRASTER_SHA256 ${'e'.repeat(64)}`}]}});
  const a=task('等高距能改小一点吗，比如10米',10),b=task('等高距改成5米重新生成',5);
  assert.equal(a.state.method,'dem-interval-v1');assert.equal(a.pattern,b.pattern);
  assert.equal(task('等高距改为5米',10).state.method,undefined);
  assert.equal(recall({rules:[a],query:'等高距改为5米并删除源文件'}),'');
});

test('portable host accepts other agent events, produces four drafts and filters unrelated recall',()=>{
  const item=learn({task:{request:'Fix code',tools:[{name:'shell',failed:true}],status:'error',correction:'Run isolated tests first'}});
  assert.equal(item.topic,'code');assert.equal(item.state.phase,'trial');assert.equal(Object.keys(item.drafts).length,4);
  assert.match(recall({rules:[item],query:'Debug code'}),/isolated tests/);
  assert.equal(recall({rules:[item],query:'Translate a letter'}),'');
  assert.throws(()=>learn({task:{status:'done',request:'hello',shared:true}}));
});

function fixture(t){
  const sql=new DatabaseSync(':memory:'),dataDir=mkdtempSync(join(tmpdir(),'nexus-review-'));
  t.after(()=>{sql.close();rmSync(dataDir,{recursive:true,force:true});});
  sql.exec(`CREATE TABLE users(id TEXT PRIMARY KEY);CREATE TABLE agents(id TEXT PRIMARY KEY);
    INSERT INTO users VALUES('u'); INSERT INTO agents VALUES('li');
    CREATE TABLE resource_grants(resource_type,resource_id,user_id,granted);
    CREATE TABLE mcp_servers(id,name,scope,owner_user_id,enabled,tools_json,updated_at);
    CREATE TABLE chat_sessions(id,user_id,share_token);INSERT INTO chat_sessions VALUES('s','u','');
    CREATE TABLE chat_messages(id TEXT PRIMARY KEY,session_id,user_id,agent_id,role,active,status,content_json,run_id,created_at);
    CREATE TABLE chat_events(session_id,run_id,type,created_at);CREATE TABLE realtime_calls(status);CREATE TABLE group_messages(status);
    CREATE TABLE memories(id,title,content,tags_json,scope,owner_user_id,enabled,created_at,updated_at);
    CREATE TABLE skills(id,name,description,content,tags_json,scope,owner_user_id,enabled,created_at,updated_at)`);
  const db={dataDir,...Object.fromEntries(['get','all','run'].map(k=>[k,(q,...args)=>sql.prepare(q)[k](...args)])),transaction(fn){sql.exec('BEGIN IMMEDIATE');try{const value=fn();sql.exec('COMMIT');return value;}catch(e){sql.exec('ROLLBACK');throw e;}}};
  const add=(id,agent='li',status='done')=>{
    for(const [role,blocks] of [['user',[{type:'text',text:'给每个圆标注半径数值'}]],['assistant',[{type:'toolCall',name:'skill_load',args:{command:'private data'}},{type:'toolCall',name:'run_command',output:'private output'}]]])db.run(`INSERT INTO chat_messages VALUES(?,'s','u',?,?,1,?,?,?,?)`,role==='user'?id+'q':id,agent,role,role==='user'?'sent':status,JSON.stringify(blocks),id,new Date().toISOString());
  };
  return {db,add};
}
test('recent sessions include every finished turn, skip shared and unrelated tasks and count receipts once across restarts',async t=>{
  const {db,add}=fixture(t),host=new LearningHost(db);await host.ready();
  assert.equal(host.preferences('u','li').threshold,3);
  assert.throws(()=>host.update('u','li','manual',0,3,true));
  assert.throws(()=>host.update('u','li','auto',1,0,false));
  db.run("INSERT INTO chat_sessions VALUES('recent','u',''),('public','u','shared')");
  add('old');add('a');add('b');add('c');add('other','other');add('shared');
  db.run("UPDATE chat_messages SET session_id='recent' WHERE id NOT LIKE 'old%'");
  db.run("UPDATE chat_messages SET session_id='public' WHERE id LIKE 'shared%'");
  db.run("INSERT INTO learning_verified VALUES('a'),('b'),('c')");
  assert.deepEqual(host.update('u','li','manual',1,3,true),{sessions:1,added:3});
  assert.equal(host.update('u','li','manual',1,3,true).added,0);
  const next=new LearningHost(db);await next.tick();await next.tick();assert.equal(db.get('SELECT count(*) n FROM skills').n,0);
  await next.tick();const view=next.snapshot('u','li');assert.equal(view.pending,0);assert.deepEqual(view.jobs.map(j=>j.id),['c','b','a']);
  const skill=db.get('SELECT * FROM skills');assert.equal(skill.name,'learned-labels');assert.match(skill.content,/skill_load/);
  assert.equal(readFileSync(join(db.dataDir,'skills/user',skill.id,'SKILL.md'),'utf8'),skill.content);
  db.run('DELETE FROM learning_jobs');assert.equal(next.update('u','li','manual',1,3,true).added,0);
  assert.equal(next.update('u','li','manual',2,3,true).added,1);
});
test('autonomous resource writes respect thresholds, owner edits and MCP revision boundaries',async t=>{
  const {db,add}=fixture(t),host=new LearningHost(db);await host.ready();
  db.run(`INSERT INTO mcp_servers VALUES('m','Maps','user','u',1,'[{"name":"find"}]','v1')`);
  const failed={type:'toolCall',name:'mcp_Maps_find',isError:true,output:'private error'};
  for(const id of ['a','b']){add(id);db.run('UPDATE chat_messages SET content_json=? WHERE id=?',JSON.stringify([failed,failed]),id);}
  host.update('u','li','manual',1,1,true);await host.tick();await host.tick();
  assert.equal(db.get('SELECT count(*) n FROM memories').n,1);assert.equal(db.get('SELECT count(*) n FROM skills').n,0);
  assert.match(host.mcpNote('u','li','m','v1'),/失败/);assert.equal(host.mcpNote('u','li','m','v2'),'');assert.equal(host.mcpNote('u','other','m','v1'),'');
  add('ok');db.run("INSERT INTO learning_verified VALUES('ok')");host.update('u','li','manual',1,1,true);await host.tick();
  assert.equal(db.get('SELECT name FROM skills').name,'learned-labels');
  db.run("UPDATE skills SET content='mine'");add('new');db.run("UPDATE chat_messages SET content_json='[{\"type\":\"toolCall\",\"name\":\"read_file\"}]' WHERE id='new'");
  db.run("INSERT INTO learning_verified VALUES('new')");host.update('u','li','manual',1,1,true);await host.tick();assert.equal(db.get('SELECT content FROM skills').content,'mine');
});
test('only complete verified sequences can replace a slower approach',()=>{
  const run=(ms,n,verified=true)=>review(observe('test code',Array.from({length:n},()=>({type:'toolCall',name:'run_command'})),'done',ms,verified?'pass':'inspect'));
  const initial=evolve(undefined,run(2000,3));assert.equal(initial.sequence.length,3);
  assert.equal(evolve(initial,run(100,1,false)).sequence.length,3);
  assert.equal(evolve(initial,run(3000,1)).sequence.length,3);
  assert.equal(evolve(initial,run(1000,2)).sequence.length,2);
  assert.equal(evolve(undefined,run(1000,13)).sequence,undefined);
});
test('manual history batch is scoped, atomic, idempotent and learns repeated tool failures',async t=>{
  const {db,add}=fixture(t),host=new LearningHost(db);
  add('old');add('failed');add('foreign','other');
  const failure={type:'toolCall',name:'run_command',isError:true,args:{command:'gis_job.py a.geojson a.png --labels'},output:'elevation field required'};
  db.run('update chat_messages set content_json=? where id=?',JSON.stringify([failure,failure]),'failed');
  assert.equal(await host.manualBatch('u','li',['failed','foreign']),false);
  assert.equal(host.snapshot('u','li').jobs.length,0);
  assert.equal(await host.manualBatch('u','li',Array(21).fill('old')),false);
  for(let i=0;i<2;i++){
    assert.ok(await host.manualBatch('u','li',['old','failed','failed']));await host.tick();await host.tick();
    const view=host.snapshot('u','li');assert.equal(view.jobs.length,2);assert.equal(view.rules[0].gaps,1);
    assert.match(host.hints('u','li','标注坐标'),/elevation/);assert.equal(host.hints('v','li','标注坐标'),'');
  }
  host.configure('u','li','off',0,60);assert.equal(await host.manualBatch('u','li',['old']),false);
});
test('one manual lesson changes later hints without modifying agent code and can be rolled back',async t=>{
  const {db,add}=fixture(t),host=new LearningHost(db);
  const agent=()=>readFileSync(new URL('../plugins/agents/src/index.ts',import.meta.url),'utf8');
  const before=agent(),ask=()=>host.hints('u','li','给每个圆标注半径');
  add('m');await host.tick();assert.equal(ask(),'');assert.equal(host.snapshot('u','li').jobs.length,0);
  assert.equal(await host.manual('v','li','m','fail'),false);
  assert.equal(await host.manual('u','other','m','fail'),false);
  assert.ok(await host.manual('u','li','m','fail','先核对圆心范围'));await host.tick();
  assert.match(ask(),/先核对圆心范围/);assert.equal(before,agent());
  assert.equal(host.hints('u','li','天气怎么样'),'');assert.equal(host.hints('u','other','标注'),'');
  assert.ok(!JSON.stringify(host.snapshot('u','li')).includes('private'));
  await host.manual('u','li','m','fail','先核对圆心范围');await host.tick();assert.equal(host.snapshot('u','li').rules[0].version,1);
  add('m2');await host.manual('u','li','m2','fail','检查字号');await host.tick();assert.match(ask(),/检查字号/);
  host.restore('u','li','labels');assert.match(ask(),/先核对圆心范围/);
  for(const kind of ['skill','memory'])assert.ok(await host.publish('u','li','labels',kind));
  assert.match(db.get('select content from memories').content,/先核对圆心范围/);
  assert.match(readFileSync(join(db.dataDir,'skills/user',db.get('select id from skills').id,'SKILL.md'),'utf8'),/先核对圆心范围/);
  host.configure('u','li','off',0,60);assert.equal(ask(),'');assert.equal(await host.manual('u','li','m','pass'),false);
});
test('scheduled review respects start, cycle, foreground priority, agent scope and restarts',async t=>{
  const {db,add}=fixture(t),host=new LearningHost(db);
  add('old','other');host.configure('u','other','auto',1000,5,500);add('new','other');add('ignored');
  await host.tick(999);assert.deepEqual(host.snapshot('u','other').jobs,[]);
  const busy=host.begin('u','li');await host.tick(1000);assert.deepEqual(host.snapshot('u','other').jobs,[]);busy.close();
  const next=new LearningHost(db);await next.tick(1001);const snapshot=next.snapshot('u','other');
  assert.deepEqual(snapshot.jobs.map(j=>j.id),['new']);assert.equal(snapshot.next,301000);assert.equal(snapshot.jobs[0].result.signal,'unknown');
  add('verified','other','streaming');next.verified('u','other','verified');db.run("update chat_messages set status='done' where id='verified'");
  await next.tick(301001);assert.match(next.hints('u','other','标注'),/skill_load/);assert.equal(next.hints('u','li','标注'),'');
  assert.ok(await next.editRule('u','other','labels',1,'核实标注坐标'));assert.equal(next.hints('u','other','标注'),'核实标注坐标');
  next.restore('u','other','labels');assert.match(next.hints('u','other','标注'),/skill_load/);
  next.remove('u','other','labels');assert.equal(next.hints('u','other','标注'),'');
});
test('the configured review model cannot be replaced by response text, and budget is reserved before calls',async t=>{
  const {db,add}=fixture(t),calls=[];
  const host=new LearningHost(db,(u,a,m)=>({baseUrl:'https://mock.invalid',model:m.split('::')[1],apiKey:''}));
  t.mock.method(globalThis,'fetch',async(url,opts)=>{calls.push(JSON.parse(opts.body).model);assert.ok(!opts.body.includes('private'));return Response.json({choices:[{message:{content:'untrusted note'}}]});});
  const submit=async id=>{add(id);await host.manual('u','li',id,'fail');await host.tick();};
  await submit('a');assert.equal(calls.length,0);
  host.setBudget('u','li',{model:'configured::fixed',online:false,maxCost:10,unitCost:10,daily:2});
  await submit('b');await submit('c');assert.deepEqual(calls,['fixed']);
  assert.equal(db.get('select count(*) n from learning_wait').n,1);
  const prior=host.snapshot('u','li').rules;
  host.setBudget('u','li',{model:'configured::fixed',online:false,maxCost:20,unitCost:10,daily:2});
  await host.tick();assert.deepEqual(calls,['fixed','fixed']);
  assert.deepEqual(host.snapshot('u','li').rules,prior);
  assert.ok(!host.hints('u','li','标注').includes('untrusted note'));
});
test('verified trials promote, regressions withdraw, square geometry is never accepted as a circle',()=>{
  const e=observe('qgis绘制 5 个圆，保存为图片文件',[{type:'toolCall',name:'write_file',args:{path:'data.geojson',content:JSON.stringify({features:[{geometry:{type:'Polygon',coordinates:[[1,2,3,4,1]]}}]})}}],'done',10,'pass');
  assert.equal(e.verified,false);assert.equal(e.topic,'geometry');
  let state=evolve(undefined,review(e));
  for(let i=0;i<3;i++)state=evolve(state,review({...e,square:false,outcome:'ok',verified:true}));
  assert.equal(state.phase,'active');
  for(let i=0;i<2;i++)state=evolve(state,review(e));assert.equal(state.phase,'withdrawn');
});
test('three turns preserve circle radii and reject changed data',t=>{
  const {db:{dataDir:dir}}=fixture(t),h=[];
  for(const [i,q] of ['qgis绘制 5 个圆，保存为图片文件','把5个圆的半径改成不一样大小','给每个圆标注半径数值'].entries()){
    const edit=followUp(q,h),plan=shapePlan(dir,q,edit,'render_abc'+i,'driver');
    if(i)assert.equal(edit.method,'qgis');
    const {path,content}=plan.prepare,features=JSON.parse(content).features;
    assert.equal(features.length,5);assert.equal(features[0].geometry.coordinates[0].length,97);
    assert.equal(new Set(features.map(f=>f.properties.radius)).size,i?5:1);
    assert.ok(features.every(f=>f.properties.label===(i===2)));
    const usedFor=plan.args.outputs[0],digest=createHash('sha256').update(content).digest('hex');
    writeFileSync(join(dir,path),content);
    h.push({role:'user',content:q},{role:'assistant',content:'done',turnFiles:{files:[path,usedFor],sources:[{path,digest,usedFor}],checked:[usedFor]}});
    assert.equal(plan.confirm('nonuniform'), '');assert.ok(plan.confirm(`verified shapes ${digest} 5 ${i===2?5:0}`));
    if(i===1){writeFileSync(join(dir,path),'changed');const next='给每个圆标注半径数值';assert.equal(shapePlan(dir,next,followUp(next,h),'render_c','driver'),undefined);writeFileSync(join(dir,path),content);}
  }
  const prev=[{role:'user',content:'matlab绘制正弦曲线'},{role:'assistant',content:'done'}];
  assert.equal(followUp('把定义域改成 [0, 4π] 重新绘制',prev).method,'matlab');
});
