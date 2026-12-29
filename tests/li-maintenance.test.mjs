import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {suggestSkills,findSkill} from '../plugins/agents/src/agentic/skill-catalog.ts';
import {skillLearning} from '../plugins/agents/src/agentic/skill-learning.ts';
import {maintenancePass,scheduleMaintenance} from '../plugins/agents/src/agentic/skill-maintenance.ts';

function fixture(t) {
  const sql=new DatabaseSync(':memory:');
  const dataDir=mkdtempSync(join(tmpdir(),'li-scale-'));
  const root=join(dataDir,'workspaces','u');mkdirSync(root,{recursive:true});
  t.after(()=>{sql.close();rmSync(dataDir,{recursive:true,force:true});});
  sql.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE skills(id TEXT PRIMARY KEY,name TEXT,description TEXT,scope TEXT,owner_user_id TEXT,enabled INTEGER,content TEXT,tags_json TEXT,updated_at TEXT);
    CREATE TABLE resource_grants(resource_type TEXT,resource_id TEXT,user_id TEXT,granted INTEGER);
    CREATE TABLE users(id TEXT PRIMARY KEY);INSERT INTO users VALUES('u');
    CREATE TABLE memories(id TEXT PRIMARY KEY,title TEXT,content TEXT,scope TEXT,owner_user_id TEXT,enabled INTEGER,updated_at TEXT);
    CREATE TABLE realtime_calls(status TEXT);CREATE TABLE chat_messages(status TEXT);`);
  const db={dataDir,...Object.fromEntries(['get','all','run'].map(k=>[k,(q,...args)=>sql.prepare(q)[k](...args)])),
    transaction(fn){sql.exec('BEGIN IMMEDIATE');try{const r=fn();sql.exec('COMMIT');return r;}catch(e){sql.exec('ROLLBACK');throw e;}}};
  const ctx={db,userId:'u',memoryRoot:root,workspace:root};
  const add=(id,body,age=0,owner='u')=>db.run(`INSERT INTO skills VALUES(?,?,?,'user',?,1,?,'[]',?)`,id,id,'钻孔',owner,body,new Date(Date.now()-age*86400000).toISOString());
  const query=(q='钻孔')=>suggestSkills(db,q,r=>r.owner_user_id==='u').map(r=>r.id);
  const pass=()=>{const step=maintenancePass(db);let n=0;while(step())assert.ok(++n<100);};
  return {db,ctx,root,add,query,pass};
}

test('deduplicate equivalent procedures without destroying aliases, flag differences, archive and reactivate',t=>{
  const {add,ctx,db,root,query,pass}=fixture(t);
  const body='读取钻孔数据库并校验所有字段类型，按深度从小到大排序，逐项核对坐标、标高、岩性，导出报表并比对总行数。';
  add('alpha','# alpha\n'+body);add('beta','# beta\n'+body);add('gamma',body+'最后复核。');
  add('old','不同的任务',120);add('foreign',body,0,'other');add('shared',body,120);
  db.run("INSERT INTO resource_grants VALUES('skill','shared','other',1)");
  assert.equal(query().length,5);pass();
  assert.equal(query().length,2);assert.ok(query().includes('shared'));
  const grouped=suggestSkills(db,'钻孔',r=>r.owner_user_id==='u');
  assert.ok(grouped.some(r=>r.description.includes('近似版本')));
  assert.equal(query('gamma')[0],'gamma');assert.match(findSkill(ctx,'gamma').content,/最后复核/);
  assert.ok(!query().includes('old'));assert.equal(query('old')[0],'old');
  assert.equal(findSkill(ctx,'beta').content,'# beta\n'+body);
  const report=readFileSync(join(root,'li-library.md'),'utf8');
  assert.match(report,/同文合并/);assert.match(report,/近似/);assert.match(report,/已归档/);assert.doesNotMatch(report,/foreign|shared/);
  const l=skillLearning(ctx);l.load(findSkill(ctx,'old'));assert.ok(query().includes('old'));
  db.run("UPDATE skills SET content='independent' WHERE id='beta'");assert.equal(query().length,4);
  db.run("UPDATE skills SET content='new workflow' WHERE id='alpha'");assert.equal(query().length,5);
  db.run("DELETE FROM skills WHERE id='alpha'");assert.ok(query().includes('beta'));
});

test('count a load once per run, score only attributable observations and reset on edits',t=>{
  const {add,ctx,db,query}=fixture(t);
  add('good','a');add('poor','b');
  const run=(id,events,done=true)=>{
    const l=skillLearning(ctx);l.load(findSkill(ctx,id));l.load(findSkill(ctx,id));
    for(const [error,text] of events) l.observe('run_command','target',error,text);
    l.finish(done);l.finish(done);
  };
  run('good',[[false,'ok']]);run('good',[[true,'bad'],[false,'ok']]);run('poor',[[true,'bad']]);
  run('poor',[[true,'timeout']]);run('poor',[[false,'ok']],false);
  assert.equal(query()[0],'good');
  const check=()=>db.all('SELECT uses,passed,recovered,failed FROM li_skill_stats ORDER BY skill').map(r=>Object.values(r));
  assert.deepEqual(check(),[[2,1,1,0],[3,0,0,1]]);
  db.run("UPDATE skills SET content='fixed' WHERE id='poor'");assert.deepEqual(check()[1],[3,0,0,0]);
  db.run("INSERT INTO resource_grants VALUES('skill','good','other',1)");assert.equal(check().length,1);
});

test('one edit reloads one metadata row, deletion removes old terms and permission changes stay live',t=>{
  const {db,add,query}=fixture(t);
  for(let i=0;i<1000;i++) add('test'+i,'content');
  query();const read=db.all;const fetched=[];
  db.all=(q,...args)=>{const rows=read(q,...args);if(q.includes('substr(s.description'))fetched.push(rows.length);return rows;};
  db.run("UPDATE skills SET name='新地图',description='坐标' WHERE id='test1'");
  assert.deepEqual(query('地图'),['test1']);assert.deepEqual(fetched,[1]);
  db.run("DELETE FROM skills WHERE id='test1'");assert.deepEqual(query('地图'),[]);
  add('recover','new');assert.deepEqual(query('地图'),[]);assert.deepEqual(fetched,[1,0,1]);
});

test('background task yields during live activity and cleans only managed memory records',t=>{
  const {db,root,add}=fixture(t);add('example','body');
  const f=join(root,'li-tool-memory.md');
  writeFileSync(f,'note\n<!-- li-tool-memory:v1 -->\n| read_file | 路径 | 2 | 0 | 2000-01-01 |\n<!-- /li-tool-memory -->\nkeep');
  db.run("INSERT INTO memories VALUES('1','pref','text','user','u',1,'a'),('2','pref','text','user','u',1,'b')");
  db.run("INSERT INTO chat_messages VALUES('streaming')");
  t.mock.timers.enable({apis:['setTimeout']});
  const stop=scheduleMaintenance(db);
  t.mock.timers.tick(15001);assert.match(readFileSync(f,'utf8'),/2000/);
  db.run('DELETE FROM chat_messages');db.run("INSERT INTO realtime_calls VALUES('active')");
  t.mock.timers.tick(60001);assert.match(readFileSync(f,'utf8'),/2000/);
  db.run('DELETE FROM realtime_calls');t.mock.timers.tick(60001);
  for(let i=0;i<6;i++) t.mock.timers.tick(61);
  stop();assert.doesNotMatch(readFileSync(f,'utf8'),/2000/);assert.match(readFileSync(f,'utf8'),/keep/);
  assert.match(readFileSync(join(root,'li-library.md'),'utf8'),/折叠 1/);
  assert.equal(db.get('SELECT count(*) AS n FROM memories').n,2);
});
