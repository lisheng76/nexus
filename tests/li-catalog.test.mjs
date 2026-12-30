import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { findSkill, suggestSkills } from '../plugins/agents/src/agentic/skill-catalog.ts';

function fixture(t) {
  const sql=new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  sql.exec(`CREATE TABLE skills(id TEXT PRIMARY KEY,name TEXT,description TEXT,scope TEXT,owner_user_id TEXT,enabled INTEGER,content TEXT,tags_json TEXT,updated_at INTEGER);
    CREATE TABLE resource_grants(resource_type TEXT,resource_id TEXT,user_id TEXT,granted INTEGER);
    INSERT INTO skills VALUES('old','地质剖面','绘制钻孔图','user','u',1,'original','["geology"]',0);
    INSERT INTO skills VALUES('secret','私有钻孔','钻孔图','user','other',1,'private','[]',2);
    WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1000)
    INSERT INTO skills SELECT 'new'||x,'导出'||x,'输出表格','system',NULL,1,'body','[]',x FROM n;`);
  const db=Object.fromEntries(['get','all','run'].map(k=>[k,(q,...args)=>sql.prepare(q)[k](...args)]));
  return {db,ctx:{db,userId:'u'},search:q=>suggestSkills(db,q,r=>r.owner_user_id!=='other').map(r=>r.id)};
}

test('rank older skills by name, Chinese phrase or tag and bound prompt size',t=>{
  const {search,ctx}=fixture(t);
  for(const q of ['请画地质剖面','生成钻孔图','GEOLOGY']) assert.deepEqual(search(q),['old']);
  assert.equal(search('导出表格').length,5);
  assert.deepEqual(search('你好'),[]);
  assert.equal(findSkill(ctx,'old').content,'original');
  assert.equal(findSkill(ctx,'地质剖面').id,'old');
  assert.throws(()=>findSkill(ctx,'导出'),/候选/);
});

test('grant edits, disable, insert, content edit and delete are immediately visible',t=>{
  const {db,ctx,search}=fixture(t);
  search('地质');
  assert.throws(()=>findSkill(ctx,'secret'));
  assert.throws(()=>findSkill({...ctx,userRole:'superadmin'},'secret'));
  db.run("INSERT INTO resource_grants VALUES('skill','secret','u',1)");
  assert.equal(findSkill(ctx,'secret').content,'private');
  db.run('UPDATE resource_grants SET granted=0');
  assert.throws(()=>findSkill(ctx,'私有钻孔'));
  db.run("UPDATE skills SET enabled=0 WHERE id='old'");
  assert.deepEqual(search('地质'),[]);assert.throws(()=>findSkill(ctx,'old'));
  db.run("INSERT INTO skills VALUES('abc','新式地图','地图','user','u',1,'before','[]',3)");
  assert.deepEqual(search('地图'),['abc']);
  db.run("UPDATE skills SET description='剖面',content='after' WHERE id='abc'");
  assert.deepEqual(search('剖面'),['abc']);assert.equal(findSkill(ctx,'abc').content,'after');
  db.run("DELETE FROM skills WHERE id='abc'");assert.deepEqual(search('剖面'),[]);
});
