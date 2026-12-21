import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, api } from "./api";
import ChatView from "./ChatView";
import FilesView from "./FilesView";
import GroupView from "./GroupView";
import { ChannelsTab, FriendsTab, ProvidersTab, TtsAdminTab } from "./SettingsPhase2";

type Role = "superadmin" | "user";
type User = {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  status: "active" | "disabled";
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string | null;
  agentIds?: string[];
};
type Agent = {
  id: string;
  name: string;
  description: string;
  kind: "local" | "remote";
  scope: "system" | "user";
  ownerUserId: string | null;
  enabled: boolean;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};
type Plugin = {
  id: string;
  name: string;
  version: string;
  description: string;
  kind: string;
  phase: number;
  requires: string[];
  enabled: boolean;
  configurable: boolean;
};
type SystemSettings = {
  siteName: string;
  registrationEnabled: boolean;
  registrationRequiresApproval: boolean;
  defaultLocale: string;
  telemetryEnabled: boolean;
};
type Preferences = { theme: "system" | "light" | "dark"; locale: string; ttsVoice: string; ttsProvider: string };
type ApiToken = { id: string; name: string; prefix: string; createdAt: string; lastUsedAt?: string | null };
type AuditLog = { id: number; actorUsername?: string | null; action: string; targetType: string; targetId: string; detail: Record<string, unknown>; createdAt: string };
type SetupInfo = { needsSetup: boolean; registrationEnabled: boolean; registrationRequiresApproval: boolean };

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

function LoginPage({ setup, onAuthed }: { setup: SetupInfo; onAuthed: () => Promise<void> }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (mode === "login") {
        await api("/api/v1/auth/login", { method: "POST", body: JSON.stringify({ username, password }) });
        await onAuthed();
      } else {
        const res = await api<{ user: User; pendingApproval: boolean }>("/api/v1/auth/register", {
          method: "POST",
          body: JSON.stringify({ username, password, displayName }),
        });
        if (res.pendingApproval) {
          setNotice("注册成功，账号需管理员审核启用后才能登录。");
          setMode("login");
        } else {
          await onAuthed();
        }
      }
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand-row">
          <div className="logo">N</div>
          <div>
            <h1>Nexus</h1>
            <p className="muted">多智能体 · 多用户 · Cordis 插件化工作台</p>
          </div>
        </div>
        {setup.needsSetup && <div className="banner warn">系统尚未初始化超级管理员，请通过 NEXUS_ADMIN_USER / NEXUS_ADMIN_PASSWORD 启动网关。</div>}
        <div className="tabs compact">
          <button className={mode === "login" ? "active" : ""} onClick={() => setMode("login")} type="button">登录</button>
          {setup.registrationEnabled && (
            <button className={mode === "register" ? "active" : ""} onClick={() => setMode("register")} type="button">注册</button>
          )}
        </div>
        <form onSubmit={submit} className="form">
          <label>
            用户名
            <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required placeholder="3-32 位字母数字._-" />
          </label>
          {mode === "register" && (
            <label>
              显示名称
              <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="可选" />
            </label>
          )}
          <label>
            密码
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === "login" ? "current-password" : "new-password"} required minLength={mode === "register" ? 8 : 1} />
          </label>
          {error && <div className="banner error">{error}</div>}
          {notice && <div className="banner ok">{notice}</div>}
          <button className="primary" type="submit" disabled={busy}>{busy ? "请稍候…" : mode === "login" ? "登录" : "注册"}</button>
        </form>
        <p className="muted small">Phase 3 · Cordis Gateway · SQLite WAL</p>
      </div>
    </div>
  );
}

function GeneralTab({ user, system, preferences, isAdmin, onUserUpdated, onPreferences }: {
  user: User; system: SystemSettings; preferences: Preferences; isAdmin: boolean;
  onUserUpdated: () => Promise<void>; onPreferences: (p: Preferences) => void;
}) {
  const [displayName, setDisplayName] = useState(user.displayName);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [prefs, setPrefs] = useState<Preferences>(preferences);
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [tokenName, setTokenName] = useState("");
  const [newToken, setNewToken] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const loadTokens = useCallback(async () => {
    try {
      const res = await api<{ tokens: ApiToken[] }>("/api/v1/auth/tokens");
      setTokens(res.tokens);
    } catch (e) {
      setErr(errMessage(e));
    }
  }, []);
  useEffect(() => { void loadTokens(); }, [loadTokens]);
  useEffect(() => { setPrefs(preferences); }, [preferences]);

  async function saveProfile(e: React.FormEvent) {
    e.preventDefault();
    setMsg(""); setErr("");
    try {
      const body: Record<string, string> = { displayName };
      if (newPassword) {
        body.currentPassword = currentPassword;
        body.newPassword = newPassword;
      }
      await api("/api/v1/settings/profile", { method: "PUT", body: JSON.stringify(body) });
      setCurrentPassword(""); setNewPassword("");
      setMsg("资料已保存");
      await onUserUpdated();
    } catch (e) { setErr(errMessage(e)); }
  }

  async function savePrefs(e: React.FormEvent) {
    e.preventDefault();
    setMsg(""); setErr("");
    try {
      const res = await api<{ preferences: Preferences }>("/api/v1/settings/preferences", { method: "PUT", body: JSON.stringify(prefs) });
      onPreferences(res.preferences);
      setMsg("偏好设置已保存");
    } catch (e) { setErr(errMessage(e)); }
  }

  async function createToken(e: React.FormEvent) {
    e.preventDefault();
    setMsg(""); setErr("");
    try {
      const res = await api<{ token: string; record: ApiToken }>("/api/v1/auth/tokens", { method: "POST", body: JSON.stringify({ name: tokenName }) });
      setNewToken(res.token);
      setTokenName("");
      await loadTokens();
    } catch (e) { setErr(errMessage(e)); }
  }

  async function deleteToken(id: string) {
    if (!confirm("删除该 API Token？")) return;
    try {
      await api(`/api/v1/auth/tokens/${id}`, { method: "DELETE" });
      await loadTokens();
    } catch (e) { setErr(errMessage(e)); }
  }

  return (
    <div className="stack">
      {msg && <div className="banner ok">{msg}</div>}
      {err && <div className="banner error">{err}</div>}
      <section className="card">
        <h3>个人资料</h3>
        <form className="form grid2" onSubmit={saveProfile}>
          <label>用户名<input value={user.username} disabled /></label>
          <label>显示名称<input value={displayName} onChange={(e) => setDisplayName(e.target.value)} /></label>
          <label>当前密码（修改密码时填写）<input type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoComplete="current-password" /></label>
          <label>新密码（至少 8 位）<input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" /></label>
          <div className="form-actions"><button className="primary" type="submit">保存资料</button></div>
        </form>
      </section>
      <section className="card">
        <h3>界面与语音偏好</h3>
        <form className="form grid2" onSubmit={savePrefs}>
          <label>主题
            <select value={prefs.theme} onChange={(e) => setPrefs({ ...prefs, theme: e.target.value as Preferences["theme"] })}>
              <option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option>
            </select>
          </label>
          <label>语言<input value={prefs.locale} onChange={(e) => setPrefs({ ...prefs, locale: e.target.value })} /></label>
          <label>TTS 供应商<input value={prefs.ttsProvider} onChange={(e) => setPrefs({ ...prefs, ttsProvider: e.target.value })} placeholder="edge-tts / openai-tts" /></label>
          <label>默认音色<input value={prefs.ttsVoice} onChange={(e) => setPrefs({ ...prefs, ttsVoice: e.target.value })} /></label>
          <div className="form-actions"><button className="primary" type="submit">保存偏好</button></div>
        </form>
      </section>
      <section className="card">
        <h3>个人 API Token</h3>
        <form className="inline-form" onSubmit={createToken}>
          <input value={tokenName} onChange={(e) => setTokenName(e.target.value)} placeholder="Token 名称（例如 CLI）" required />
          <button className="primary" type="submit">创建 Token</button>
        </form>
        {newToken && (
          <div className="banner ok">
            新 Token 仅显示一次：<code>{newToken}</code>
            <button className="small-btn" type="button" onClick={() => navigator.clipboard?.writeText(newToken)}>复制</button>
          </div>
        )}
        <table className="table">
          <thead><tr><th>名称</th><th>前缀</th><th>创建时间</th><th>最后使用</th><th></th></tr></thead>
          <tbody>
            {tokens.map((t) => (
              <tr key={t.id}><td>{t.name}</td><td><code>{t.prefix}…</code></td><td>{t.createdAt.slice(0, 19).replace("T", " ")}</td><td>{t.lastUsedAt ? t.lastUsedAt.slice(0, 19).replace("T", " ") : "-"}</td><td><button className="danger small-btn" onClick={() => deleteToken(t.id)} type="button">删除</button></td></tr>
            ))}
            {!tokens.length && <tr><td colSpan={5} className="muted">暂无 Token</td></tr>}
          </tbody>
        </table>
        {!isAdmin && <p className="muted small">普通用户设置仅影响本人账号。</p>}
      </section>
    </div>
  );
}

function UsersTab({ currentUser, agents, onChanged }: { currentUser: User; agents: Agent[]; onChanged: () => Promise<void> }) {
  const [users, setUsers] = useState<User[]>([]);
  const [form, setForm] = useState({ username: "", password: "", displayName: "", role: "user" as Role });
  const [editingGrants, setEditingGrants] = useState<string | null>(null);
  const [grantDraft, setGrantDraft] = useState<string[]>([]);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await api<{ users: User[] }>("/api/v1/users");
      setUsers(res.users);
    } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function createUser(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    try {
      await api("/api/v1/users", { method: "POST", body: JSON.stringify(form) });
      setForm({ username: "", password: "", displayName: "", role: "user" });
      setMsg("用户已创建");
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function patchUser(id: string, patch: Record<string, unknown>) {
    setErr(""); setMsg("");
    try {
      await api(`/api/v1/users/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function deleteUser(id: string, username: string) {
    if (!confirm(`删除用户 ${username}？`)) return;
    try {
      await api(`/api/v1/users/${id}`, { method: "DELETE" });
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function openGrants(u: User) {
    setEditingGrants(u.id);
    setGrantDraft(u.agentIds || []);
  }
  async function saveGrants(userId: string) {
    try {
      await api(`/api/v1/users/${userId}/agents`, { method: "PUT", body: JSON.stringify({ agentIds: grantDraft }) });
      setEditingGrants(null); setMsg("Agent 授权已保存");
      await load();
    } catch (e) { setErr(errMessage(e)); }
  }

  return (
    <div className="stack">
      {err && <div className="banner error">{err}</div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>创建用户</h3>
        <form className="inline-form wrap" onSubmit={createUser}>
          <input placeholder="用户名" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} required />
          <input placeholder="显示名称" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
          <input type="password" placeholder="初始密码（≥8位）" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required minLength={8} />
          <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
            <option value="user">普通用户</option><option value="superadmin">系统管理员</option>
          </select>
          <button className="primary" type="submit">创建</button>
        </form>
      </section>
      <section className="card">
        <h3>用户列表</h3>
        <table className="table">
          <thead><tr><th>用户名</th><th>显示名称</th><th>角色</th><th>状态</th><th>Agent 授权</th><th>操作</th></tr></thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td>{u.username}{u.id === currentUser.id && <span className="tag">我</span>}</td>
                <td>{u.displayName}</td>
                <td>
                  <select value={u.role} onChange={(e) => patchUser(u.id, { role: e.target.value })} disabled={u.id === currentUser.id}>
                    <option value="user">user</option><option value="superadmin">superadmin</option>
                  </select>
                </td>
                <td>
                  <select value={u.status} onChange={(e) => patchUser(u.id, { status: e.target.value })} disabled={u.id === currentUser.id}>
                    <option value="active">启用</option><option value="disabled">禁用</option>
                  </select>
                </td>
                <td>{(u.agentIds || []).length ? (u.agentIds || []).map((id) => <span className="tag" key={id}>{id}</span>) : <span className="muted">无</span>}</td>
                <td className="actions">
                  <button className="small-btn" type="button" onClick={() => openGrants(u)}>授权</button>
                  <button className="danger small-btn" type="button" onClick={() => deleteUser(u.id, u.username)} disabled={u.id === currentUser.id}>删除</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {editingGrants && (
        <div className="modal-backdrop" onClick={() => setEditingGrants(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>分配 Agent 权限</h3>
            <div className="checkbox-list">
              {agents.map((a) => (
                <label key={a.id} className="check-row">
                  <input type="checkbox" checked={grantDraft.includes(a.id)} onChange={(e) => setGrantDraft(e.target.checked ? [...grantDraft, a.id] : grantDraft.filter((x) => x !== a.id))} />
                  <span>{a.name} <code>{a.id}</code></span>
                  <span className="muted small">{a.kind} · {a.scope}{a.enabled ? "" : " · 已禁用"}</span>
                </label>
              ))}
              {!agents.length && <p className="muted">还没有 Agent，请先在「智能体」中创建。</p>}
            </div>
            <div className="modal-actions">
              <button type="button" onClick={() => setEditingGrants(null)}>取消</button>
              <button className="primary" type="button" onClick={() => saveGrants(editingGrants)}>保存授权</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function LlmModelSelect({ value, onChange, providers, placeholder }: {
  value: string; onChange: (value: string) => void; providers: any[]; placeholder?: string;
}) {
  const groups = providers
    .map((p) => ({
      p,
      models: Array.from(new Set([...(p.models || []), ...(p.defaultModel ? [p.defaultModel] : [])])) as string[],
    }))
    .filter((g) => g.models.length > 0);
  const known = new Set(groups.flatMap((g) => g.models.map((m) => `${g.p.id}::${m}`)));
  const hasFallback = !!value && !known.has(value);
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder || "未指定（使用自带配置）"}</option>
      {hasFallback && <option value={value}>{value.replace("::", " / ")}（不可用）</option>}
      {groups.map(({ p, models }) => (
        <optgroup key={p.id} label={`${p.name}${p.scope === "system" ? "（系统）" : ""}${p.enabled === false ? "（已禁用）" : ""}`}>
          {models.map((m) => <option key={m} value={`${p.id}::${m}`}>{m}{m === p.defaultModel ? " · 供应商默认" : ""}</option>)}
        </optgroup>
      ))}
    </select>
  );
}

function splitLlmValue(value: string): { llmProviderId: string; llmModel: string } | null {
  if (!value) return null;
  const idx = value.indexOf("::");
  if (idx <= 0) return null;
  return { llmProviderId: value.slice(0, idx), llmModel: value.slice(idx + 2) };
}

function AgentsTab({ users, onChanged }: { users: User[]; onChanged: () => Promise<void> }) {
  const emptyForm = { name: "", description: "", kind: "local", scope: "system", ownerUserId: "", config: "{}", llm: "", remoteFriendId: "", remoteAgentId: "" };
  const [agents, setAgents] = useState<Agent[]>([]);
  const [providers, setProviders] = useState<any[]>([]);
  const [friends, setFriends] = useState<any[]>([]);
  const [friendAgents, setFriendAgents] = useState<any[]>([]);
  const [loadingFriendAgents, setLoadingFriendAgents] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [err, setErr] = useState(""); const [msg, setMsg] = useState("");
  const load = useCallback(async () => {
    try {
      const [a, p, f] = await Promise.all([
        api<{ agents: Agent[] }>("/api/v1/admin/agents"),
        api<{ providers: any[] }>("/api/v1/providers"),
        api<{ friends: any[] }>("/api/v1/friends").catch(() => ({ friends: [] })),
      ]);
      setAgents(a.agents);
      setProviders(p.providers || []);
      setFriends(f.friends || []);
    } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function handleFriendChange(friendId: string) {
    setErr(""); setMsg("");
    setForm((f) => ({ ...f, remoteFriendId: friendId, remoteAgentId: "" }));
    setFriendAgents([]);
    if (!friendId) return;
    setLoadingFriendAgents(true);
    try {
      const res = await api<{ agents: any[] }>(`/api/v1/friends/${encodeURIComponent(friendId)}/agents`);
      setFriendAgents(res.agents || []);
    } catch (e) { setErr(errMessage(e)); }
    finally { setLoadingFriendAgents(false); }
  }

  function handleFriendAgentChange(agentId: string) {
    const friend = friends.find((f) => f.id === form.remoteFriendId);
    const ag = friendAgents.find((a) => a.id === agentId);
    const friendName = friend?.displayName || friend?.username || "好友";
    setForm((f) => ({
      ...f,
      remoteAgentId: agentId,
      name: f.name || (ag ? `${ag.name}（${friendName}）` : f.name),
      description: f.description || (ag ? `远程调用 ${friendName} 的智能体 ${ag.name}` : f.description),
    }));
  }

  function handleKindChange(kind: string) {
    setForm((f) => ({ ...f, kind, llm: kind === "remote" ? "" : f.llm, remoteFriendId: kind === "remote" ? f.remoteFriendId : "", remoteAgentId: kind === "remote" ? f.remoteAgentId : "" }));
    if (kind !== "remote") setFriendAgents([]);
  }

  async function createAgent(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    try {
      let nextConfig: Record<string, unknown>;
      if (form.kind === "remote") {
        if (!form.remoteFriendId || !form.remoteAgentId) throw new Error("请选择好友及其智能体");
        nextConfig = { remoteUserId: form.remoteFriendId, remoteAgentId: form.remoteAgentId };
      } else {
        let config: unknown = {};
        try { config = JSON.parse(form.config || "{}"); } catch { throw new Error("config 不是有效 JSON"); }
        if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("config 必须是 JSON 对象");
        nextConfig = { ...(config as Record<string, unknown>) };
        const llm = splitLlmValue(form.llm);
        if (llm) { nextConfig.llmProviderId = llm.llmProviderId; nextConfig.llmModel = llm.llmModel; }
      }
      await api("/api/v1/admin/agents", { method: "POST", body: JSON.stringify({ name: form.name, description: form.description, kind: form.kind, scope: form.scope, ownerUserId: form.scope === "user" ? form.ownerUserId : undefined, config: nextConfig }) });
      setForm(emptyForm);
      setFriendAgents([]);
      setMsg(form.kind === "remote" ? "远程 Agent 已创建，可在单聊和群聊中使用" : "Agent 已创建");
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function toggle(a: Agent) {
    try { await api(`/api/v1/admin/agents/${a.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !a.enabled }) }); await load(); await onChanged(); } catch (e) { setErr(errMessage(e)); }
  }
  async function remove(a: Agent) {
    if (!confirm(`删除 Agent ${a.name}？`)) return;
    try { await api(`/api/v1/admin/agents/${a.id}`, { method: "DELETE" }); await load(); await onChanged(); } catch (e) { setErr(errMessage(e)); }
  }
  async function setAgentLlm(a: Agent, value: string) {
    setErr(""); setMsg("");
    const nextConfig: Record<string, unknown> = { ...(a.config || {}) };
    const llm = splitLlmValue(value);
    if (llm) { nextConfig.llmProviderId = llm.llmProviderId; nextConfig.llmModel = llm.llmModel; }
    else { delete nextConfig.llmProviderId; delete nextConfig.llmModel; }
    try {
      await api(`/api/v1/admin/agents/${a.id}`, { method: "PATCH", body: JSON.stringify({ config: nextConfig }) });
      setMsg(value ? `已为 ${a.name} 设置默认大模型` : `已清除 ${a.name} 的默认大模型设置`);
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }
  const llmValue = (a: Agent) => (a.config?.llmProviderId && a.config?.llmModel ? `${a.config.llmProviderId}::${a.config.llmModel}` : "");
  const isFriendRemote = (a: Agent) => a.kind === "remote" && typeof a.config?.remoteAgentId === "string" && !!a.config.remoteAgentId;
  const remoteInfo = (a: Agent) => {
    const friendId = typeof a.config?.remoteUserId === "string" ? a.config.remoteUserId : "";
    const friend = friends.find((f) => f.id === friendId) || users.find((u) => u.id === friendId);
    return `${friend ? `${friend.displayName || friend.username} / ` : ""}${String(a.config?.remoteAgentId || "")}`;
  };
  return (
    <div className="stack">
      {err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>新增 Agent（本地 / 远程）</h3>
        <form className="form grid2" onSubmit={createAgent}>
          <label>名称<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
          <label>描述<input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
          <label>类型<select value={form.kind} onChange={(e) => handleKindChange(e.target.value)}><option value="local">本地</option><option value="remote">远程</option></select></label>
          <label>范围<select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}><option value="system">系统级</option><option value="user">用户级</option></select></label>
          {form.scope === "user" && (
            <label>所属用户<select value={form.ownerUserId} onChange={(e) => setForm({ ...form, ownerUserId: e.target.value })} required>
              <option value="">选择用户</option>{users.map((u) => <option key={u.id} value={u.id}>{u.username} ({u.displayName})</option>)}
            </select></label>
          )}
          {form.kind === "remote" && (
            <>
              <label>好友名称
                <select value={form.remoteFriendId} onChange={(e) => void handleFriendChange(e.target.value)} required>
                  <option value="">选择好友</option>
                  {friends.map((f) => <option key={f.id} value={f.id}>{f.displayName || f.username} (@{f.username})</option>)}
                </select>
              </label>
              <label>好友的智能体
                <select value={form.remoteAgentId} onChange={(e) => handleFriendAgentChange(e.target.value)} required disabled={!form.remoteFriendId || loadingFriendAgents}>
                  <option value="">{loadingFriendAgents ? "加载中…" : form.remoteFriendId ? (friendAgents.length ? "选择好友的智能体" : "该好友暂无可用智能体") : "请先选择好友"}</option>
                  {friendAgents.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.id}){a.owned ? " · 个人" : " · 共享"}</option>)}
                </select>
              </label>
            </>
          )}
          {form.kind === "local" && (
            <>
              <label>默认大模型
                <LlmModelSelect value={form.llm} onChange={(llm) => setForm({ ...form, llm })} providers={providers} />
              </label>
              <label>配置 JSON<textarea rows={2} value={form.config} onChange={(e) => setForm({ ...form, config: e.target.value })} /></label>
            </>
          )}
          <div className="form-actions"><button className="primary" type="submit">创建 Agent</button></div>
        </form>
        {form.kind === "remote" && (
          <p className="muted small">远程 Agent 会调用所选好友的智能体（模型与配置跟随该好友的智能体），创建后可像普通 Agent 一样用于单聊和群聊。{!friends.length && " 暂无好友：请先在「设置 › 好友与联系人」添加好友。"}</p>
        )}
        {form.kind === "local" && !providers.some((p) => (p.models || []).length > 0) && (
          <p className="muted small">暂无可用模型：请先在「设置 › 大模型供应商」添加供应商，填写 Base URL 与 API Key 并获取模型列表。</p>
        )}
      </section>
      <section className="card">
        <h3>Agent 列表</h3>
        <p className="muted small">「默认大模型」可为每个 Agent 选择系统或个人的 LLM 供应商及模型，单聊和群聊都会使用该设置；远程 Agent 则跟随所选好友的智能体。</p>
        <table className="table">
          <thead><tr><th>ID</th><th>名称</th><th>类型</th><th>范围</th><th>默认大模型 / 远程来源</th><th>启用</th><th>配置</th><th></th></tr></thead>
          <tbody>
            {agents.map((a) => (
              <tr key={a.id}>
                <td><code>{a.id}</code></td><td>{a.name}<div className="muted small">{a.description}</div></td><td>{a.kind}</td>
                <td>{a.scope}{a.ownerUserId ? ` · ${a.ownerUserId}` : ""}</td>
                <td>{isFriendRemote(a) ? <span className="muted small">远程调用：{remoteInfo(a)}</span> : <LlmModelSelect value={llmValue(a)} onChange={(v) => void setAgentLlm(a, v)} providers={providers} />}</td>
                <td><input type="checkbox" checked={a.enabled} onChange={() => toggle(a)} /></td>
                <td><code className="ellipsis">{JSON.stringify(a.config)}</code></td>
                <td><button className="danger small-btn" onClick={() => remove(a)} type="button">删除</button></td>
              </tr>
            ))}
            {!agents.length && <tr><td colSpan={8} className="muted">暂无 Agent</td></tr>}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function PluginsTab() {
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [err, setErr] = useState(""); const [msg, setMsg] = useState("");
  const [source, setSource] = useState<"local" | "upload" | "url" | "npm">("upload");
  const [form, setForm] = useState({ path: "D:\\lisheng\\software\\nexus\\examples\\plugins\\hello-nexus", package: "", url: "", id: "", name: "", version: "", description: "", code: "" });
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setPlugins((await api<{ plugins: Plugin[] }>("/api/v1/plugins")).plugins); } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function toggle(p: Plugin) {
    setErr(""); setMsg("");
    try {
      await api(`/api/v1/admin/plugins/${p.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !p.enabled }) });
      await load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function uninstall(p: Plugin) {
    if (!confirm(`卸载第三方插件 ${p.name}？`)) return;
    setErr(""); setMsg("");
    try { await api(`/api/v1/admin/plugins/${p.id}`, { method: "DELETE" }); setMsg("插件已卸载"); await load(); }
    catch (e) { setErr(errMessage(e)); }
  }
  async function pickFile(file: File | null) {
    if (!file) return;
    const code = await file.text();
    setForm((f) => ({ ...f, code, id: f.id || file.name.replace(/\.(mjs|js)$/i, "").replace(/^nexus-plugin-/, ""), name: f.name || file.name.replace(/\.(mjs|js)$/i, "") }));
  }
  async function install(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg(""); setBusy(true);
    try {
      const body: Record<string, unknown> = { source };
      if (source === "local") { body.path = form.path; if (form.id) body.id = form.id; }
      else if (source === "npm") { body.package = form.package; if (form.id) body.id = form.id; }
      else if (source === "url") { body.url = form.url; body.id = form.id; body.name = form.name; body.version = form.version; body.description = form.description; }
      else { body.code = form.code; body.id = form.id; body.name = form.name; body.version = form.version; body.description = form.description; }
      const res = await api<{ plugin: Plugin }>("/api/v1/admin/plugins/install", { method: "POST", body: JSON.stringify(body) });
      setMsg(`插件 ${res.plugin.name} 安装成功`); await load();
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(false); }
  }
  return (
    <div className="stack">
      {err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>安装第三方插件</h3>
        <div className="tabs compact">
          {(["upload", "local", "url", "npm"] as const).map((s) => (
            <button key={s} type="button" className={source === s ? "active" : ""} onClick={() => setSource(s)}>{s === "upload" ? "上传 .mjs" : s === "local" ? "本地目录" : s === "url" ? "URL" : "npm 包"}</button>
          ))}
        </div>
        <form className="form grid2" onSubmit={install}>
          {source === "local" && (
            <label>本地插件目录路径<input value={form.path} onChange={(e) => setForm({ ...form, path: e.target.value })} placeholder="包含 nexus-plugin.json 或 package.json 的目录" required /></label>
          )}
          {source === "npm" && (
            <label>npm 包名<input value={form.package} onChange={(e) => setForm({ ...form, package: e.target.value })} placeholder="nexus-plugin-example 或 @scope/pkg" required /></label>
          )}
          {source === "url" && (
            <label>模块 URL<input value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://example.com/plugin.mjs" required /></label>
          )}
          {source === "upload" && (
            <>
              <label>插件文件（.mjs / .js）<input type="file" accept=".mjs,.js" onChange={(e) => void pickFile(e.target.files?.[0] || null)} /></label>
              <label>或直接粘贴代码<textarea rows={4} value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="export default function (ctx, config) { ... }" /></label>
            </>
          )}
          {(source === "upload" || source === "url") && (
            <>
              <label>插件 ID<input value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value })} placeholder="my-plugin" required /></label>
              <label>名称<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="My Plugin" /></label>
              <label>版本<input value={form.version} onChange={(e) => setForm({ ...form, version: e.target.value })} placeholder="0.1.0" /></label>
              <label>描述<input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
            </>
          )}
          {(source === "local" || source === "npm") && <label>自定义插件 ID（可选）<input value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value })} placeholder="留空自动使用包名" /></label>}
          <div className="form-actions"><button className="primary" type="submit" disabled={busy}>{busy ? "安装中…" : "安装插件"}</button></div>
        </form>
        <p className="muted small">第三方插件为 Cordis 插件模块，默认导出函数/对象：<code>export default function (ctx, config) {"{ ... }"}</code>。本地示例位于仓库 <code>examples/plugins/hello-nexus</code>。</p>
      </section>
      <section className="card">
        <h3>插件列表（{plugins.length}）</h3>
        <table className="table">
          <thead><tr><th>插件</th><th>ID</th><th>类型</th><th>阶段</th><th>依赖</th><th>启用</th><th></th></tr></thead>
          <tbody>
            {plugins.map((p) => (
              <tr key={p.id}>
                <td><b>{p.name}</b><div className="muted small">{p.description}</div></td>
                <td><code>{p.id}</code></td><td>{p.kind}</td><td>{p.kind === "external" ? "第三方" : `Phase ${p.phase}`}</td><td className="muted small">{p.requires.join(", ") || "-"}</td>
                <td><input type="checkbox" checked={p.enabled} onChange={() => toggle(p)} /></td>
                <td>{p.kind === "external" && <button className="danger small-btn" type="button" onClick={() => uninstall(p)}>卸载</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function SystemTab({ system, onSaved }: { system: SystemSettings; onSaved: (s: SystemSettings) => void }) {
  const [draft, setDraft] = useState(system);
  const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  useEffect(() => { setDraft(system); }, [system]);
  async function save(e: React.FormEvent) {
    e.preventDefault(); setMsg(""); setErr("");
    try {
      const res = await api<{ settings: SystemSettings }>("/api/v1/admin/settings", { method: "PUT", body: JSON.stringify(draft) });
      onSaved(res.settings); setMsg("系统设置已保存");
    } catch (e) { setErr(errMessage(e)); }
  }
  return (
    <div className="stack">
      {err && <div className="banner error">{err}</div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>系统设置</h3>
        <form className="form grid2" onSubmit={save}>
          <label>站点名称<input value={draft.siteName} onChange={(e) => setDraft({ ...draft, siteName: e.target.value })} /></label>
          <label>默认语言<input value={draft.defaultLocale} onChange={(e) => setDraft({ ...draft, defaultLocale: e.target.value })} /></label>
          <label className="check-row"><input type="checkbox" checked={draft.registrationEnabled} onChange={(e) => setDraft({ ...draft, registrationEnabled: e.target.checked })} />允许用户注册</label>
          <label className="check-row"><input type="checkbox" checked={draft.registrationRequiresApproval} onChange={(e) => setDraft({ ...draft, registrationRequiresApproval: e.target.checked })} />注册用户需管理员审核</label>
          <label className="check-row"><input type="checkbox" checked={draft.telemetryEnabled} onChange={(e) => setDraft({ ...draft, telemetryEnabled: e.target.checked })} />启用遥测</label>
          <div className="form-actions"><button className="primary" type="submit">保存系统设置</button></div>
        </form>
      </section>
    </div>
  );
}

function AuditTab() {
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    try { setLogs((await api<{ logs: AuditLog[] }>("/api/v1/admin/audit?limit=100")).logs); } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  return (
    <div className="stack">
      {err && <div className="banner error">{err}</div>}
      <section className="card">
        <div className="card-head"><h3>审计日志</h3><button type="button" onClick={() => load()}>刷新</button></div>
        <table className="table">
          <thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>对象</th><th>详情</th></tr></thead>
          <tbody>
            {logs.map((l) => (
              <tr key={l.id}><td>{l.createdAt.slice(0, 19).replace("T", " ")}</td><td>{l.actorUsername || "system"}</td><td><code>{l.action}</code></td><td>{l.targetType}:{l.targetId}</td><td><code className="ellipsis">{JSON.stringify(l.detail)}</code></td></tr>
            ))}
            {!logs.length && <tr><td colSpan={5} className="muted">暂无日志</td></tr>}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function SettingsView({ user, isAdmin, system, preferences, onUserUpdated, onPreferences, onSystemUpdated }: {
  user: User; isAdmin: boolean; system: SystemSettings; preferences: Preferences;
  onUserUpdated: () => Promise<void>; onPreferences: (p: Preferences) => void; onSystemUpdated: (s: SystemSettings) => void;
}) {
  const [tab, setTab] = useState("general");
  const [users, setUsers] = useState<User[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const loadAdmin = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const [u, a] = await Promise.all([api<{ users: User[] }>("/api/v1/users"), api<{ agents: Agent[] }>("/api/v1/admin/agents")]);
      setUsers(u.users); setAgents(a.agents);
    } catch { /* ignore */ }
  }, [isAdmin]);
  useEffect(() => { void loadAdmin(); }, [loadAdmin]);
  const tabs = [
    { id: "general", label: "常规与个人" },
    { id: "friends", label: "好友与联系人" },
    { id: "providers", label: "大模型供应商" },
    ...(isAdmin ? [
      { id: "users", label: "用户与权限" },
      { id: "agents", label: "智能体" },
      { id: "tts", label: "语音模型" },
      { id: "channels", label: "渠道（微信/QQ）" },
      { id: "plugins", label: "插件" },
      { id: "system", label: "系统设置" },
      { id: "audit", label: "审计日志" },
    ] : []),
  ];
  return (
    <div className="settings-layout">
      <nav className="settings-nav">
        {tabs.map((t) => <button key={t.id} type="button" className={tab === t.id ? "active" : ""} onClick={() => setTab(t.id)}>{t.label}</button>)}
        <a className="docs-link" href="/api/v1/openapi.json" target="_blank" rel="noreferrer">API 文档 (OpenAPI)</a>
      </nav>
      <div className="settings-content">
        {tab === "general" && <GeneralTab user={user} system={system} preferences={preferences} isAdmin={isAdmin} onUserUpdated={onUserUpdated} onPreferences={onPreferences} />}
        {tab === "friends" && <FriendsTab />}
        {tab === "providers" && <ProvidersTab isAdmin={isAdmin} />}
        {tab === "users" && isAdmin && <UsersTab currentUser={user} agents={agents} onChanged={async () => { await loadAdmin(); await onUserUpdated(); }} />}
        {tab === "agents" && isAdmin && <AgentsTab users={users} onChanged={async () => { await loadAdmin(); }} />}
        {tab === "tts" && isAdmin && <TtsAdminTab />}
        {tab === "channels" && isAdmin && <ChannelsTab />}
        {tab === "plugins" && isAdmin && <PluginsTab />}
        {tab === "system" && isAdmin && <SystemTab system={system} onSaved={onSystemUpdated} />}
        {tab === "audit" && isAdmin && <AuditTab />}
      </div>
    </div>
  );
}

export default function App() {
  const [loading, setLoading] = useState(true);
  const [setup, setSetup] = useState<SetupInfo>({ needsSetup: false, registrationEnabled: false, registrationRequiresApproval: false });
  const [user, setUser] = useState<User | null>(null);
  const [system, setSystem] = useState<SystemSettings>({ siteName: "Nexus", registrationEnabled: false, registrationRequiresApproval: false, defaultLocale: "zh-CN", telemetryEnabled: false });
  const [preferences, setPreferences] = useState<Preferences>({ theme: "system", locale: "zh-CN", ttsVoice: "zh-CN-XiaoxiaoNeural", ttsProvider: "edge-tts" });
  const [view, setView] = useState("chat");
  const [availableAgents, setAvailableAgents] = useState<Agent[]>([]);
  const [error, setError] = useState("");
  const isAdmin = user?.role === "superadmin";

  const refreshAll = useCallback(async () => {
    setError("");
    try {
      const setupInfo = await api<SetupInfo>("/api/v1/auth/setup");
      setSetup(setupInfo);
      try {
        const me = await api<{ user: User; isAdmin: boolean }>("/api/v1/auth/me");
        setUser(me.user);
        const s = await api<{ system: SystemSettings; preferences: Preferences }>("/api/v1/settings");
        setSystem(s.system); setPreferences(s.preferences);
        const ag = await api<{ agents: Agent[] }>("/api/v1/agents");
        setAvailableAgents(ag.agents);
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 401)) throw e;
        setUser(null);
        setAvailableAgents([]);
      }
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refreshAll(); }, [refreshAll]);
  useEffect(() => {
    document.documentElement.dataset.theme = preferences.theme;
  }, [preferences.theme]);

  const title = useMemo(() => system.siteName || "Nexus", [system.siteName]);

  async function logout() {
    try { await api("/api/v1/auth/logout", { method: "POST" }); } catch { /* ignore */ }
    setUser(null);
  }

  if (loading) return <div className="center-page">加载中…</div>;
  if (error && !user) return <div className="center-page"><div className="banner error">{error}</div><button onClick={() => refreshAll()}>重试</button></div>;
  if (!user) return <LoginPage setup={setup} onAuthed={refreshAll} />;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand-row small">
          <div className="logo">N</div>
          <div><b>{title}</b><div className="muted small">Cordis Gateway · Phase 3</div></div>
        </div>
        <div className="topbar-actions">
          <button className={`topbar-settings${view === "settings" ? " active" : ""}`} type="button" onClick={() => setView("settings")}>设置</button>
          <span className="user-pill">{user.displayName} <span className="tag">{user.role}</span></span>
          <button type="button" onClick={logout}>退出</button>
        </div>
      </header>
      <div className="body">
        <aside className="sidebar">
          {[
            { id: "chat", label: "聊天", icon: "💬", phase: "Phase 1" },
            { id: "files", label: "文件", icon: "📁", phase: "Phase 1" },
            { id: "group", label: "群聊", icon: "👥", phase: "Phase 2" },
            { id: "settings", label: "设置", icon: "⚙️", phase: "Phase 3" },
          ].map((item) => (
            <button key={item.id} type="button" className={view === item.id ? "active" : ""} onClick={() => setView(item.id)}>
              <span className="nav-label"><span className="nav-icon" aria-hidden="true">{item.icon}</span><span>{item.label}</span></span>
              <span className="muted small">{item.phase}</span>
            </button>
          ))}
        </aside>
        <main className="main">
          {view === "chat" && <ChatView agents={availableAgents} />}
          {view === "files" && <FilesView />}
          {view === "settings" && (
            <SettingsView
              user={user} isAdmin={!!isAdmin} system={system} preferences={preferences}
              onUserUpdated={refreshAll}
              onPreferences={setPreferences}
              onSystemUpdated={setSystem}
            />
          )}
          {view === "group" && <GroupView agents={availableAgents} currentUserId={user.id} isAdmin={!!isAdmin} />}
        </main>
      </div>
    </div>
  );
}
