import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareStats, quality, recentUses, type Store } from './skill-stats.js';
import { toolMemory } from './tool-memory.js';
import { refreshWarmCatalog } from './skill-catalog.js';

const day = 86400000;
const batch = 16;
const hash = (s:string) => createHash('sha256').update(s).digest('hex');
const privateSkill = `s.enabled=1 AND s.scope='user' AND s.owner_user_id IS NOT NULL AND NOT EXISTS
  (SELECT 1 FROM resource_grants g WHERE g.resource_type='skill' AND g.resource_id=s.id AND g.granted=1 AND g.user_id<>s.owner_user_id)`;
type Item = { id:string; owner_user_id:string; name:string; content:string; updated_at:string; last_used:number; archived:number; checked:number; digest:string|null };
type Info = Item & { uses:number; frequency:number; passed:number; failed:number; recovered:number; similar:string|null; similarity:number };

export function prepareMaintenance(db:Store) {
  prepareStats(db);
  db.run(`CREATE TABLE IF NOT EXISTS li_skill_bands(skill TEXT REFERENCES skills(id) ON DELETE CASCADE,
    owner TEXT, band TEXT, PRIMARY KEY(owner,band,skill))`);
  db.run('CREATE INDEX IF NOT EXISTS li_bands_by_skill ON li_skill_bands(skill)');
  db.run(`CREATE TABLE IF NOT EXISTS li_memory_groups(memory TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE, owner TEXT, digest TEXT)`);
  db.run('CREATE INDEX IF NOT EXISTS li_memory_digest ON li_memory_groups(owner,digest)');
  db.run(`CREATE TRIGGER IF NOT EXISTS li_memory_edit AFTER UPDATE ON memories BEGIN DELETE FROM li_memory_groups WHERE memory=NEW.id; END`);
  db.run('CREATE INDEX IF NOT EXISTS li_memory_enabled ON memories(scope,updated_at DESC) WHERE enabled=1');
  db.run(`CREATE INDEX IF NOT EXISTS li_running ON chat_messages(status) WHERE status='streaming'`);
}

// Small, deterministic sketches select possible matches without comparing every
// document pair. Only equality of the complete normalized body permits merging.
function sketch(content:string) {
  const words=content.slice(0,12000).toLowerCase().match(/[a-z0-9_]+|[\p{Script=Han}]/gu) || [];
  const features=new Set<number>();
  const bands=Array<number>(8).fill(0xffffffff);
  for (let i=2;i<words.length;i++) {
    const s=words[i-2]+' '+words[i-1]+' '+words[i];
    let n=2166136261;
    for (let j=0;j<s.length;j++) n=Math.imul(n^s.charCodeAt(j),16777619);
    n>>>=0;
    features.add(n);
    bands[n%8]=Math.min(bands[n%8],n);
  }
  return {features,bands:bands.filter(n=>n!==0xffffffff).map(String)};
}

function inspect(db:Store,row:Item,now:number) {
  // A different display heading alone does not constitute another procedure.
  const raw=row.content.replace(/\r\n/g,'\n').trim();
  const body=stripHeading(raw,row.name);
  const digest=body ? hash(body) : null;
  const modified=Date.parse(row.updated_at);
  const archived=Number(Math.max(modified,row.last_used || 0)<now-90*day);
  if (row.checked && row.digest===digest && row.checked>now-7*day) {
    if (row.archived!==archived) db.run('UPDATE li_skill_stats SET archived=? WHERE skill=?',archived,row.id);
    return;
  }
  const duplicate=digest && db.get(`SELECT 1 FROM li_skill_stats p JOIN skills s ON s.id=p.skill WHERE p.digest=?
    AND s.owner_user_id=? AND s.id<>? AND ${privateSkill} LIMIT 1`,digest,row.owner_user_id,row.id);
  const {features,bands}=sketch(duplicate?'':body);
  let similar:string|null=null, similarity=0;
  if (features.size>=12 && bands.length) {
    const ids=db.all<{skill:string}>(`SELECT skill,count(*) AS matches FROM (SELECT skill FROM li_skill_bands
      WHERE owner=? AND band IN (${bands.map(()=>'?').join(',')}) AND skill<>? LIMIT 128) GROUP BY skill ORDER BY matches DESC LIMIT 5`,row.owner_user_id,...bands,row.id);
    for (const {skill} of ids) {
      const other=db.get<{content:string;name:string}>(`SELECT s.name,substr(s.content,1,12000) AS content FROM skills s JOIN li_skill_stats p ON p.skill=s.id
        WHERE s.id=? AND s.owner_user_id=? AND ${privateSkill} AND p.digest<>?`,skill,row.owner_user_id,digest);
      if (!other) continue;
      const b=sketch(stripHeading(other.content.replace(/\r\n/g,'\n').trim(),other.name)).features;
      let common=0;
      for (const k of features) if (b.has(k)) common++;
      const score=common/(features.size+b.size-common);
      if (score>=0.8 && score>similarity) {similar=skill;similarity=score;}
    }
  }
  db.run('DELETE FROM li_skill_bands WHERE skill=?',row.id);
  if (features.size>=12) for (const key of bands) db.run('INSERT INTO li_skill_bands VALUES(?,?,?)',row.id,row.owner_user_id,key);
  db.run(`INSERT INTO li_skill_stats(skill,digest,archived,similar,similarity,checked) VALUES(?,?,?,?,?,?)
    ON CONFLICT(skill) DO UPDATE SET digest=excluded.digest,archived=excluded.archived,similar=excluded.similar,
    similarity=excluded.similarity,checked=excluded.checked`,row.id,digest,archived,similar,similarity,now);
}

function stripHeading(raw:string,name:string) {
  return raw.startsWith(`# ${name}\n`) ? raw.slice(name.length+3).trim() : raw;
}

function report(db:Store,userId:string,root:string) {
  const marker='<!-- li-library:v1 -->';
  const file=join(root,'li-library.md');
  const st=lstatSync(file,{throwIfNoEntry:false});
  if (st && (!st.isFile() || st.nlink!==1 || st.size>128*1024)) return;
  const previous=st?readFileSync(file,'utf8'):'';
  if (st && !previous.startsWith(marker)) return;
  const rows=db.all<Info>(`SELECT s.name,s.id,p.* FROM skills s JOIN li_skill_stats p ON p.skill=s.id
    WHERE s.owner_user_id=? AND ${privateSkill} ORDER BY p.last_used DESC,s.updated_at DESC LIMIT 100`,userId);
  const groups=db.get<{n:number}>('SELECT count(*)-count(distinct digest) AS n FROM li_memory_groups WHERE owner=?',userId)?.n || 0;
  if (!rows.length && !groups && !st) return;
  const lines=[marker,'# li 个人技能库','','自动整理结果，最多列出最近使用或修改的 100 项个人技能。按名称或 ID 加载可唤醒归档技能。',
    `已折叠 ${groups} 条重复记忆。评分根据工具执行结果估算，未经评估的技能显示为 —。`, '',
    '近期热度按每 30 天减半计算。相似度达到 90% 的技能共用推荐位，原件独立保留。','',
    '| 技能 | 使用次数 | 近期热度 | 最近使用 UTC | 直接通过 / 修复通过 / 未解决 | 评分 | 状态 |','|---|---:|---:|---|---|---:|---|'];
  for (const r of rows) {
    const states:string[]=[];
    if (r.archived) states.push('已归档');
    if (r.digest && db.get(`SELECT 1 FROM li_skill_stats p JOIN skills s ON s.id=p.skill WHERE p.digest=? AND s.owner_user_id=? AND s.id<>? AND ${privateSkill} LIMIT 1`,r.digest,userId,r.id)) states.push('同文合并');
    if (r.similar && db.get(`SELECT 1 FROM skills s WHERE s.id=? AND s.owner_user_id=? AND ${privateSkill}`,r.similar,userId)) states.push(`近似 ${r.similar} (${Math.round(r.similarity*100)}%)`);
    const score=r.passed+r.failed+r.recovered ? Math.round(quality(r)*100) : '—';
    lines.push(`| ${r.name.replace(/[\r\n|<>\[\]]/g,' ').slice(0,120)} (${r.id}) | ${r.uses} | ${recentUses(r,Date.now()).toFixed(1)} | ${r.last_used?new Date(r.last_used).toISOString().slice(0,10):'—'} | ${r.passed} / ${r.recovered} / ${r.failed} | ${score} | ${states.join('，') || '活跃'} |`);
  }
  const text=lines.join('\n')+'\n';
  if (text===previous) return;
  const tmp=file+'.'+randomUUID()+'.tmp';
  try {writeFileSync(tmp,text,{flag:'wx',mode:0o600});renameSync(tmp,file);}
  finally {try {unlinkSync(tmp);} catch { /* renamed */ }}
}

export function maintenancePass(db:Store,now=Date.now(),owner?:string) {
  prepareMaintenance(db);
  let skills=0, memories=0, users=0, phase=0;
  return function step() {
    if (phase===0) {
      let processed=false;
      const process=()=>{
        const items=db.all<Item & {cursor:number}>(`SELECT s.rowid AS cursor,s.id,s.name,s.owner_user_id,s.updated_at,
          CASE WHEN p.checked>? AND p.digest IS NOT NULL THEN NULL ELSE s.content END AS content,p.last_used,p.checked,p.archived,p.digest
          FROM skills s LEFT JOIN li_skill_stats p ON p.skill=s.id WHERE s.rowid>? AND ${privateSkill} AND (? IS NULL OR s.owner_user_id=?) ORDER BY s.rowid LIMIT ?`,now-7*day,skills,owner??null,owner??null,batch);
        const begin=performance.now();
        for (const row of items) {
          if (row.content===null) {
            const archived=Number(Math.max(Date.parse(row.updated_at),row.last_used || 0)<now-90*day);
            if (row.archived!==archived) db.run('UPDATE li_skill_stats SET archived=? WHERE skill=?',archived,row.id);
          } else inspect(db,row,now);
          processed=true; skills=row.cursor;
          if (performance.now()-begin>8) break;
        }
      };
      if (db.transaction) db.transaction(process); else process();
      if (processed) refreshWarmCatalog(db);
      else phase++;
    } else if (phase===1) {
      const items=db.all<{cursor:number;id:string;owner_user_id:string;title:string;content:string}>(`SELECT m.rowid AS cursor,m.id,m.owner_user_id,m.title,m.content FROM memories m
        LEFT JOIN li_memory_groups g ON g.memory=m.id WHERE m.rowid>? AND g.memory IS NULL AND m.scope='user' AND m.enabled=1
        AND m.owner_user_id IS NOT NULL AND (? IS NULL OR m.owner_user_id=?) ORDER BY m.rowid LIMIT ?`,memories,owner??null,owner??null,batch);
      for (const m of items) {
        db.run('INSERT OR IGNORE INTO li_memory_groups VALUES(?,?,?)',m.id,m.owner_user_id,hash(JSON.stringify([m.title.trim(),m.content.trim()])));
        memories=m.cursor;
      }
      if (items.length<batch) phase++;
    } else {
      const user=db.get<{cursor:number;id:string}>('SELECT rowid AS cursor,id FROM users WHERE rowid>? AND (? IS NULL OR id=?) ORDER BY rowid LIMIT 1',users,owner??null,owner??null);
      if (!user) return false;
      users=user.cursor;
      if (/^[\w-]+$/.test(user.id)) {
        const root=join(db.dataDir,'workspaces',user.id);
        if (lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) {
          if (lstatSync(join(root,'li-tool-memory.md'),{throwIfNoEntry:false})?.isFile()) toolMemory({workspace:root,memoryRoot:root,userId:user.id});
          report(db,user.id,root);
        }
      }
    }
    return true;
  };
}

export function scheduleMaintenance(db:Store) {
  let step:ReturnType<typeof maintenancePass>|undefined;
  let timer:NodeJS.Timeout;
  function schedule(ms:number) {timer=setTimeout(tick,ms);timer.unref();}
  function tick() {
    try {
      if (db.get("SELECT 1 FROM realtime_calls WHERE status='active' LIMIT 1") || db.get("SELECT 1 FROM chat_messages WHERE status='streaming' LIMIT 1")) return schedule(60000);
      step ??= maintenancePass(db);
      if (step()) return schedule(60);
      step=undefined;
      schedule(6*3600000);
    } catch (e) {
      console.warn('[li] maintenance deferred', (e as NodeJS.ErrnoException).code || 'storage unavailable');
      schedule(60000);
    }
  }
  schedule(15000);
  return ()=>clearTimeout(timer);
}
