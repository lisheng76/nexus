import type { AgenticContext } from './builtin-tools.js';
import {canRunHostCommands} from './permissions.js';
import { prepareStats, quality, recentUses } from './skill-stats.js';

type DB = NonNullable<AgenticContext['db']>;
type Entry = { id:string; name:string; description:string; scope:string; owner_user_id:string | null; tags_json:string;
  updated_at:string; uses:number; passed:number; failed:number; recovered:number; archived:number; digest:string|null;
  frequency:number; last_used:number; similar:string|null; similarity:number };
type Posting = { names:Set<number>; tags:Set<number>; descriptions:Set<number> };
type Catalog = { revision:number; rows:Entry[]; terms:Map<string,Posting>; slots:Map<string,number>; free:number[] };
const cache = new WeakMap<DB,Catalog>();
const initialized = new WeakSet<DB>();

// The catalog contains metadata only. Read permissions are evaluated afresh on
// every lookup, including when a grant changes without touching a skill row.
function initialize(db:DB) {
  if (initialized.has(db)) return;
  db.run('CREATE INDEX IF NOT EXISTS li_skill_name ON skills(name COLLATE NOCASE, updated_at DESC) WHERE enabled=1');
  db.run('CREATE INDEX IF NOT EXISTS li_skill_recent ON skills(updated_at DESC) WHERE enabled=1');
  db.run('CREATE INDEX IF NOT EXISTS li_skill_grants ON resource_grants(user_id,resource_type,resource_id)');
  prepareStats(db);
  for (const op of ['INSERT','DELETE','UPDATE']) {
    db.run(`DROP TRIGGER IF EXISTS li_catalog_${op}`);
  }
  initialized.add(db);
}

export function tokens(text:string) {
  const result = new Set<string>();
  for (const word of text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu) || []) {
    if (/^[a-z0-9]/.test(word)) {
      if (word.length>1 || /\d/.test(word)) result.add(word);
    } else {
      for (let i=1;i<word.length;i++) result.add(word.slice(i-1,i+1));
    }
  }
  return result;
}

const metadata = `SELECT s.id,s.name,s.scope,s.owner_user_id,s.updated_at,substr(s.description,1,320) AS description,
  substr(s.tags_json,1,320) AS tags_json,p.uses,p.passed,p.failed,p.recovered,p.archived,p.digest,p.last_used,p.frequency,p.similar,p.similarity
  FROM skills s LEFT JOIN li_skill_stats p ON p.skill=s.id WHERE s.enabled=1`;

function indexRow(c:Catalog,row:Entry) {
    const index=c.free.pop() ?? c.rows.length;
    c.slots.set(row.id,index);
    c.rows[index]=row;
    const seen = new Set<string>();
    for (const field of ['names','tags','descriptions'] as const) {
      const source = field==='names' ? row.name : field==='tags' ? row.tags_json : row.description;
      for (const term of tokens(source)) {
        if (seen.has(term)) continue;
        seen.add(term);
        let list = c.terms.get(term);
        if (!list) { list={names:new Set(),tags:new Set(),descriptions:new Set()}; c.terms.set(term,list); }
        list[field].add(index);
      }
    }
}

function removeRow(c:Catalog,id:string) {
  const index=c.slots.get(id);
  if (index===undefined) return;
  const row=c.rows[index];
  for (const token of tokens(`${row.name} ${row.tags_json} ${row.description}`)) {
    const p=c.terms.get(token);
    if (!p) continue;
    p.names.delete(index); p.tags.delete(index); p.descriptions.delete(index);
    if (!p.names.size && !p.tags.size && !p.descriptions.size) c.terms.delete(token);
  }
  delete c.rows[index]; c.slots.delete(id); c.free.push(index);
}

function catalog(db:DB) {
  initialize(db);
  const revision=db.get<{n:number}>('SELECT coalesce(max(seq),0) AS n FROM li_skill_changes')!.n;
  const c=cache.get(db);
  if (c && revision===c.revision) return c;
  if (!c || revision<c.revision) {
    const next:Catalog={revision,rows:[],terms:new Map(),slots:new Map(),free:[]};
    for (const row of db.all<Entry>(metadata)) indexRow(next,row);
    cache.set(db,next);
    return next;
  }
  const changes=db.all<{skill:string}>('SELECT skill FROM li_skill_changes WHERE seq>? AND seq<=?',c.revision,revision);
  for (let i=0;i<changes.length;i+=256) {
    const ids=changes.slice(i,i+256).map(r=>r.skill);
    const updated=db.all<Entry>(`${metadata} AND s.id IN (${ids.map(()=>'?').join(',')})`,...ids);
    for (const id of ids) removeRow(c,id);
    for (const row of updated) indexRow(c,row);
  }
  c.revision=revision;
  return c;
}

export function refreshWarmCatalog(db:DB) {
  if (cache.has(db)) catalog(db);
}

export function suggestSkills(db:DB, query:string, visible:(row:Entry)=>boolean, limit=5) {
  const {rows,terms,slots} = catalog(db);
  const text = query.slice(0,4096).toLowerCase();
  const scores = new Float64Array(rows.length);
  const candidates:number[]=[];
  for (const term of [...tokens(text)].slice(0,64)) {
    const hits = terms.get(term);
    if (!hits) continue;
    const weight = 1 + Math.log((1+slots.size)/(1+hits.names.size+hits.tags.size+hits.descriptions.size));
    for (const [list,boost] of [[hits.names,4],[hits.tags,2],[hits.descriptions,1]] as const) {
      for (const index of list) {
        if (!scores[index]) candidates.push(index);
        scores[index]+=weight*boost;
      }
    }
  }
  const picks:number[]=[];
  const cold:number[]=[];
  const now=Date.now();
  const alternatives=new Map<number,number[]>();
  const relatedDigest=(r:Entry)=>{
    const target=r.similar && r.similarity>=0.9 ? slots.get(r.similar) : undefined;
    return target!==undefined && rows[target].owner_user_id===r.owner_user_id ? rows[target].digest : null;
  };
  for (const index of candidates) {
    const row=rows[index];
    if (!visible(row)) continue;
    const explicit=text.includes(row.name.toLowerCase());
    if (row.uses) scores[index]*=1+0.36*(quality(row)-0.5)+Math.min(0.06,Math.log1p(recentUses(row,now))*0.012);
    if (explicit) scores[index]+=1000;
    const pool=row.archived && !explicit ? cold : picks;
    // Virtual merge: retain every alias and its permissions, select the best
    // matching representative only after visibility and relevance are known.
    if (row.digest) {
      const related=relatedDigest(row);
      const same=pool.findIndex(i=>rows[i].owner_user_id===row.owner_user_id && (rows[i].digest===row.digest ||
        (related && related===rows[i].digest) || relatedDigest(rows[i])===row.digest));
      if (same>=0) {
        const other=pool[same];
        const winner=scores[other]>=scores[index] ? other : index;
        const loser=winner===other?index:other;
        if (row.digest!==rows[other].digest || alternatives.has(loser)) {
          alternatives.set(winner,[...(alternatives.get(winner)||[]),...(row.digest!==rows[other].digest?[loser]:[]),...(alternatives.get(loser)||[])].slice(0,2));
        }
        if (winner===other) continue;
        pool.splice(same,1);
      }
    }
    let pos=pool.length;
    const priority=(scope:string)=>scope==='user'?0:scope==='admin'?1:2;
    while (pos && (scores[pool[pos-1]]<scores[index] || (scores[pool[pos-1]]===scores[index] && (priority(rows[pool[pos-1]].scope)>priority(row.scope) || (priority(rows[pool[pos-1]].scope)===priority(row.scope) && rows[pool[pos-1]].updated_at<row.updated_at))))) pos--;
    if (pos<limit) {
      pool.splice(pos,0,index);
      if (pool.length>limit) pool.pop();
    }
  }
  return (picks.length ? picks : cold).map(i=>{
    const related=alternatives.get(i);
    if (!related?.length) return rows[i];
    const variants=related.map(j=>`${rows[j].name.slice(0,24)} (${rows[j].id})`).join('、');
    return {...rows[i],description:`近似版本：${variants}。${rows[i].description}`};
  });
}

// Only prefetch a unique private skill. No fuzzy match can trigger a load on its own.
export function requestedSkill(ctx:AgenticContext,request:string){
  if(ctx.shared || ctx.childMode || (!ctx.memoryRoot&&ctx.agentId!=='li') || !ctx.userId || !ctx.db || /不用|不要|禁止|别用|删除|撤销|移除|停用|不使用/.test(request))return;
  const match=request.match(/^(?:请|帮我|请帮我)?(?:使用|用|调用|加载)\s*[「“《]?([^」”》\n，。]{1,80}?)[」”》]?\s*技能/);
  try{
    if(!match){
      if(/技能|回退|撤销|不要|不用|别|忽略|不需要|不必|禁止|无需|without|do not|don't/i.test(request))return;
      const text=request.toLowerCase();
      const hits=suggestSkills(ctx.db,request,row=>{
        if(row.scope!=='user'||row.owner_user_id!==ctx.userId||row.archived)return false;
        const tags:unknown=JSON.parse(row.tags_json||'[]');
        const matches=(v:string)=>v.length>=3 && (/^[a-z0-9_]+$/.test(v)?tokens(text).has(v):text.includes(v));
        if(canRunHostCommands(ctx) && matches(row.name.trim().toLowerCase()) && Array.isArray(tags) && tags.some(t=>typeof t==='string'&&t.startsWith('driver:')))return true;
        if(!(row.passed>=3)||row.failed>0||!(row.last_used>=Date.now()-30*86400000))return false;
        return matches(row.name.trim().toLowerCase())||(Array.isArray(tags)&&new Set(tags.filter(t=>typeof t==='string').map(t=>t.trim().toLowerCase()).filter(matches)).size>=2);
      },2);
      if(hits.length!==1)return;
      const hit=hits[0];
      const fresh=ctx.db.get<{id:string}>(`SELECT id FROM skills WHERE id=? AND updated_at=? AND enabled=1 AND scope='user' AND owner_user_id=?
        AND NOT EXISTS(SELECT 1 FROM resource_grants WHERE resource_type='skill' AND resource_id=? AND granted=1 AND user_id<>?)`,hit.id,hit.updated_at,ctx.userId,hit.id,ctx.userId);
      return fresh?.id;
    }
    const rows=ctx.db.all<{id:string}>(`SELECT id FROM skills WHERE owner_user_id=? AND scope='user' AND enabled=1 AND (id=? OR name=? COLLATE NOCASE) LIMIT 2`,ctx.userId,match[1].trim(),match[1].trim());
    return rows.length===1?rows[0].id:undefined;
  }catch{return;}
}

export function findSkill(ctx:AgenticContext, name:string) {
  const {db,userId}=ctx;
  if (!db || !userId) throw new Error('skill store unavailable');
  initialize(db);
  const q=name.trim();
  if (!q) throw new Error('name is required');
  const grants = new Map(db.all<{resource_id:string;granted:number}>(
    "SELECT resource_id,granted FROM resource_grants WHERE user_id=? AND resource_type='skill'",userId).map(r=>[r.resource_id,r.granted]));
  const visible = (r:Entry) => (r.scope==='system' || r.scope==='admin'
    ? grants.get(r.id)!==0 : r.owner_user_id===userId || grants.get(r.id)===1);
  const direct = db.get<Entry>('SELECT id,scope,owner_user_id FROM skills WHERE id=? AND enabled=1',q);
  let id=direct && visible(direct) ? direct.id : undefined;
  if (!id) {
    const exact = db.all<Entry>("SELECT id,scope,owner_user_id FROM skills WHERE enabled=1 AND name=? COLLATE NOCASE ORDER BY CASE scope WHEN 'user' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, updated_at DESC",q).filter(visible);
    id=(exact.find(r=>r.scope==='user'&&r.owner_user_id===userId) || exact[0])?.id;
  }
  if (!id) {
    const partial=catalog(db).rows.filter(r=>visible(r) && r.name.toLowerCase().includes(q.toLowerCase()));
    if (partial.length===1) id=partial[0].id;
    else {
      const hints=partial.length ? partial.slice(0,5) : suggestSkills(db,q,visible);
      throw new Error(`请按准确名称或 ID 加载技能。相关候选：${hints.map(r=>`${r.name} (${r.id})`).join('、') || '无'}`);
    }
  }
  const row=db.get<Entry & {content:string;updated_at:string;owner_user_id:string}>('SELECT * FROM skills WHERE enabled=1 AND id=?',id);
  if (!row || !visible(row)) throw new Error('技能不可用');
  return row;
}
