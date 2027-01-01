import {createHash} from 'node:crypto';
import {mkdirSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {HttpError,newId,nowIso} from '@nexus/core';
import {fileAt,inventory,maxBytes} from '../../../skills/src/packages.js';
import type {LearningStore as DB} from './host.js';

type Doc={id:string;title:string;content:string};
const revision=(d:Doc)=>createHash('sha256').update(JSON.stringify([d.title,d.content])).digest('hex');
const conflict=()=>{throw new HttpError(409,'REVISION_CHANGED','内容已变更，请重新打开后再修改');};

// Only personal resources. Neither model fields nor shared resources are writable here.
export function learningLibrary(db:DB,owner:string,agent:string,kind:string,key:string,change?:Record<string,unknown>,insideTransaction=false){
  if(!['prompt','memory','skill'].includes(kind))throw new HttpError(400,'INVALID_KIND','未知资源类型');
  const prompt=kind==='prompt',skill=kind==='skill',table=skill?'skills':'memories',column=skill?'name':'title';
  const scope=prompt?agent:'';
  db.run(`CREATE TABLE IF NOT EXISTS learning_edits(owner TEXT REFERENCES users(id) ON DELETE CASCADE,agent TEXT,kind TEXT,target TEXT,previous TEXT,expected TEXT,at TEXT)`);
  db.run('CREATE INDEX IF NOT EXISTS learning_edit_scope ON learning_edits(owner,agent,kind,target)');
  for(const [type,source] of [['skill','skills'],['memory','memories'],['prompt','agents']]){
    if(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",source))db.run(`CREATE TRIGGER IF NOT EXISTS learning_cleanup_${type} AFTER DELETE ON ${source} BEGIN DELETE FROM learning_edits WHERE kind='${type}' AND target=OLD.id; END`);
  }
  const personal=`owner_user_id=? AND scope='user' AND NOT EXISTS (SELECT 1 FROM resource_grants g WHERE g.resource_type='${kind}' AND g.resource_id=${table}.id AND g.granted=1 AND g.user_id<>${table}.owner_user_id)`;
  const list=prompt?[]:db.all(`SELECT id,${column} title FROM ${table} WHERE ${personal} ORDER BY updated_at DESC`,owner);
  const id=prompt?agent:key;
  const current:Doc|undefined=prompt?{id,title:'个人提示词',content:db.get<{content:string}>('SELECT custom_instruction content FROM user_agent_settings WHERE user_id=? AND agent_id=?',owner,agent)?.content||''}:
    id?db.get<Doc>(`SELECT id,${column} title,content FROM ${table} WHERE id=? AND ${personal}`,id,owner):{id:'',title:'',content:''};
  if(!current)throw new HttpError(404,'NOT_FOUND','个人资源不可用');
  const args=[owner,scope,kind,id];
  const old=db.get<{previous:string;expected:string;at:string;n:number}>('SELECT rowid n,* FROM learning_edits WHERE owner=? AND agent=? AND kind=? AND target=? ORDER BY rowid DESC LIMIT 1',...args);
  const version=revision(current),restore=old?.expected===version?JSON.parse(old.previous) as Doc:undefined;
  if(!change)return {list,current,version,restore};
  if(change.version!==version||change.restore&&!restore)conflict();
  const title=prompt?current.title:change.restore?restore!.title:String(change.title??'').trim();
  const content=change.restore?restore!.content:typeof change.content==='string'?change.content:'';
  if(!title||title.length>(skill?120:160)||content.length>(prompt?2000:skill?200000:50000)||!change.restore&&!prompt&&!content.trim()||content.includes('\0'))throw new HttpError(400,'INVALID_CONTENT','请检查名称、内容和长度');
  if(!prompt&&db.get(`SELECT 1 FROM ${table} WHERE owner_user_id=? AND scope='user' AND ${column}=? COLLATE NOCASE AND id<>?`,owner,title,id))throw new HttpError(409,'DUPLICATE','已有同名个人资源');
  const target=id||newId(skill?'skl':'mem'),now=nowIso();
  const next=revision({id:target,title,content});
  if(next===version)return {id:target};
  const dir=join(db.dataDir,'skills','user',target);
  let temp='';
  try{
    if(skill){
      if(!/^[\w-]+$/.test(target))conflict();
      const files=inventory(dir).filter(f=>f.path.toLowerCase()!=='skill.md');
      if(files.length>=512||files.reduce((n,f)=>n+f.size,Buffer.byteLength(content))>maxBytes)throw new HttpError(413,'TOO_LARGE','技能超过容量限制');
      mkdirSync(dir,{recursive:true});temp=join(dir,newId('draft'));writeFileSync(temp,content,{flag:'wx'});
    }
    const apply=()=>{
      if(prompt)db.run(`INSERT INTO user_agent_settings(user_id,agent_id,custom_instruction,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id,agent_id) DO UPDATE SET custom_instruction=excluded.custom_instruction,updated_at=excluded.updated_at`,owner,agent,content,now);
      else if(id)db.run(`UPDATE ${table} SET ${column}=?,content=?,updated_at=? WHERE id=? AND scope='user' AND owner_user_id=?`,title,content,now,id,owner);
      else db.run(`INSERT INTO ${table}(id,${column},content,tags_json,scope,owner_user_id,enabled,created_at,updated_at) VALUES(?,?,?,'["agent-self-improvement"]','user',?,1,?,?)`,target,title,content,owner,now,now);
      if(change.restore)db.run('DELETE FROM learning_edits WHERE rowid=?',old!.n);
      else if(id){
        db.run('INSERT INTO learning_edits VALUES(?,?,?,?,?,?,?)',...args,JSON.stringify(current),next,now);
        db.run('DELETE FROM learning_edits WHERE rowid IN (SELECT rowid FROM learning_edits WHERE owner=? AND agent=? AND kind=? AND target=? ORDER BY rowid DESC LIMIT -1 OFFSET 5)',...args);
      }
      if(skill)renameSync(temp,fileAt(dir,'SKILL.md'));
    };
    if(insideTransaction)apply();else db.transaction!(apply);
  }finally{if(temp)rmSync(temp,{force:true});}
  return {id:target};
}
