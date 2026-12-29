import type { AgenticContext } from './builtin-tools.js';

export type Store = NonNullable<AgenticContext['db']>;
const ready = new WeakSet<Store>();

// One row per changed skill, including tombstones. Independent gateway processes
// can consume the same changes without acknowledging them for each other.
export function prepareStats(db:Store) {
  if (ready.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS li_skill_stats(
    skill TEXT PRIMARY KEY REFERENCES skills(id) ON DELETE CASCADE,
    uses INTEGER DEFAULT 0, last_used INTEGER DEFAULT 0, frequency REAL DEFAULT 0, passed INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0, recovered INTEGER DEFAULT 0, archived INTEGER DEFAULT 0,
    digest TEXT, similar TEXT, similarity REAL, checked INTEGER DEFAULT 0)`);
  db.run('CREATE INDEX IF NOT EXISTS li_digest ON li_skill_stats(digest)');
  db.run('CREATE INDEX IF NOT EXISTS li_related ON li_skill_stats(similar)');
  for (const op of ['UPDATE','DELETE']) {
    db.run(`CREATE TRIGGER IF NOT EXISTS li_clear_related_${op} AFTER ${op} ON skills BEGIN
      UPDATE li_skill_stats SET similar=NULL,similarity=NULL,checked=0 WHERE similar=OLD.id;
    END`);
  }
  db.run('CREATE TABLE IF NOT EXISTS li_skill_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, skill TEXT UNIQUE)');
  // A private skill that becomes shared must not retain personal ranking data.
  for (const op of ['INSERT','UPDATE']) {
    db.run(`CREATE TRIGGER IF NOT EXISTS li_granted_${op} AFTER ${op} ON resource_grants
      WHEN NEW.resource_type='skill' AND NEW.granted=1 BEGIN
      DELETE FROM li_skill_stats WHERE skill=NEW.resource_id AND EXISTS
        (SELECT 1 FROM skills WHERE id=NEW.resource_id AND owner_user_id<>NEW.user_id);
      END`);
  }
  for (const table of ['skills','li_skill_stats']) {
    for (const op of ['INSERT','DELETE','UPDATE']) {
      const ref = op==='DELETE'?'OLD':'NEW';
      const id = `${ref}.${table==='skills'?'id':'skill'}`;
      const reset = table==='skills' && op==='UPDATE' ? `UPDATE li_skill_stats SET archived=0,checked=0,digest=NULL,similar=NULL,similarity=NULL,
        passed=0,failed=0,recovered=0 WHERE skill=NEW.id;
        DELETE FROM li_skill_stats WHERE skill=NEW.id AND (NEW.owner_user_id IS NOT OLD.owner_user_id OR NEW.scope<>OLD.scope);` : '';
      db.run(`CREATE TRIGGER IF NOT EXISTS li_change_${table}_${op} AFTER ${op} ON ${table} BEGIN
        ${reset}
        DELETE FROM li_skill_changes WHERE skill=${id};
        INSERT INTO li_skill_changes(skill) VALUES(${id});
      END`);
    }
  }
  ready.add(db);
}

export function quality(s:{passed:number;failed:number;recovered:number}) {
  // Two neutral prior samples prevent one easy task from dominating relevance.
  return (1+s.passed+0.65*s.recovered)/(2+s.passed+s.failed+s.recovered);
}

export function recordUse(db:Store,id:string,now=Date.now()) {
  prepareStats(db);
  const prior=db.get<{frequency:number;last_used:number}>('SELECT frequency,last_used FROM li_skill_stats WHERE skill=?',id);
  const frequency=1+(prior ? recentUses(prior,now) : 0);
  db.run(`INSERT INTO li_skill_stats(skill,uses,last_used,frequency) VALUES(?,1,?,?)
    ON CONFLICT(skill) DO UPDATE SET uses=uses+1,frequency=excluded.frequency,last_used=excluded.last_used,archived=0`,id,now,frequency);
}

export function recentUses(s:{frequency:number;last_used:number},now:number) {
  return s.frequency * 2 ** (-Math.max(0,now-s.last_used)/(30*86400000));
}

export function recordOutcome(db:Store,id:string,revision:string,outcome:'passed'|'failed'|'recovered') {
  db.run(`UPDATE li_skill_stats SET ${outcome}=${outcome}+1 WHERE skill=? AND EXISTS
    (SELECT 1 FROM skills WHERE id=? AND enabled=1 AND updated_at=?)`,id,id,revision);
}
