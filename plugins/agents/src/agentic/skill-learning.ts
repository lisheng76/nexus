import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgenticContext } from './builtin-tools.js';
import { prepareStats, recordUse, recordOutcome } from './skill-stats.js';
import { category } from './personal-policy.js';

type Skill = { id:string; name:string; content:string; updated_at:string; scope:string; owner_user_id:string };
type DB = NonNullable<AgenticContext['db']>;
const hints = {
  read_file: '读取前先核对目录和相对路径。',
  edit_file: '编辑前重新读取文件，使用唯一匹配的原文。',
  write_file: '核对目标目录和写入权限，保存后读回验证。',
  run_command: '先核对运行环境和依赖，修正后原样重跑失败的检查，核对退出码与产物。',
  grep: '核对正则语法、起始目录和扩展名过滤条件。',
};
type Tool = keyof typeof hints;
type Stats = { tool:Tool; failures:number; recovered:number };
const initialized = new WeakSet<DB>();
function setup(db:DB) {
  if (initialized.has(db)) return;
  prepareStats(db);
  db.run(`CREATE TABLE IF NOT EXISTS li_skill_feedback (
    skill TEXT REFERENCES skills(id) ON DELETE CASCADE, owner TEXT, tool TEXT,
    revision TEXT, failures INTEGER DEFAULT 0, recovered INTEGER DEFAULT 0, PRIMARY KEY(skill,owner,tool))`);
  db.run(`CREATE TABLE IF NOT EXISTS li_skill_versions (
    version INTEGER PRIMARY KEY AUTOINCREMENT, skill TEXT REFERENCES skills(id) ON DELETE CASCADE,
    owner TEXT, content TEXT, saved_at TEXT, reason TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS li_skill_trials(skill TEXT PRIMARY KEY REFERENCES skills(id) ON DELETE CASCADE,
    owner TEXT, kind TEXT, revision TEXT, backup INTEGER REFERENCES li_skill_versions(version) ON DELETE CASCADE,
    baseline REAL, samples INTEGER DEFAULT 0, points REAL DEFAULT 0, streak INTEGER DEFAULT 0, kept INTEGER DEFAULT 0)`);
  db.run(`CREATE TRIGGER IF NOT EXISTS li_trial_reset AFTER UPDATE ON skills BEGIN DELETE FROM li_skill_trials WHERE skill=NEW.id; END`);
  for (const op of ['INSERT','UPDATE']) db.run(`CREATE TRIGGER IF NOT EXISTS li_trial_share_${op} AFTER ${op} ON resource_grants
    WHEN NEW.resource_type='skill' AND NEW.granted=1 BEGIN DELETE FROM li_skill_trials WHERE skill=NEW.resource_id AND owner<>NEW.user_id; END`);
  initialized.add(db);
}

function replaceFile(file:string, text:string) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp,text,{flag:'wx',mode:0o600});
    renameSync(tmp,file);
  } finally { try { unlinkSync(tmp); } catch { /* already renamed */ } }
}

/** Per-run evidence. Only one unambiguous personal skill may receive feedback. */
export function skillLearning(ctx:AgenticContext, request = '') {
  const {db,userId,memoryRoot} = ctx;
  if (!db || !userId || !memoryRoot || ctx.childMode || ctx.shared) return;
  const kind=category(request);
  let loaded:Skill|undefined;
  const seen = new Set<string>();
  const counted = new Set<Tool>();
  const recovered = new Set<Tool>();
  const failed = new Set<string>();
  const outstanding = new Set<string>();
  let observed = false;
  let finished = false;
  let changed = false;
  const current = (id:string) => db.get<Skill>(`SELECT * FROM skills WHERE id=? AND enabled=1 AND scope='user' AND owner_user_id=?
    AND NOT EXISTS (SELECT 1 FROM resource_grants WHERE resource_type='skill' AND resource_id=? AND granted=1 AND user_id<>?)`,id,userId,id,userId);
  function evaluate(id:string,revision:string,points:number) {
    db!.transaction?.(()=>{
      const trial=db!.get<any>(`SELECT t.*,v.content FROM li_skill_trials t JOIN li_skill_versions v ON v.version=t.backup
        AND v.owner=t.owner AND v.skill=t.skill WHERE t.skill=? AND t.owner=? AND t.revision=?`,id,userId,revision);
      const row=current(id);
      if (!trial || trial.kind!==kind || row?.updated_at!==revision) return;
      const samples=trial.samples+1,total=trial.points+points,streak=points===0?trial.streak+1:0;
      if (streak>=2 || (!trial.kept && samples>=3 && total/samples<=trial.baseline)) {
        const now=new Date().toISOString();
        db!.run('INSERT INTO li_skill_versions(skill,owner,content,saved_at,reason) VALUES(?,?,?,?,?)',id,userId,row.content,now,'试用未改善，自动回退前');
        db!.run('UPDATE skills SET content=?,updated_at=? WHERE id=?',trial.content,now,id);
        db!.run('DELETE FROM li_skill_feedback WHERE skill=? AND owner=?',id,userId);
        db!.run('DELETE FROM li_skill_versions WHERE skill=? AND owner=? AND version NOT IN (SELECT version FROM li_skill_versions WHERE skill=? AND owner=? ORDER BY version DESC LIMIT 5)',id,userId,id,userId);
        replaceFile(join(db!.dataDir,'skills','user',id,'SKILL.md'),trial.content);
      } else db!.run('UPDATE li_skill_trials SET samples=?,points=?,streak=?,kept=? WHERE skill=?',samples,total,streak,Number(samples>=3),id);
    });
  }
  function report() {
    const path = join(memoryRoot!, 'li-skill-feedback.md');
    const marker = '<!-- li-skill-feedback:v1 -->';
    const st = lstatSync(path,{throwIfNoEntry:false});
    if (st && (!st.isFile() || st.nlink !== 1 || st.size > 128*1024)) return;
    const old = st ? readFileSync(path,'utf8') : '';
    if (st && !old.startsWith(marker)) return;
    const rows = db!.all<Stats & {name:string;skill:string}>(`SELECT s.name,f.* FROM li_skill_feedback f JOIN skills s ON s.id=f.skill
      WHERE f.owner=? AND s.owner_user_id=? AND s.scope='user' AND s.enabled=1 AND f.revision=s.updated_at ORDER BY f.failures DESC LIMIT 80`,userId,userId);
    const lines = [marker,'# li 技能改进记录','','按任务统计，重试成功仅表示该次工具调用通过。此表由 li 自动生成。','',
      '| 技能 | 工具 | 遇到失败的任务 | 重试成功的任务 |','|---|---|---:|---:|'];
    for (const r of rows) lines.push(`| ${r.name.replace(/[\r\n|<>\[\]]/g,' ')} | ${r.tool} | ${r.failures} | ${r.recovered} |`);
    const revisions = db!.all<{version:number;skill:string;saved_at:string;reason:string}>(`SELECT v.version,v.skill,v.saved_at,v.reason FROM li_skill_versions v JOIN skills s ON s.id=v.skill
      WHERE v.owner=? AND s.owner_user_id=? AND s.scope='user' AND s.enabled=1 ORDER BY version DESC LIMIT 40`,userId,userId);
    lines.push('','## 可恢复版本','');
    for (const t of db!.all<any>('SELECT skill,samples,kept,backup FROM li_skill_trials WHERE owner=? LIMIT 100',userId)) lines.push(`- ${t.skill} · ${t.kept?'已保留':'试用中'} · ${t.samples} 次检查 · 恢复点 ${t.backup}`);
    for (const v of revisions) lines.push(`- ${v.skill} · 版本 ${v.version} · ${v.saved_at} · ${v.reason}`);
    const text = lines.join('\n')+'\n';
    if (text!==old) replaceFile(path,text);
  }
  return {
    load(row:Skill) {
      const first = !seen.has(row.id);
      seen.add(row.id);
      if (row.scope !== 'user' || row.owner_user_id !== userId || !/^[-\w]+$/.test(row.id)) return '';
      try {
        setup(db);
        const fresh = current(row.id);
        if (fresh && first) recordUse(db,row.id);
        if (seen.size!==1) return '';
        if (loaded && loaded.updated_at!==fresh?.updated_at) {
          failed.clear(); counted.clear(); recovered.clear(); outstanding.clear(); observed=false;
        }
        loaded = fresh;
        if (!loaded) return '';
        db.run('DELETE FROM li_skill_feedback WHERE skill=? AND owner=? AND revision<>?',row.id,userId,loaded.updated_at);
        const stats = db.all<Stats>('SELECT * FROM li_skill_feedback WHERE skill=? AND owner=? AND (failures>=2 OR recovered>0)',row.id,userId);
        const versions = db.all<{version:number}>('SELECT version FROM li_skill_versions WHERE skill=? AND owner=? ORDER BY version DESC',row.id,userId);
        const notes = stats.filter(s=>Object.hasOwn(hints,s.tool)).map(s=>`${s.tool} 在 ${s.failures} 次任务中失败，${s.recovered} 次重试成功。${hints[s.tool]}`);
        if (versions.length) notes.push(`可恢复版本：${versions.map(v=>v.version).join('、')}`);
        return notes.length ? `\n[此技能的历史反馈]\n${notes.join('\n')}` : '';
      } catch { loaded=undefined; return ''; }
    },
    observe(name:string, target:string|undefined, error:boolean, output:string) {
      if (!loaded || seen.size!==1 || changed || !Object.hasOwn(hints,name) || !target) return;
      const tool = name as Tool;
      const key = `${tool}:${target}`;
      if (error && /限流|超时|timeout|ECONN|HTTP (429|5\d\d)|已中止/i.test(output.slice(0,1000))) return;
      observed=true;
      if (error) { failed.add(key); outstanding.add(key); }
      else outstanding.delete(key);
      if (error ? counted.has(tool) : !failed.has(key) || recovered.has(tool)) return;
      try {
        const fresh = current(loaded.id);
        if (!fresh || fresh.updated_at!==loaded.updated_at || fresh.content!==loaded.content) return;
        db.run(`INSERT INTO li_skill_feedback(skill,owner,tool,revision,failures,recovered) VALUES(?,?,?,?,?,?)
          ON CONFLICT(skill,owner,tool) DO UPDATE SET failures=failures+excluded.failures,recovered=recovered+excluded.recovered`,
          loaded.id,userId,tool,loaded.updated_at,Number(error),Number(!error));
        (error ? counted : recovered).add(tool);
        try { report(); } catch { /* feedback remains in SQLite */ }
        if (!error) return `同一目标的 ${tool} 重试已通过。若确认技能 ${loaded.id} 的步骤有误，可用 skill_revise 局部修正。`;
      } catch { /* feedback must not interrupt the task */ }
    },
    finish(completed:boolean,settledFailure=false) {
      if (finished || (!completed && !(settledFailure && outstanding.size)) || !observed || !loaded || seen.size!==1 || changed) return;
      finished=true;
      try {
        if (current(loaded.id)?.updated_at===loaded.updated_at) {
          recordOutcome(db,loaded.id,loaded.updated_at,outstanding.size?'failed':failed.size?'recovered':'passed');
          if (db.get('SELECT 1 FROM li_skill_trials WHERE skill=? AND revision=?',loaded.id,loaded.updated_at)) {
            evaluate(loaded.id,loaded.updated_at,outstanding.size?0:failed.size?0.65:1);
            report();
          }
        }
      } catch { /* counters must not affect delivery */ }
    },
    revise(id:string, before:string, after:string, version?:number) {
      const base=loaded;
      if (!base || base.id!==id || seen.size!==1 || (changed && version===undefined) || !db.transaction) throw new Error('请在本轮只加载一项自己的未共享技能，每轮最多修订一次');
      const transaction=db.transaction.bind(db);
      const result=transaction(()=>{
        const row=current(id);
        if (!row || (!changed && (row.updated_at!==base.updated_at || row.content!==base.content))) throw new Error('技能或权限已变更，请重新加载');
        let content:string, reason:string;
        if (version!==undefined) {
          if (!Number.isSafeInteger(version) || version<1 || !new RegExp(`(?:恢复|回退|回滚|还原|restore|rollback)[^\\n]{0,80}?(?:版本|version|v|#)\\s*${version}(?!\\d)`,'i').test(request) || /不要|禁止|不能|do not|don't/i.test(request)) throw new Error('仅当用户明确要求恢复指定版本时才能回退');
          const prior=db.get<{content:string}>('SELECT content FROM li_skill_versions WHERE skill=? AND owner=? AND version=?',id,userId,version);
          if (!prior) throw new Error('该技能没有此版本');
          content=prior.content; reason=`恢复版本 ${version} 前`;
        } else {
          const explicitRevision=/(?:优化|完善|修订|改进|更新|修正|改正|纠正|修复|重写|调整|梳理|整理|optimi[sz]e|improve|revise|update|refine|polish|rewrite|fix)/i.test(request)&&/(?:技能|skill)/i.test(request);
          if (!recovered.size && !explicitRevision) throw new Error('尚无同一目标失败后重试通过的证据');
          if (db.get('SELECT 1 FROM li_skill_trials WHERE owner=? AND (kind=? OR skill=?) AND kept=0',userId,kind,id) ||
              (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='li_personal_policy'") &&
               db.get("SELECT 1 FROM li_personal_policy WHERE owner=? AND kind=? AND json_extract(state,'$.phase')='trial'",userId,kind)))
            throw new Error('已有改进正在试用，等待完成验证');
          if (typeof before!=='string' || typeof after!=='string' || !before.trim() || !after.trim() || Math.max(before.length,after.length)>3000 || row.content.indexOf(before)<0 || row.content.indexOf(before)!==row.content.lastIndexOf(before)) throw new Error('请提供唯一原文和修正后的局部内容，各不超过 3000 字');
          if (/-----BEGIN .*PRIVATE KEY|\bBearer\s+\S+|(?:password|token|api[_-]?key|密码)\s*[:=]\s*\S+/i.test(after)) throw new Error('禁止保存凭据');
          content=row.content.replace(before,()=>after); reason=`${[...recovered].join('、')} 重试通过后修订前`;
        }
        if (content===row.content || content.length>200000) throw new Error('内容没有变化或超过大小上限');
        const stats=db.get<any>('SELECT passed,failed,recovered FROM li_skill_stats WHERE skill=?',id);
        // The verified repair in this run is one more recovered baseline case.
        const baseline=stats?(stats.passed+0.65*(stats.recovered+1))/(stats.passed+stats.failed+stats.recovered+1):0.65;
        const now=new Date(Math.max(Date.now(),(Date.parse(row.updated_at)||0)+1)).toISOString();
        db.run('INSERT INTO li_skill_versions(skill,owner,content,saved_at,reason) VALUES(?,?,?,?,?)',id,userId,row.content,now,reason);
        db.run('DELETE FROM li_skill_versions WHERE skill=? AND owner=? AND version NOT IN (SELECT version FROM li_skill_versions WHERE skill=? AND owner=? ORDER BY version DESC LIMIT 5)',id,userId,id,userId);
        db.run('UPDATE skills SET content=?,updated_at=? WHERE id=?',content,now,id);
        if (version===undefined) db.run(`INSERT INTO li_skill_trials(skill,owner,kind,revision,backup,baseline)
          VALUES(?,?,?,?,(SELECT max(version) FROM li_skill_versions WHERE skill=? AND owner=?),?)`,id,userId,kind,now,id,userId,baseline);
        db.run('DELETE FROM li_skill_feedback WHERE skill=? AND owner=?',id,userId);
        const dir=join(db.dataDir,'skills','user',id);
        mkdirSync(dir,{recursive:true});
        replaceFile(join(dir,'SKILL.md'),content);
        return db.get<{version:number}>('SELECT max(version) AS version FROM li_skill_versions WHERE skill=? AND owner=?',id,userId)!.version;
      });
      changed=true;
      let note='';
      try { report(); } catch { note='，工作区记录同步失败'; }
      return `技能 ${id} 已${version===undefined?'修订':'恢复'}，修改前版本 ${result}${note}`;
    },
  };
}
