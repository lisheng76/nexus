import type {LearningStore} from './host.js';
import {learningLibrary} from './library.js';
import type {Evidence} from '../../../../skills/agent-self-improvement/scripts/review.mjs';
type Skill=typeof import('../../../../skills/agent-self-improvement/scripts/review.mjs');

export function prepareResources(db:LearningStore){
  db.run(`CREATE TABLE IF NOT EXISTS learning_preferences(owner TEXT,agent TEXT,threshold INTEGER,recent INTEGER,PRIMARY KEY(owner,agent))`);
  db.run(`CREATE TABLE IF NOT EXISTS learning_history(id TEXT PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,owner TEXT,agent TEXT,pattern TEXT,signal TEXT,changes TEXT)`);
  db.run('CREATE INDEX IF NOT EXISTS learning_pattern ON learning_history(owner,agent,pattern,signal)');
  db.run('CREATE INDEX IF NOT EXISTS learning_queue ON learning_history(signal) WHERE signal IS NULL');
  db.run(`INSERT OR IGNORE INTO learning_history SELECT id,owner,agent,'',json_extract(result,'$.signal'),'[]' FROM learning_jobs WHERE result IS NOT NULL`);
  db.run(`CREATE TABLE IF NOT EXISTS learning_assets(owner TEXT,agent TEXT,kind TEXT,topic TEXT,target TEXT,version TEXT,PRIMARY KEY(owner,agent,kind,topic))`);
  db.run(`CREATE TABLE IF NOT EXISTS learning_mcp(owner TEXT,agent TEXT,server TEXT,revision TEXT,failures INTEGER,note TEXT,PRIMARY KEY(owner,agent,server))`);
  for(const [table,key] of [['users','owner'],['agents','agent']])if(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",table)){
    db.run(`CREATE TRIGGER IF NOT EXISTS learning_resource_delete_${table} AFTER DELETE ON ${table} BEGIN
      DELETE FROM learning_preferences WHERE ${key}=OLD.id; DELETE FROM learning_history WHERE ${key}=OLD.id;
      DELETE FROM learning_assets WHERE ${key}=OLD.id; DELETE FROM learning_mcp WHERE ${key}=OLD.id; END`);
  }
}

const safeName=(s:string)=>s.replace(/[^a-zA-Z0-9_]/g,'_').slice(0,40);
// Resolve against known tool bindings only. Never store arguments, output, URLs or secrets.
export function mcpEvidence(db:LearningStore,owner:string,blocks:any[]){
  const calls=blocks.filter(b=>b.type==='toolCall'&&String(b.name).startsWith('mcp_'));
  if(!calls.length||!db.get("SELECT 1 FROM sqlite_master WHERE name='mcp_servers'"))return [];
  const servers=db.all<{id:string;name:string;tools_json:string;updated_at:string}>(`SELECT id,name,tools_json,updated_at FROM mcp_servers WHERE enabled=1 AND scope='user' AND owner_user_id=? AND NOT EXISTS
    (SELECT 1 FROM resource_grants WHERE resource_type='mcp' AND resource_id=mcp_servers.id AND granted=1 AND user_id<>?)`,owner,owner);
  const events=[];
  for(const call of calls.slice(-50)){
    const matches=servers.filter(s=>{
      try{return JSON.parse(s.tools_json).some((t:any)=>t.name&&call.name===`mcp_${safeName(s.name)}_${safeName(t.name)}`);}catch{return false;}
    });
    if(matches.length===1)events.push({id:matches[0].id,revision:matches[0].updated_at,failed:!!call.isError});
  }
  return events;
}

export function applyResources(db:LearningStore,mod:Skill,owner:string,agent:string,id:string,e:Evidence&{pattern?:string;mcp?:ReturnType<typeof mcpEvidence>},signal:string,threshold:number){
  const changes:string[]=[];
  const first=!db.get('SELECT 1 FROM learning_history WHERE id=? AND signal IS NOT NULL',id);
  db.run(`INSERT INTO learning_history VALUES(?,?,?,?,?,'[]') ON CONFLICT(id) DO UPDATE SET pattern=excluded.pattern,signal=excluded.signal`,id,owner,agent,e.pattern||'',signal);
  if(first)for(const m of e.mcp||[]){
    if(!db.get(`SELECT 1 FROM mcp_servers WHERE id=? AND owner_user_id=? AND scope='user' AND enabled=1 AND updated_at=? AND NOT EXISTS (SELECT 1 FROM resource_grants WHERE resource_type='mcp' AND resource_id=? AND user_id<>? AND granted=1)`,m.id,owner,m.revision,m.id,owner))continue;
    const old=db.get<{failures:number;note:string}>('SELECT failures,note FROM learning_mcp WHERE owner=? AND agent=? AND server=? AND revision=?',owner,agent,m.id,m.revision);
    const failures=m.failed?(old?.failures||0)+1:0;
    const note=mod.mcpAdvice(failures,!m.failed&&signal==='verified')||(m.failed&&old?.failures?old.note:'');
    db.run('INSERT OR REPLACE INTO learning_mcp VALUES(?,?,?,?,?,?)',owner,agent,m.id,m.revision,failures,note);
    if(note!==(old?.note||'')&&!changes.includes('MCP'))changes.push('MCP');
  }
  if(e.pattern&&signal!=='unknown'){
    const n=db.get<{n:number}>('SELECT count(*) n FROM learning_history WHERE owner=? AND agent=? AND pattern=? AND signal=?',owner,agent,e.pattern,signal)!.n;
    for(const doc of mod.improvements(e,n,threshold)){
      const {kind}=doc,keys=[owner,agent,kind,e.topic];
      const old=db.get<{target:string;version:string}>('SELECT target,version FROM learning_assets WHERE owner=? AND agent=? AND kind=? AND topic=?',...keys);
      const table=kind==='skill'?'skills':'memories';
      if(old&&!db.get(`SELECT 1 FROM ${table} WHERE id=? AND owner_user_id=? AND scope='user' AND enabled=1 AND NOT EXISTS (SELECT 1 FROM resource_grants WHERE resource_type=? AND resource_id=? AND granted=1 AND user_id<>?)`,old.target,owner,kind,old.target,owner))continue;
      const key=old?.target||'';
      const view=learningLibrary(db,owner,agent,kind,key);
      if(!view.current||old&&old.version!==view.version||view.current.content===doc.content)continue;
      if(!old&&view.list.some((s:any)=>s.title.toLowerCase()===doc.title.toLowerCase()))continue;
      const saved=learningLibrary(db,owner,agent,kind,key,{...doc,version:view.version},true);
      const version=learningLibrary(db,owner,agent,kind,saved.id!).version;
      db.run('INSERT OR REPLACE INTO learning_assets VALUES(?,?,?,?,?,?)',...keys,saved.id,version);
      changes.push(kind==='skill'?'技能':'记忆');
    }
  }
  db.run('UPDATE learning_history SET changes=? WHERE id=?',JSON.stringify(changes),id);
  return changes;
}
