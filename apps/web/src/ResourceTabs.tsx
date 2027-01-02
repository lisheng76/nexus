import { useCallback, useEffect, useRef, useState } from "react";
import SkillFiles,{SkillInstaller} from './SkillFiles';
import { ApiError, api } from "./api";


function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}
const SCOPES = ["system", "admin", "user"] as const;
const SCOPE_LABEL: Record<string, string> = { system: "超级管理员全局级", admin: "系统管理员级（本机）", user: "用户级（个人）" };

function canUseScope(role: string, scope: string): boolean {
  if (role === "superadmin") return true;
  if (role === "admin") return scope !== "system";
  return scope === "user";
}

function effectiveMarks<T extends { id: string }>(items: T[], key: (item: T) => string) {
  const counts = new Map<string, number>();
  for (const item of items) {
    const k = key(item).trim().toLowerCase();
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const effective = new Set<string>();
  const shadowed = new Set<string>();
  for (const item of items) {
    const k = key(item).trim().toLowerCase();
    if ((counts.get(k) || 0) > 1) duplicates.add(k);
    if (!seen.has(k)) { seen.add(k); effective.add(item.id); }
    else shadowed.add(item.id);
  }
  return { duplicates, effective, shadowed };
}

function EffectiveBadge({ duplicate, active }: { duplicate: boolean; active: boolean }) {
  if (!duplicate) return null;
  return <div className="muted small">{active ? "当前生效" : "已被高优先级覆盖"}</div>;
}

export function SkillsTab({ role }: { role: string }) {
  const editor=useRef<HTMLElement>(null);
  const [filter,setFilter]=useState('');

  const [manageAll,setManageAll]=useState(false);
  const request=useRef(0);
  const [memoryDraft,setMemoryDraft]=useState(false);
  const [items, setItems] = useState<any[]>([]);
  const [err, setErr] = useState(""); const [msg, setMsg] = useState("");
  const [editing, setEditing] = useState<any | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ name: "", description: "", content: "", tags: "", scope: "user", enabled: true });
  const load = useCallback(async () => {
    const version=++request.current;
    try {
      const {skills,toolMemories=[]}=await api<{skills:any[];toolMemories?:any[]}>('/api/v1/skills'+(manageAll?'':'?catalog=mine'));
      if(version===request.current)setItems([...skills,...toolMemories]);
    } catch (e) { setErr(errMessage(e)); }
  }, [manageAll]);
  useEffect(() => { void load(); }, [load]);
  function startEdit(s: any) {
    setMemoryDraft(false);
    setErr(""); setMsg("");
    setShowForm(true);
    requestAnimationFrame(()=>editor.current?.scrollIntoView({block:'start'}));
    if (!s) { setEditing(null); setForm({ name: "", description: "", content: "", tags: "", scope: role === "superadmin" ? "system" : role === "admin" ? "admin" : "user", enabled: true }); return; }
    setEditing(s);
    setForm({ name: s.name, description: s.description || "", content: s.content || "", tags: (s.tags || []).join(", "), scope: s.scope, enabled: s.enabled });
  }
  async function openMemory(s:any){
    try{
      const {memory}=await api<{memory:{content:string;enabled:boolean;scope:string}}>(`/api/v1/memories/${encodeURIComponent(s.id)}`);
      if(!memory.enabled||memory.scope!=='user')throw Error('记忆已变更，请刷新列表');
      startEdit(null);setMemoryDraft(true);
      setForm({name:s.name,description:s.description,content:memory.content,tags:s.tags.join(', '),scope:'user',enabled:true});
    }catch(e){setErr(errMessage(e));}
  }
  async function save(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    try {
      const body = { ...form, tags: form.tags };
      const result=await api<{skill:any}>(editing?`/api/v1/skills/${editing.id}`:'/api/v1/skills',{method:editing?'PATCH':'POST',body:JSON.stringify(body)});
      setMemoryDraft(false);setEditing(result.skill);setMsg(editing?'技能已更新':'技能已创建，可继续添加脚本和资源文件');await load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function remove(s: any) {
    if (!confirm(`删除技能 ${s.name}？`)) return;
    try { await api(`/api/v1/skills/${s.id}`, { method: "DELETE" }); if(editing?.id===s.id){setEditing(null);setShowForm(false);} setMsg("已删除"); await load(); } catch (e) { setErr(errMessage(e)); }
  }
  const regular=items.filter(s=>[s.name,s.description,...s.tags].join(' ').toLowerCase().includes(filter.trim().toLowerCase()));
  const skillMarks=effectiveMarks(items.filter(s=>!s.fromMemory),s=>String(s.name||''));
  const readonly=!!editing&&!editing.canManage;
  return (
    <div className="stack">
      {!showForm&&err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
      {!showForm&&msg && <div className="banner ok">{msg}</div>}
      <SkillInstaller onChange={load}/>
      <section className="card">
        <div className="card-head"><h3>技能列表（{regular.length}）</h3><button className="primary small-btn" type="button" onClick={() => startEdit(null)}>新建技能</button></div>
        <p className="muted small">默认级由角色决定：超级管理员全局级对管理员和所有用户生效，系统管理员级对本机用户生效，用户级仅自己生效。冲突时优先级从高到低为用户级 &gt; 系统管理员级 &gt; 超级管理员全局级。</p>
        {role==='superadmin'&&<label className="check-row"><input type="checkbox" checked={manageAll} onChange={e=>{setManageAll(e.target.checked);setItems([]);setShowForm(false);setEditing(null);}}/>管理全部账号的已登记技能</label>}
        <div className="inline-form"><input type="search" placeholder="搜索名称、说明或标签" value={filter} onChange={e=>setFilter(e.target.value)}/><button type="button" onClick={()=>void load()}>刷新</button></div>
        {!manageAll&&<p className="muted small">「个人记忆」表示有使用记录，尚未创建独立技能。给记忆添加「技能:工具名」标签也可在这里显示。</p>}
        <table className="table">
          <thead><tr><th>名称</th><th>级别</th><th>标签</th><th>状态</th><th></th></tr></thead>
          <tbody>
            {regular.map((s) => s.fromMemory?(
              <tr key={'memory-'+s.id}>
                <td><button type="button" className="skill-link" onClick={()=>void openMemory(s)}>{s.name}</button><div className="muted small">{s.description}</div></td>
                <td>个人记忆</td><td className="muted small">{s.tags.join(', ')}</td><td>未登记</td>
                <td><button type="button" className="small-btn" onClick={()=>void openMemory(s)}>预览并创建技能</button></td>
              </tr>
            ):(
              <tr key={s.id}>
                <td><button type="button" className="skill-link" onClick={()=>startEdit(s)}>{s.name}</button><div className="muted small">{s.description}</div></td>
                <td>{s.builtin?'内置':SCOPE_LABEL[s.scope] || s.scope}</td>
                <td className="muted small">{(s.tags || []).join(", ") || "-"}</td>
                <td>{s.enabled ? "启用" : "禁用"}<EffectiveBadge duplicate={skillMarks.duplicates.has(String(s.name||'').trim().toLowerCase())} active={skillMarks.effective.has(s.id)} /></td>
                <td>{s.canManage ? <><button className="small-btn" type="button" onClick={() => startEdit(s)}>编辑</button> <button className="danger small-btn" type="button" onClick={() => void remove(s)}>删除</button></> : s.builtin?<a href="/api/v1/skills/agent-self-improvement/download" download>下载 ZIP</a>:<span className="muted small">只读</span>}</td>
              </tr>
            ))}
            {!regular.length && <tr><td colSpan={5} className="muted">暂无其他技能</td></tr>}
          </tbody>
        </table>
      </section>
      {showForm && (
        <section className="card skill-panel" ref={editor}>
          <div className="card-head"><h3>{editing ? `${readonly?'查看':'编辑'}技能：${editing.name}` : "新建技能"}</h3><button type="button" onClick={()=>{setShowForm(false);setEditing(null);}}>关闭</button></div>
          {err&&<div role="alert" className="banner error">{err}</div>}{msg&&<div className="banner ok">{msg}</div>}
          {editing?.builtin&&<a href="/api/v1/skills/agent-self-improvement/download" download>下载通用技能 ZIP</a>}
          {readonly&&!editing.builtin&&<button type="button" onClick={async()=>{
            try{
              const {installed}=await api<{installed:string[]}>(`/api/v1/skills/${editing.id}/copy`,{method:'POST'});
              const {skills}=await api<{skills:any[]}>('/api/v1/skills?catalog=mine');await load();
              const copy=skills.find(s=>s.scope==='user'&&s.name===installed[0]&&s.canManage);
              if(copy)startEdit(copy);
            }catch(e){setErr(errMessage(e));}
          }}>复制为个人技能并编辑</button>}
          {memoryDraft&&<p className="muted small">草稿来自个人记忆。保存后会创建独立的个人技能，原记忆保持不变。</p>}
          <form onSubmit={save}><fieldset disabled={readonly} className="form">
            <label>名称<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
            <label>描述<input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
            <label>级别<select disabled={memoryDraft} value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}>{SCOPES.filter((s) => s===form.scope||canUseScope(role, s)).map((s) => <option key={s} value={s}>{SCOPE_LABEL[s]}</option>)}</select></label>
            <label>标签（逗号分隔）<input value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} /></label>
            <label>SKILL.md 内容<textarea rows={8} value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} /></label>
            <label className="check-row"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />启用</label>
            {!readonly&&<div className="form-actions"><button className="primary" type="submit">{editing ? "保存技能说明" : "创建并添加文件"}</button><button type="button" onClick={() => { setShowForm(false); setEditing(null); }}>取消</button></div>}
          </fieldset></form>
          {editing&&!editing.builtin&&<SkillFiles key={editing.id} id={editing.id} editable={!readonly}/>}
        </section>
      )}
    </div>
  );
}

export function MemoryTab({ role }: { role: string }) {
  const [items, setItems] = useState<any[]>([]);
  const [err, setErr] = useState(""); const [msg, setMsg] = useState("");
  const [editing, setEditing] = useState<any | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ title: "", content: "", tags: "", scope: "user", enabled: true });
  const load = useCallback(async () => {
    try { setItems((await api<{ memories: any[] }>("/api/v1/memories")).memories || []); } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  function startEdit(m: any | null) {
    setErr(""); setMsg("");
    if (!m) { setEditing(null); setShowForm(true); setForm({ title: "", content: "", tags: "", scope: role === "superadmin" ? "system" : role === "admin" ? "admin" : "user", enabled: true }); return; }
    setEditing(m); setShowForm(true);
    setForm({ title: m.title, content: m.content || "", tags: (m.tags || []).join(", "), scope: m.scope, enabled: m.enabled });
  }
  async function save(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    try {
      const body = { ...form };
      if (editing) { await api(`/api/v1/memories/${editing.id}`, { method: "PATCH", body: JSON.stringify(body) }); setMsg("记忆已更新"); }
      else { await api("/api/v1/memories", { method: "POST", body: JSON.stringify(body) }); setMsg("记忆已创建"); }
      setShowForm(false); setEditing(null); await load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function remove(m: any) {
    if (!confirm(`删除记忆 ${m.title}？`)) return;
    try { await api(`/api/v1/memories/${m.id}`, { method: "DELETE" }); setMsg("已删除"); await load(); } catch (e) { setErr(errMessage(e)); }
  }
  const memoryMarks=effectiveMarks(items,m=>String(m.title||''));
  return (
    <div className="stack">
      {err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <div className="card-head"><h3>记忆（{items.length}）</h3><button className="primary small-btn" type="button" onClick={() => startEdit(null)}>新建记忆</button></div>
        <p className="muted small">超级管理员全局级对管理员和所有用户生效，系统管理员级对本机用户生效，用户级仅自己生效。冲突时优先级从高到低为用户级 &gt; 系统管理员级 &gt; 超级管理员全局级。</p>
        <table className="table">
          <thead><tr><th>标题</th><th>级别</th><th>标签</th><th>状态</th><th></th></tr></thead>
          <tbody>
            {items.map((m) => (
              <tr key={m.id}>
                <td><b>{m.title}</b><div className="muted small">{String(m.content || "").slice(0, 120)}</div></td>
                <td>{SCOPE_LABEL[m.scope] || m.scope}</td>
                <td className="muted small">{(m.tags || []).join(", ") || "-"}</td>
                <td>{m.enabled ? "启用" : "禁用"}<EffectiveBadge duplicate={memoryMarks.duplicates.has(String(m.title||'').trim().toLowerCase())} active={memoryMarks.effective.has(m.id)} /></td>
                <td>{m.canManage ? <><button className="small-btn" type="button" onClick={() => startEdit(m)}>编辑</button> <button className="danger small-btn" type="button" onClick={() => void remove(m)}>删除</button></> : <span className="muted small">只读</span>}</td>
              </tr>
            ))}
            {!items.length && <tr><td colSpan={5} className="muted">暂无记忆</td></tr>}
          </tbody>
        </table>
      </section>
      {showForm && (
        <section className="card">
          <h3>{editing ? `编辑记忆：${editing.title}` : "新建记忆"}</h3>
          <form className="form" onSubmit={save}>
            <label>标题<input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} required /></label>
            <label>级别<select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}>{SCOPES.filter((s) => canUseScope(role, s)).map((s) => <option key={s} value={s}>{SCOPE_LABEL[s]}</option>)}</select></label>
            <label>标签（逗号分隔）<input value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} /></label>
            <label>内容<textarea rows={6} value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} /></label>
            <label className="check-row"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />启用</label>
            <div className="form-actions"><button className="primary" type="submit">{editing ? "保存" : "创建"}</button><button type="button" onClick={() => { setShowForm(false); setEditing(null); }}>取消</button></div>
          </form>
        </section>
      )}
    </div>
  );
}

export function McpTab({ role }: { role: string }) {
  const [items, setItems] = useState<any[]>([]);
  const [err, setErr] = useState(""); const [msg, setMsg] = useState("");
  const [editing, setEditing] = useState<any | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ name: "", description: "", transport: "stdio", command: "", args: "", url: "", env: "", headers: "", scope: "user", enabled: true });
  const [grantServer, setGrantServer] = useState<any | null>(null);
  const [grantUsers, setGrantUsers] = useState<any[]>([]);
  const [grantMap, setGrantMap] = useState<Record<string, boolean>>({});
  const [grantBusy, setGrantBusy] = useState(false);
  const [useBusy, setUseBusy] = useState("");
  const load = useCallback(async () => {
    try { setItems((await api<{ servers: any[] }>("/api/v1/mcp/servers")).servers || []); } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function openGrants(s: any) {
    setErr(""); setMsg("");
    try {
      const [u, g] = await Promise.all([
        api<{ users: any[] }>("/api/v1/users"),
        api<{ grants: Array<{ userId: string; granted: boolean }> }>(`/api/v1/mcp/servers/${s.id}/grants`),
      ]);
      setGrantUsers(u.users || []);
      setGrantMap(Object.fromEntries((g.grants || []).map((x) => [x.userId, x.granted])));
      setGrantServer(s);
    } catch (e) { setErr(errMessage(e)); }
  }
  async function toggleGrant(u: any, allowed: boolean) {
    if (!grantServer) return;
    setErr(""); setMsg(""); setGrantBusy(true);
    try {
      const res = await api<{ grants: Array<{ userId: string; granted: boolean }> }>(`/api/v1/mcp/servers/${grantServer.id}/grants`, {
        method: "PUT", body: JSON.stringify({ userId: u.id, granted: allowed }),
      });
      setGrantMap(Object.fromEntries((res.grants || []).map((x) => [x.userId, x.granted])));
    } catch (e) { setErr(errMessage(e)); }
    finally { setGrantBusy(false); }
  }
  async function toggleUse(s: any, enabled: boolean) {
    setErr(""); setMsg(""); setUseBusy(s.id);
    try {
      const res = await api<{ server: any }>(`/api/v1/mcp/servers/${s.id}/use`, { method: "PUT", body: JSON.stringify({ enabled }) });
      setItems((list) => list.map((item) => item.id === s.id ? { ...item, ...res.server } : item));
      setMsg(enabled ? `已启用 ${s.name}（仅对当前账号）` : `已停用 ${s.name}（仅对当前账号）`);
    } catch (e) { setErr(errMessage(e)); }
    finally { setUseBusy(""); }
  }
  function startEdit(s: any | null) {
    setErr(""); setMsg("");
    if (!s) { setEditing(null); setShowForm(true); setForm({ name: "", description: "", transport: "stdio", command: "", args: "", url: "", env: "", headers: "", scope: role === "superadmin" ? "system" : role === "admin" ? "admin" : "user", enabled: true }); return; }
    setEditing(s); setShowForm(true);
    setForm({ name: s.name, description: s.description || "", transport: s.transport || "stdio", command: s.command || "", args: (s.args || []).join("\n"), url: s.url || "", env: "", headers: "", scope: s.scope, enabled: s.enabled });
  }
  async function save(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    try {
      const body: any = { name: form.name, description: form.description, transport: form.transport, command: form.command, args: form.args.split(/\r?\n/).map((x) => x.trim()).filter(Boolean), url: form.url, scope: form.scope, enabled: form.enabled };
      if (form.env.trim()) { try { body.env = JSON.parse(form.env); } catch { throw new Error("env 必须是 JSON 对象，例如 {\"API_KEY\":\"...\"}"); } }
      if (form.headers.trim()) { try { body.headers = JSON.parse(form.headers); } catch { throw new Error("headers 必须是 JSON 对象"); } }
      if (editing) { await api(`/api/v1/mcp/servers/${editing.id}`, { method: "PATCH", body: JSON.stringify(body) }); setMsg("MCP 服务已更新"); }
      else { await api("/api/v1/mcp/servers", { method: "POST", body: JSON.stringify(body) }); setMsg("MCP 服务已创建"); }
      setShowForm(false); setEditing(null); await load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function test(s: any) {
    setErr(""); setMsg("");
    try {
      const r = await api<any>(`/api/v1/mcp/servers/${s.id}/test`, { method: "POST", body: "{}" });
      if (r.ok) setMsg(`连接成功，发现 ${r.tools?.length || 0} 个工具：${(r.tools || []).map((t: any) => t.name).join(", ")}`);
      else setErr(`连接失败：${r.error || "未知错误"}`);
      await load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function remove(s: any) {
    if (!confirm(`删除 MCP 服务 ${s.name}？`)) return;
    try { await api(`/api/v1/mcp/servers/${s.id}`, { method: "DELETE" }); setMsg("已删除"); await load(); } catch (e) { setErr(errMessage(e)); }
  }
  const mcpMarks=effectiveMarks(items,s=>String(s.name||''));
  return (
    <div className="stack">
      {err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <div className="card-head"><h3>MCP 服务（{items.length}）</h3><button className="primary small-btn" type="button" onClick={() => startEdit(null)}>新建 MCP</button></div>
        <p className="muted small">超级管理员全局级对管理员和所有用户生效，系统管理员级仅对当前电脑的用户生效，用户级仅自己生效。冲突时优先级从高到低为用户级 &gt; 系统管理员级 &gt; 超级管理员全局级。</p>
        <table className="table">
          <thead><tr><th>名称</th><th>来源</th><th>传输</th><th>级别</th><th>工具/状态</th><th></th></tr></thead>
          <tbody>
            {items.map((s) => (
              <tr key={s.id}>
                <td><b>{s.name}</b><div className="muted small">{s.description}</div></td>
                <td>{s.remote ? <span className="tag">{s.federationDeviceName || s.federationDeviceId}</span> : <span className="muted small">本机</span>}</td>
                <td>{s.transport}</td>
                <td>{SCOPE_LABEL[s.scope] || s.scope}{s.scope === "user" && <div className="muted small">仅本人可见</div>}<EffectiveBadge duplicate={mcpMarks.duplicates.has(String(s.name||'').trim().toLowerCase())} active={mcpMarks.effective.has(s.id)} /></td>
                <td className="muted small">{s.lastStatus === "ok" ? `正常 · ${(s.tools || []).map((t: any) => t.name).join(", ")}` : s.lastStatus === "error" ? `失败：${s.lastError}` : "未测试"}</td>
                <td>
                  <div className="actions">
                    {s.canToggleUse && <label className="check-row" title="当前用户是否在本机使用此 MCP"><input type="checkbox" checked={!!s.userEnabled} disabled={useBusy === s.id} onChange={(e) => void toggleUse(s, e.target.checked)} /><span className="small">使用</span></label>}
                    {s.canManageGrants && <button className="small-btn" type="button" onClick={() => void openGrants(s)}>共享</button>}
                    {s.canManage && <><button className="small-btn" type="button" onClick={() => void test(s)}>测试</button> <button className="small-btn" type="button" onClick={() => startEdit(s)}>编辑</button> <button className="danger small-btn" type="button" onClick={() => void remove(s)}>删除</button></>}
                    {s.remote && <span className="muted small">跨设备共享</span>}
                    {!s.canManage && !s.canManageGrants && !s.remote && !s.canToggleUse && <span className="muted small">只读</span>}
                  </div>
                </td>
              </tr>
            ))}
            {!items.length && <tr><td colSpan={6} className="muted">暂无 MCP 服务</td></tr>}
          </tbody>
        </table>
      </section>
      {showForm && (
        <section className="card">
          <h3>{editing ? `编辑 MCP：${editing.name}` : "新建 MCP 服务"}</h3>
          <form className="form" onSubmit={save}>
            <label>名称<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
            <label>描述<input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
            <label>传输方式<select value={form.transport} onChange={(e) => setForm({ ...form, transport: e.target.value })}><option value="stdio">stdio</option><option value="http">HTTP</option></select></label>
            <label>级别<select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}>{SCOPES.filter((s) => canUseScope(role, s)).map((s) => <option key={s} value={s}>{SCOPE_LABEL[s]}</option>)}</select></label>
            {form.transport === "stdio" ? <><label>命令<input value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} placeholder="npx" /></label><label>参数（每行一个）<textarea rows={3} value={form.args} onChange={(e) => setForm({ ...form, args: e.target.value })} /></label></> : <label>URL<input value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://example.com/mcp" /></label>}
            <label>环境变量 JSON（留空保持原值）<textarea rows={2} value={form.env} onChange={(e) => setForm({ ...form, env: e.target.value })} placeholder='{"API_KEY":"..."}' /></label>
            <label>HTTP Headers JSON（留空保持原值）<textarea rows={2} value={form.headers} onChange={(e) => setForm({ ...form, headers: e.target.value })} placeholder='{"Authorization":"Bearer ..."}' /></label>
            <label className="check-row"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />启用</label>
            <div className="form-actions"><button className="primary" type="submit">{editing ? "保存" : "创建"}</button><button type="button" onClick={() => { setShowForm(false); setEditing(null); }}>取消</button></div>
          </form>
        </section>
      )}
      {grantServer && (
        <div className="modal-backdrop" onClick={() => { if (!grantBusy) setGrantServer(null); }}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>共享 MCP · {grantServer.name}</h3>
            <p className="muted small">
              {grantServer.scope === "system"
                ? "超级管理员全局级 MCP 会共享到已配对的 Nexus 设备；管理员和本机用户默认可见可用，取消勾选可禁止该用户使用。"
                : "系统管理员级 MCP 仅作用于当前电脑，本机用户默认可见可用，取消勾选可禁止该用户使用。"}
            </p>
            <div className="checkbox-list">
              {grantUsers.map((u) => (
                <label key={u.id} className="check-row">
                  <input type="checkbox" checked={grantMap[u.id] !== false} disabled={grantBusy} onChange={(e) => void toggleGrant(u, e.target.checked)} />
                  <span>{u.displayName || u.username} <span className="muted small">@{u.username}</span></span>
                  <span className="muted small">{u.role}</span>
                </label>
              ))}
              {!grantUsers.length && <p className="muted small">暂无用户</p>}
            </div>
            <div className="modal-actions"><button type="button" onClick={() => setGrantServer(null)} disabled={grantBusy}>关闭</button></div>
          </div>
        </div>
      )}
    </div>
  );
}
