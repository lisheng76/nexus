import LearningCenter from './LearningCenter';
import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, api } from "./api";
import ChatView from "./ChatView";
import FilesView from "./FilesView";
import { SkillsTab, MemoryTab, McpTab } from "./ResourceTabs";
import GroupView from "./GroupView";
import GroupInvitations from "./GroupInvitations";
import { ChannelsTab, FriendsTab, ProvidersTab } from "./SettingsSections";
import VoiceModelsTab from "./VoiceModelsTab";
import AgentsTab from "./AgentsTab";
import SystemUpdatePanel from "./SystemUpdatePanel";
import FederationTab from "./FederationTab";
import PublicShare from "./PublicShare";
import SearchSourcesEditor, { type SearchSourceConfig } from "./SearchSourcesEditor";
import { copyText } from "./clipboard";

type Role = "superadmin" | "admin" | "user";
type User = {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  canRunCommands?: boolean;
  status: "active" | "disabled";
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string | null;
  agentIds?: string[];
  deviceId?: string;
  deviceName?: string;
  remote?: boolean;
};
type UserDevice = { id: string; name: string; online: boolean; local?: boolean };
type Agent = {
  id: string;
  name: string;
  alias?: string;
  deviceId?: string;
  deviceName?: string;
  remoteAgentId?: string;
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
  scope?: string;
  id: string;
  name: string;
  version: string;
  description: string;
  kind: string;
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
  searchSources: SearchSourceConfig[];
  searchResultCount?: number;
  webSearchEnabled?: boolean;
};
type SearchSettings = {
  scope: "global" | "device" | "user";
  sources: SearchSourceConfig[];
  resultCount: number;
  webSearchEnabled: boolean;
  custom: boolean;
  fieldSources?: {
    sources: "global" | "device" | "user";
    resultCount: "global" | "device" | "user";
    webSearchEnabled: "global" | "device" | "user";
  };
};
const SEARCH_SCOPE_LABEL: Record<SearchSettings["scope"], string> = { global: "超级管理员全局", device: "系统管理员（本机）", user: "用户个人" };
const SEARCH_SCOPE_NOTE: Record<SearchSettings["scope"], string> = {
  global: "超级管理员设置作用于全局（所有设备与用户）",
  device: "系统管理员设置仅作用于当前电脑的用户",
  user: "用户设置仅作用于当前账号",
};
type ToolPriorityCategory = "builtin" | "skill" | "mcp";
const DEFAULT_TOOL_PRIORITY: ToolPriorityCategory[] = ["builtin", "skill", "mcp"];
const TOOL_PRIORITY_LABEL: Record<ToolPriorityCategory, string> = { builtin: "内置工具", skill: "技能", mcp: "MCP 服务" };
function normalizeToolPriorityState(value: unknown): ToolPriorityCategory[] {
  if (Array.isArray(value) && value.length === 3 && new Set(value).size === 3 && value.every((v) => v === "builtin" || v === "skill" || v === "mcp")) {
    return value as ToolPriorityCategory[];
  }
  return [...DEFAULT_TOOL_PRIORITY];
}
type Preferences = { theme: "system" | "light" | "dark"; locale: string; ttsVoice: string; ttsProvider: string; promptSuggestionsEnabled: boolean; promptSuggestionsCount: number; searchResultCount?: number; webSearchEnabled?: boolean; remoteTransferMaxBytes?: number; toolPriority?: ToolPriorityCategory[]; searchSources?: SearchSourceConfig[] };
const DEFAULT_REMOTE_TRANSFER_BYTES = 1024 * 1024 * 1024;
function splitRemoteLimit(bytes: number): { value: string; unit: "GB" | "MB" } {
  if (bytes >= 1024 * 1024 * 1024 && bytes % (1024 * 1024 * 1024) === 0) return { value: String(bytes / (1024 * 1024 * 1024)), unit: "GB" };
  return { value: String(Number((bytes / (1024 * 1024)).toFixed(2))), unit: "MB" };
}
type ApiToken = { id: string; name: string; prefix: string; createdAt: string; lastUsedAt?: string | null };
type AuditLog = { id: number; actorUsername?: string | null; action: string; targetType: string; targetId: string; detail: Record<string, unknown>; createdAt: string };
type SetupInfo = { needsSetup: boolean; registrationEnabled: boolean; registrationRequiresApproval: boolean };

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

function LoginPage({ setup, siteName, onAuthed }: { setup: SetupInfo; siteName?: string; onAuthed: () => Promise<void> }) {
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
            <h1>{siteName || "Nexus"}</h1>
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
        <p className="muted small">Cordis Gateway · SQLite WAL</p>
      </div>
    </div>
  );
}

function GeneralTab({ user, system, preferences, search, isAdmin, onUserUpdated, onPreferences, onSearchUpdated }: {
  user: User; system: SystemSettings; preferences: Preferences; search: SearchSettings; isAdmin: boolean;
  onUserUpdated: () => Promise<void>; onPreferences: (p: Preferences) => void; onSearchUpdated: (s: SearchSettings) => void;
}) {
  const [displayName, setDisplayName] = useState(user.displayName);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [prefs, setPrefs] = useState<Preferences>(preferences);
  const [searchSources, setSearchSources] = useState<SearchSourceConfig[]>(search.sources ?? []);
  const searchFieldSources = search.fieldSources ?? { sources: search.scope, resultCount: search.scope, webSearchEnabled: search.scope };
  const [resultCount, setResultCount] = useState(String(search.resultCount ?? 20));
  const [remoteLimit, setRemoteLimit] = useState(() => splitRemoteLimit(preferences.remoteTransferMaxBytes ?? DEFAULT_REMOTE_TRANSFER_BYTES).value);
  const [remoteUnit, setRemoteUnit] = useState<"GB" | "MB">(() => splitRemoteLimit(preferences.remoteTransferMaxBytes ?? DEFAULT_REMOTE_TRANSFER_BYTES).unit);
  const [remoteMsg, setRemoteMsg] = useState("");
  const [remoteErr, setRemoteErr] = useState("");
  const [toolPriority, setToolPriority] = useState<ToolPriorityCategory[]>(() => normalizeToolPriorityState(preferences.toolPriority));
  const [priorityMsg, setPriorityMsg] = useState("");
  const [priorityErr, setPriorityErr] = useState("");
  useEffect(() => setResultCount(String(search.resultCount ?? 20)), [search.resultCount]);
  useEffect(() => {
    const split = splitRemoteLimit(preferences.remoteTransferMaxBytes ?? DEFAULT_REMOTE_TRANSFER_BYTES);
    setRemoteLimit(split.value); setRemoteUnit(split.unit);
  }, [preferences.remoteTransferMaxBytes]);
  useEffect(() => { setToolPriority(normalizeToolPriorityState(preferences.toolPriority)); }, [preferences.toolPriority]);
  const [sourcesMsg, setSourcesMsg] = useState("");
  const [sourcesErr, setSourcesErr] = useState("");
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
  useEffect(() => { setSearchSources(search.sources ?? []); }, [search.sources]);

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
      const body: Record<string, unknown> = { ...prefs };
      delete body.searchSources;
      delete body.searchResultCount;
      delete body.webSearchEnabled;
      delete body.remoteTransferMaxBytes;
      delete body.toolPriority;
      const res = await api<{ preferences: Preferences }>("/api/v1/settings/preferences", { method: "PUT", body: JSON.stringify(body) });
      onPreferences(res.preferences);
      setMsg("偏好设置已保存");
    } catch (e) { setErr(errMessage(e)); }
  }

  async function saveSearchSources(e: React.FormEvent) {
    e.preventDefault();
    setSourcesMsg(""); setSourcesErr("");
    try {
      const searchResultCount = Number(resultCount);
      if (!Number.isInteger(searchResultCount) || searchResultCount < 1 || searchResultCount > 50) return setSourcesErr("默认返回条数请填写 1 至 50 的整数");
      const sourcesChanged = JSON.stringify(searchSources) !== JSON.stringify(search.sources ?? []);
      const res = await api<{ search: SearchSettings; preferences: Preferences }>("/api/v1/settings/search", { method: "PUT", body: JSON.stringify({ searchResultCount, ...(sourcesChanged ? { searchSources } : {}) }) });
      onSearchUpdated(res.search);
      setSearchSources(res.search.sources);
      setResultCount(String(res.search.resultCount));
      setSourcesMsg(`搜索设置已保存（作用于${SEARCH_SCOPE_LABEL[res.search.scope]}）`);
    } catch (e) { setSourcesErr(errMessage(e)); }
  }

  async function toggleWebSearch(enabled: boolean) {
    setSourcesMsg(""); setSourcesErr("");
    try {
      const res = await api<{ search: SearchSettings; preferences: Preferences }>("/api/v1/settings/search", { method: "PUT", body: JSON.stringify({ webSearchEnabled: enabled }) });
      onSearchUpdated(res.search);
      setSourcesMsg(`${enabled ? "内置网络搜索工具已启用" : "内置网络搜索工具已停用"}（作用于${SEARCH_SCOPE_LABEL[res.search.scope]}）`);
    } catch (e) { setSourcesErr(errMessage(e)); }
  }

  async function resetSearchSources() {
    setSourcesMsg(""); setSourcesErr("");
    try {
      const res = await api<{ search: SearchSettings; preferences: Preferences }>("/api/v1/settings/search", { method: "PUT", body: JSON.stringify({ searchSources: null, searchResultCount: null, webSearchEnabled: null }) });
      onSearchUpdated(res.search);
      setResultCount(String(res.search.resultCount));
      setSearchSources(res.search.sources);
      setSourcesMsg(`已恢复默认设置（跟随上级默认，作用于${SEARCH_SCOPE_LABEL[res.search.scope]}）`);
    } catch (e) { setSourcesErr(errMessage(e)); }
  }

  function changeRemoteUnit(next: "GB" | "MB") {
    const n = Number(remoteLimit);
    if (Number.isFinite(n) && n > 0 && next !== remoteUnit) {
      if (remoteUnit === "GB" && next === "MB") setRemoteLimit(String(Number((n * 1024).toFixed(2))));
      else if (remoteUnit === "MB" && next === "GB") setRemoteLimit(String(Number((n / 1024).toFixed(3))));
    }
    setRemoteUnit(next);
  }

  async function saveRemoteLimit(e: React.FormEvent) {
    e.preventDefault(); setRemoteMsg(""); setRemoteErr("");
    try {
      const n = Number(remoteLimit);
      if (!Number.isFinite(n) || n <= 0) return setRemoteErr("请输入有效的文件大小");
      const bytes = Math.round(n * (remoteUnit === "GB" ? 1024 * 1024 * 1024 : 1024 * 1024));
      if (bytes < 1024 * 1024 || bytes > 4 * 1024 * 1024 * 1024) return setRemoteErr("远程传输文件大小请设置在 1 MB 至 4 GB 之间");
      const res = await api<{ preferences: Preferences }>("/api/v1/settings/preferences", { method: "PUT", body: JSON.stringify({ remoteTransferMaxBytes: bytes }) });
      onPreferences(res.preferences);
      const split = splitRemoteLimit(res.preferences.remoteTransferMaxBytes ?? bytes);
      setRemoteLimit(split.value); setRemoteUnit(split.unit);
      setRemoteMsg("远程传输设置已保存（仅对当前账号生效）");
    } catch (e) { setRemoteErr(errMessage(e)); }
  }

  function moveToolPriority(index: number, delta: number) {
    const target = index + delta;
    if (target < 0 || target >= toolPriority.length) return;
    const next = [...toolPriority];
    [next[index], next[target]] = [next[target], next[index]];
    setToolPriority(next); setPriorityMsg(""); setPriorityErr("");
  }

  async function saveToolPriority(order = toolPriority) {
    setPriorityMsg(""); setPriorityErr("");
    try {
      const res = await api<{ preferences: Preferences }>("/api/v1/settings/preferences", { method: "PUT", body: JSON.stringify({ toolPriority: order }) });
      onPreferences(res.preferences);
      setToolPriority(normalizeToolPriorityState(res.preferences.toolPriority));
      setPriorityMsg("工具调用优先级已保存（仅对当前账号生效）");
    } catch (e) { setPriorityErr(errMessage(e)); }
  }

  function resetToolPriority() {
    setToolPriority([...DEFAULT_TOOL_PRIORITY]);
    void saveToolPriority([...DEFAULT_TOOL_PRIORITY]);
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
      <LearningCenter/>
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
          <label className="check-row"><input type="checkbox" checked={prefs.promptSuggestionsEnabled} onChange={(e) => setPrefs({ ...prefs, promptSuggestionsEnabled: e.target.checked })} />显示单聊待选信息</label>
          <label>单聊待选信息显示条数
            <select value={prefs.promptSuggestionsCount} onChange={(e) => setPrefs({ ...prefs, promptSuggestionsCount: Number(e.target.value) })} disabled={!prefs.promptSuggestionsEnabled}>
              {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n} 条</option>)}
            </select>
          </label>
          <div className="form-actions"><button className="primary" type="submit">保存偏好</button></div>
        </form>
      </section>
      <section className="card">
        <h3>工具调用优先级</h3>
        <p className="muted small">从高到低排列。默认：内置工具 → 技能 → MCP 服务。</p>
        <div className="stack" style={{ gap: 6 }}>
          {toolPriority.map((category, index) => (
            <div key={category} className="inline-form" style={{ justifyContent: "space-between", marginBottom: 0 }}>
              <span>{index + 1}. {TOOL_PRIORITY_LABEL[category]}</span>
              <span className="actions">
                <button type="button" className="small-btn" disabled={index === 0} onClick={() => moveToolPriority(index, -1)}>上移</button>
                <button type="button" className="small-btn" disabled={index === toolPriority.length - 1} onClick={() => moveToolPriority(index, 1)}>下移</button>
              </span>
            </div>
          ))}
        </div>
        {priorityMsg && <div className="banner ok">{priorityMsg}</div>}
        {priorityErr && <div className="banner error">{priorityErr}</div>}
        <div className="form-actions">
          <button className="primary" type="button" onClick={() => void saveToolPriority()}>保存优先级</button>
          <button className="small-btn" type="button" onClick={resetToolPriority}>恢复默认</button>
        </div>
      </section>
      <section className="card">
        <h3>网络搜索</h3>
        <label className="check-row" title="关闭后停用内置网络搜索工具 web_search">
          <input type="checkbox" checked={search.webSearchEnabled !== false} onChange={(e) => void toggleWebSearch(e.target.checked)} />
          启用内置网络搜索工具（web_search）
        </label>
        <label className="inline-form">默认返回条数
          <input type="number" min={1} max={50} step={1} required inputMode="numeric" style={{width:"5rem"}} value={resultCount} onChange={e=>setResultCount(e.target.value)} />
          <span className="muted small">1–50 条，默认 20 条。实际数量取决于相关结果。</span>
        </label>
        <p className="muted small">
          当前作用域：{SEARCH_SCOPE_LABEL[search.scope]}（{SEARCH_SCOPE_NOTE[search.scope]}）。以下显示当前生效设置：搜索源来自「{SEARCH_SCOPE_LABEL[searchFieldSources.sources]}」，返回条数来自「{SEARCH_SCOPE_LABEL[searchFieldSources.resultCount]}」，内置搜索工具开关来自「{SEARCH_SCOPE_LABEL[searchFieldSources.webSearchEnabled]}」。{search.custom ? "当前层已自定义" : "当前层沿用上级默认"}；发生冲突和差异时优先级从高到低为：用户设置 &gt; 系统管理员设置 &gt; 超级管理员全局设置（具体用户优先使用用户级设置，其次系统管理员设置，最后超级管理员全局设置）。搜索时按列表从上到下依次尝试，前面的来源满足条件后不再使用后面的来源。
        </p>
        {sourcesMsg && <div className="banner ok">{sourcesMsg}</div>}
        {sourcesErr && <div className="banner error">{sourcesErr}</div>}
        <SearchSourcesEditor sources={searchSources} onChange={setSearchSources} />
        <div className="form-actions">
          <button className="primary" type="button" onClick={saveSearchSources}>保存搜索设置</button>
          <button className="small-btn" type="button" onClick={resetSearchSources}>恢复系统默认</button>
        </div>
      </section>
      <section className="card">
        <h3>远程传输</h3>
        <form className="form" onSubmit={saveRemoteLimit}>
          <label className="inline-form">远程传输文件大小上限
            <input type="number" min={0.01} max={4096} step="any" required inputMode="decimal" style={{width:"6rem"}} value={remoteLimit} onChange={e=>setRemoteLimit(e.target.value)} />
            <select value={remoteUnit} onChange={e=>changeRemoteUnit(e.target.value as "GB"|"MB")}><option value="GB">GB</option><option value="MB">MB</option></select>
          </label>
          <p className="muted small">默认 1 GB，可设置 1 MB 至 4 GB。适用于远程设备文件上传、下载及跨设备传输。</p>
          {remoteMsg && <div className="banner ok">{remoteMsg}</div>}
          {remoteErr && <div className="banner error">{remoteErr}</div>}
          <div className="form-actions"><button className="primary" type="submit">保存远程传输设置</button></div>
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
            <button className="small-btn" type="button" onClick={() => void copyText(newToken)}>复制</button>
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

function UsersTab({ currentUser, agents, onChanged, canManageUsers }: { currentUser: User; agents: Agent[]; onChanged: () => Promise<void>; canManageUsers: boolean }) {
  const [users, setUsers] = useState<User[]>([]);
  const [devices, setDevices] = useState<UserDevice[]>([]);
  const [targetDevice, setTargetDevice] = useState("");
  const [form, setForm] = useState({ username: "", password: "", displayName: "", role: "user" as Role, canRunCommands: false });
  const [editingGrants, setEditingGrants] = useState<User | null>(null);
  const [grantAgents, setGrantAgents] = useState<Agent[]>([]);
  const [grantDraft, setGrantDraft] = useState<string[]>([]);
  const [grantBusy, setGrantBusy] = useState(false);
  const [resetting, setResetting] = useState<User | null>(null);
  const [resetPwd, setResetPwd] = useState("");
  const [resetBusy, setResetBusy] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    try {
      if (canManageUsers) {
        const res = await api<{ users: User[]; devices?: UserDevice[] }>("/api/v1/federation/users");
        setUsers(res.users || []);
        const list = res.devices || [];
        setDevices(list);
        setTargetDevice((cur) => (cur && list.some((d) => d.id === cur) ? cur : (list.find((d) => d.local)?.id || list[0]?.id || "")));
      } else {
        const res = await api<{ users: User[] }>("/api/v1/users");
        setUsers((res.users || []).map((u) => ({ ...u, remote: false })));
      }
    } catch (e) { setErr(errMessage(e)); }
  }, [canManageUsers]);
  useEffect(() => { void load(); }, [load]);

  function userPath(u: User, suffix = "") {
    return u.remote && u.deviceId
      ? `/api/v1/federation/devices/${encodeURIComponent(u.deviceId)}/users/${encodeURIComponent(u.id)}${suffix}`
      : `/api/v1/users/${encodeURIComponent(u.id)}${suffix}`;
  }

  async function createUser(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    try {
      const localId = devices.find((d) => d.local)?.id;
      const remoteTarget = canManageUsers && targetDevice && localId && targetDevice !== localId;
      const url = remoteTarget ? `/api/v1/federation/devices/${encodeURIComponent(targetDevice)}/users` : "/api/v1/users";
      await api(url, { method: "POST", body: JSON.stringify(form) });
      setForm({ username: "", password: "", displayName: "", role: "user", canRunCommands: false });
      setMsg("用户已创建");
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function patchUser(u: User, patch: Record<string, unknown>) {
    setErr(""); setMsg("");
    try {
      await api(userPath(u), { method: "PATCH", body: JSON.stringify(patch) });
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function deleteUser(u: User) {
    if (!confirm(`删除用户 ${u.username}${u.deviceName ? `（${u.deviceName}）` : ""}？`)) return;
    setErr(""); setMsg("");
    try {
      await api(userPath(u), { method: "DELETE" });
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function resetPassword(e: React.FormEvent) {
    e.preventDefault(); if (!resetting) return;
    setErr(""); setMsg("");
    if (resetPwd.length < 8) { setErr("新密码至少 8 位"); return; }
    setResetBusy(true);
    try {
      await api(userPath(resetting, "/reset-password"), { method: "POST", body: JSON.stringify({ password: resetPwd }) });
      const name = resetting.username;
      setResetting(null); setResetPwd("");
      setMsg(`已重置 ${name} 的密码，旧会话已失效`);
    } catch (e) { setErr(errMessage(e)); }
    finally { setResetBusy(false); }
  }
  async function openGrants(u: User) {
    setErr(""); setMsg(""); setGrantBusy(true);
    try {
      let list = agents;
      if (u.remote && u.deviceId) {
        const res = await api<{ agents: Agent[] }>(`/api/v1/federation/devices/${encodeURIComponent(u.deviceId)}/user-agents`);
        list = res.agents || [];
      }
      setGrantAgents(list);
      setGrantDraft(u.agentIds || []);
      setEditingGrants(u);
    } catch (e) { setErr(errMessage(e)); }
    finally { setGrantBusy(false); }
  }
  async function saveGrants(u: User) {
    setErr(""); setMsg("");
    try {
      await api(userPath(u, "/agents"), { method: "PUT", body: JSON.stringify({ agentIds: grantDraft }) });
      setEditingGrants(null); setMsg("Agent 授权已保存");
      await load();
    } catch (e) { setErr(errMessage(e)); }
  }

  return (
    <div className="stack">
      {err && <div className="banner error">{err}</div>}
      {msg && <div className="banner ok">{msg}</div>}
      {canManageUsers && (
        <section className="card">
          <h3>创建用户</h3>
          <form className="inline-form wrap" onSubmit={createUser}>
            {devices.length > 0 && (
              <select value={targetDevice} onChange={(e) => setTargetDevice(e.target.value)} title="所属设备">
                {devices.map((d) => (
                  <option key={d.id} value={d.id} disabled={!d.local && !d.online}>
                    {d.name}{d.local ? "（本机）" : d.online ? "" : "（离线）"}
                  </option>
                ))}
              </select>
            )}
            <input placeholder="用户名" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} required />
            <input placeholder="显示名称" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
            <input type="password" placeholder="初始密码（≥8位）" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required minLength={8} />
            <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
              <option value="user">普通用户</option><option value="admin">管理员</option><option value="superadmin">系统管理员</option>
            </select>
            <label className="check-row" title="允许通过 li 执行本地命令；仍受工作区与危险命令策略限制"><input type="checkbox" checked={form.canRunCommands} onChange={(e) => setForm({ ...form, canRunCommands: e.target.checked })} /><span>允许运行命令</span></label>
            <button className="primary" type="submit">创建</button>
          </form>
        </section>
      )}
      <section className="card">
        <h3>用户列表</h3>
        <table className="table users-table">
          <thead><tr><th>设备名称</th><th>用户名</th><th>显示名称</th><th>角色</th><th>状态</th><th>运行命令</th><th>Agent 授权</th><th>操作</th></tr></thead>
          <tbody>
            {users.map((u) => (
              <tr key={`${u.deviceId || "local"}:${u.id}`}>
                <td data-label="设备">{u.deviceName || "本机"}{u.remote ? <span className="tag">远程</span> : null}</td>
                <td data-label="用户名">{u.username}{!u.remote && u.id === currentUser.id && <span className="tag">我</span>}</td>
                <td data-label="显示名称">{u.displayName}</td>
                <td data-label="角色">
                  <select value={u.role} onChange={(e) => void patchUser(u, { role: e.target.value })} disabled={!canManageUsers || (!u.remote && u.id === currentUser.id)}>
                    <option value="user">user</option><option value="admin">admin</option><option value="superadmin">superadmin</option>
                  </select>
                </td>
                <td data-label="状态">
                  <select value={u.status} onChange={(e) => void patchUser(u, { status: e.target.value })} disabled={!canManageUsers || (!u.remote && u.id === currentUser.id)}>
                    <option value="active">启用</option><option value="disabled">禁用</option>
                  </select>
                </td>
                <td data-label="运行命令">
                  <input
                    type="checkbox"
                    aria-label={`${u.username} 允许运行命令`}
                    title="允许通过 li 执行本地命令；仍受工作区与危险命令策略限制"
                    checked={u.role === "superadmin" || !!u.canRunCommands}
                    disabled={!canManageUsers || u.role === "superadmin"}
                    onChange={(e) => void patchUser(u, { canRunCommands: e.target.checked })}
                  />
                </td>
                <td data-label="Agent 授权">{(u.agentIds || []).length ? (u.agentIds || []).map((id) => <span className="tag" key={id}>{id}</span>) : <span className="muted">无</span>}</td>
                <td className="actions" data-label="操作">
                  {(canManageUsers || (u.role === "user" && !u.remote)) && <button className="small-btn" type="button" onClick={() => { setResetting(u); setResetPwd(""); setErr(""); setMsg(""); }}>重置密码</button>}
                  {(canManageUsers || u.role === "user") && <button className="small-btn" type="button" onClick={() => void openGrants(u)} disabled={grantBusy}>授权</button>}
                  {canManageUsers && <button className="danger small-btn" type="button" onClick={() => void deleteUser(u)} disabled={!u.remote && u.id === currentUser.id}>删除</button>}
                </td>
              </tr>
            ))}
            {!users.length && <tr><td colSpan={8} className="muted" data-label="">暂无用户</td></tr>}
          </tbody>
        </table>
      </section>
      {resetting && (
        <div className="modal-backdrop" onClick={() => { if (!resetBusy) setResetting(null); }}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>重置密码 · {resetting.username}{resetting.deviceName ? `（${resetting.deviceName}）` : ""}</h3>
            <form className="form" onSubmit={resetPassword}>
              <label>新密码（至少 8 位）<input type="password" autoComplete="new-password" value={resetPwd} onChange={(e) => setResetPwd(e.target.value)} minLength={8} required autoFocus /></label>
              <p className="muted small">重置后该用户现有登录会话将失效。</p>
              <div className="modal-actions">
                <button type="button" onClick={() => setResetting(null)} disabled={resetBusy}>取消</button>
                <button className="primary" type="submit" disabled={resetBusy || resetPwd.length < 8}>{resetBusy ? "重置中..." : "确认重置"}</button>
              </div>
            </form>
          </div>
        </div>
      )}
      {editingGrants && (
        <div className="modal-backdrop" onClick={() => setEditingGrants(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>分配 Agent 权限{editingGrants.deviceName ? ` · ${editingGrants.deviceName}` : ""}</h3>
            <div className="checkbox-list">
              {grantAgents.map((a) => (
                <label key={a.id} className="check-row">
                  <input type="checkbox" checked={grantDraft.includes(a.id)} onChange={(e) => setGrantDraft(e.target.checked ? [...grantDraft, a.id] : grantDraft.filter((x) => x !== a.id))} />
                  <span>{(a.alias || "").trim() || a.name} <code>{a.id}</code>{a.deviceName ? <span className="tag">{a.deviceName}</span> : null}</span>
                  <span className="muted small">{a.kind === "local" ? "本地" : "远程"} · {a.scope}{a.enabled ? "" : " · 已禁用"}</span>
                </label>
              ))}
              {!grantAgents.length && <p className="muted">还没有 Agent，请先在「智能体」中创建。</p>}
            </div>
            <div className="modal-actions">
              <button type="button" onClick={() => setEditingGrants(null)}>取消</button>
              <button className="primary" type="button" onClick={() => void saveGrants(editingGrants)}>保存授权</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function PluginsTab({ isSuperadmin }: { isSuperadmin: boolean }) {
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
          <thead><tr><th>插件</th><th>ID</th><th>类型</th><th>级别</th><th>依赖</th><th>启用</th><th></th></tr></thead>
          <tbody>
            {plugins.map((p) => (
              <tr key={p.id}>
                <td><b>{p.name}</b><div className="muted small">{p.description}</div></td>
                <td><code>{p.id}</code></td><td>{p.kind}</td><td>{p.scope || "system"}</td><td className="muted small">{p.requires.join(", ") || "-"}</td>
                <td><input type="checkbox" checked={p.enabled} disabled={!isSuperadmin && (p.scope || "system") === "system"} onChange={() => toggle(p)} /></td>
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
      onSaved(res.settings); setDraft(res.settings); setMsg("系统设置已保存");
    } catch (e) { setErr(errMessage(e)); }
  }
  async function saveSources() {
    setMsg(""); setErr("");
    try {
      const res = await api<{ settings: SystemSettings }>("/api/v1/admin/settings", { method: "PUT", body: JSON.stringify({ searchSources: draft.searchSources }) });
      onSaved(res.settings); setDraft(res.settings); setMsg("默认搜索源已保存");
    } catch (e) { setErr(errMessage(e)); }
  }
  return (
    <div className="stack">
      {err && <div className="banner error">{err}</div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>系统设置</h3>
        <form className="form grid2" onSubmit={save}>
          <label>项目名称（默认 Nexus）<input value={draft.siteName} onChange={(e) => setDraft({ ...draft, siteName: e.target.value })} placeholder="Nexus" /></label>
          <label>默认语言<input value={draft.defaultLocale} onChange={(e) => setDraft({ ...draft, defaultLocale: e.target.value })} /></label>
          <label className="check-row"><input type="checkbox" checked={draft.registrationEnabled} onChange={(e) => setDraft({ ...draft, registrationEnabled: e.target.checked })} />允许用户注册</label>
          <label className="check-row"><input type="checkbox" checked={draft.registrationRequiresApproval} onChange={(e) => setDraft({ ...draft, registrationRequiresApproval: e.target.checked })} />注册用户需管理员审核</label>
          <label className="check-row"><input type="checkbox" checked={draft.telemetryEnabled} onChange={(e) => setDraft({ ...draft, telemetryEnabled: e.target.checked })} />启用遥测</label>
          <div className="form-actions"><button className="primary" type="submit">保存系统设置</button></div>
        </form>
      </section>
      <section className="card">
        <h3>全局默认搜索源</h3>
        <p className="muted small">超级管理员全局设置，作用于所有设备与用户。发生冲突和差异时优先级从高到低为：用户设置 &gt; 系统管理员设置 &gt; 超级管理员全局设置。</p>
        <SearchSourcesEditor sources={draft.searchSources || []} onChange={(searchSources) => setDraft({ ...draft, searchSources })} />
        <div className="form-actions"><button className="primary" type="button" onClick={saveSources}>保存全局默认搜索源</button></div>
      </section>
      <SystemUpdatePanel />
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

function SettingsView({ user, isAdmin, system, preferences, search, onUserUpdated, onPreferences, onSearchUpdated, onSystemUpdated }: {
  user: User; isAdmin: boolean; system: SystemSettings; preferences: Preferences; search: SearchSettings;
  onUserUpdated: () => Promise<void>; onPreferences: (p: Preferences) => void; onSearchUpdated: (s: SearchSettings) => void; onSystemUpdated: (s: SystemSettings) => void;
}) {
  const isSuperadmin = user.role === "superadmin";
  const isManager = isSuperadmin || user.role === "admin";
  const [tab, setTab] = useState("general");
  const [users, setUsers] = useState<User[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const loadAdmin = useCallback(async () => {
    if (!isManager) return;
    try {
      const [u, a] = await Promise.all([
        api<{ users: User[] }>("/api/v1/users"),
        isSuperadmin ? api<{ agents: Agent[] }>("/api/v1/admin/agents") : api<{ agents: Agent[] }>("/api/v1/agents/manage"),
      ]);
      setUsers(u.users); setAgents(a.agents);
    } catch { /* ignore */ }
  }, [isManager, isSuperadmin]);
  useEffect(() => { void loadAdmin(); }, [loadAdmin]);
  const tabs = [
    { id: "general", label: "常规与个人" },
    ...(!isManager ? [{ id: "agents", label: "智能体" }] : []),
    { id: "friends", label: "好友与联系人" },
    { id: "providers", label: "大模型供应商" },
    { id: "tts", label: "语音模型" },
    { id: "skills", label: "技能" },
    { id: "mcp", label: "MCP 服务" },
    { id: "memory", label: "记忆" },
    ...(isManager ? [
      { id: "users", label: "用户与权限" },
      { id: "agents", label: "智能体" },
      { id: "plugins", label: "插件" },
    ] : []),
    ...(isSuperadmin ? [
      { id: "federation", label: "设备互联" },
      { id: "channels", label: "渠道（微信/QQ）" },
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
        {tab === "general" && <GeneralTab user={user} system={system} preferences={preferences} search={search} isAdmin={isSuperadmin} onUserUpdated={onUserUpdated} onPreferences={onPreferences} onSearchUpdated={onSearchUpdated} />}
        {tab === "agents" && <AgentsTab users={users} isAdmin={isManager} isSuperadmin={isSuperadmin} onChanged={async () => { if (isManager) await loadAdmin(); await onUserUpdated(); }} />}
        {tab === "friends" && <FriendsTab />}
        {tab === "providers" && <ProvidersTab role={user.role} />}
        {tab === "users" && isManager && <UsersTab currentUser={user} agents={agents} canManageUsers={isSuperadmin} onChanged={async () => { await loadAdmin(); await onUserUpdated(); }} />}
        {tab === "federation" && isSuperadmin && <FederationTab />}
        {tab === "tts" && <VoiceModelsTab isSuperadmin={isSuperadmin} />}
        {tab === "channels" && isSuperadmin && <ChannelsTab />}
        {tab === "skills" && <SkillsTab role={user.role} />}
        {tab === "mcp" && <McpTab role={user.role} />}
        {tab === "memory" && <MemoryTab role={user.role} />}
        {tab === "plugins" && isManager && <PluginsTab isSuperadmin={isSuperadmin} />}
        {tab === "system" && isSuperadmin && <SystemTab system={system} onSaved={onSystemUpdated} />}
        {tab === "audit" && isSuperadmin && <AuditTab />}
      </div>
    </div>
  );
}

export default function App() {
  const [loading, setLoading] = useState(true);
  const [setup, setSetup] = useState<SetupInfo>({ needsSetup: false, registrationEnabled: false, registrationRequiresApproval: false });
  const [user, setUser] = useState<User | null>(null);
  const [system, setSystem] = useState<SystemSettings>({ siteName: "Nexus", registrationEnabled: false, registrationRequiresApproval: false, defaultLocale: "zh-CN", telemetryEnabled: false, searchSources: [], searchResultCount: 20, webSearchEnabled: true });
  const [preferences, setPreferences] = useState<Preferences>({ theme: "system", locale: "zh-CN", ttsVoice: "zh-CN-XiaoxiaoNeural", ttsProvider: "auto", promptSuggestionsEnabled: true, promptSuggestionsCount: 1, webSearchEnabled: true, remoteTransferMaxBytes: DEFAULT_REMOTE_TRANSFER_BYTES, toolPriority: [...DEFAULT_TOOL_PRIORITY] });
  const [search, setSearch] = useState<SearchSettings>({ scope: "user", sources: [], resultCount: 20, webSearchEnabled: true, custom: false });
  const [view, setView] = useState("chat");
  const [availableAgents, setAvailableAgents] = useState<Agent[]>([]);
  const [runningActivity, setRunningActivity] = useState({ chat: false, group: false });
  const [error, setError] = useState("");
  const isAdmin = user?.role === "superadmin";

  const refreshAll = useCallback(async () => {
    setError("");
    try {
      const setupInfo = await api<SetupInfo>("/api/v1/auth/setup");
      setSetup(setupInfo);
      try {
        const pub = await api<{ settings: SystemSettings }>("/api/v1/settings/public");
        if (pub?.settings) setSystem((cur) => ({ ...cur, ...pub.settings }));
      } catch { /* ignore */ }
      try {
        const me = await api<{ user: User; isAdmin: boolean }>("/api/v1/auth/me");
        setUser(me.user);
        const s = await api<{ system: SystemSettings; preferences: Preferences; search?: SearchSettings }>("/api/v1/settings");
        setSystem(s.system); setPreferences(s.preferences);
        setSearch(s.search ?? {
          scope: me.user.role === "superadmin" ? "global" : me.user.role === "admin" ? "device" : "user",
          sources: s.preferences.searchSources ?? s.system.searchSources ?? [],
          resultCount: s.preferences.searchResultCount ?? 20,
          webSearchEnabled: s.preferences.webSearchEnabled ?? true,
          custom: !!s.preferences.searchSources,
          fieldSources: { sources: "user", resultCount: "user", webSearchEnabled: "user" },
        });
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
    if (!user) {
      setRunningActivity({ chat: false, group: false });
      return;
    }
    let cancelled = false;
    const check = async () => {
      try {
        const [chatRes, groupRes] = await Promise.all([
          api<{ sessions: Array<{ running?: boolean }> }>("/api/v1/chat/sessions").catch(() => ({ sessions: [] })),
          api<{ groups: Array<{ running?: boolean }> }>("/api/v1/groups").catch(() => ({ groups: [] })),
        ]);
        if (cancelled) return;
        setRunningActivity({
          chat: (chatRes.sessions || []).some((s) => !!s.running),
          group: (groupRes.groups || []).some((g) => !!g.running),
        });
      } catch { /* ignore polling errors */ }
    };
    void check();
    const timer = window.setInterval(check, 1500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [user?.id]);
  useEffect(() => {
    document.documentElement.dataset.theme = preferences.theme;
  }, [preferences.theme]);

  const title = useMemo(() => system.siteName || "Nexus", [system.siteName]);
  useEffect(() => { document.title = title; }, [title]);

  async function logout() {
    try { await api("/api/v1/auth/logout", { method: "POST" }); } catch { /* ignore */ }
    setUser(null);
  }

  const shareToken = window.location.pathname.startsWith("/share/chat/")
    ? decodeURIComponent(window.location.pathname.slice("/share/chat/".length).split("/")[0] || "")
    : "";
  if (shareToken) return <PublicShare token={shareToken} />;
  if (loading) return <div className="center-page">加载中…</div>;
  if (error && !user) return <div className="center-page"><div className="banner error">{error}</div><button onClick={() => refreshAll()}>重试</button></div>;
  if (!user) return <LoginPage setup={setup} siteName={title} onAuthed={refreshAll} />;

  return (
    <div className="app">
      <GroupInvitations key={user.id} userId={user.id} />
      <header className="topbar">
        <div className="brand-row small">
          <div className="logo">N</div>
          <div><b>{title}</b><div className="muted small">Cordis Gateway</div></div>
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
            { id: "chat", label: "聊天", icon: "💬" },
            { id: "files", label: "文件", icon: "📁" },
            { id: "group", label: "群聊", icon: "👥" },
            { id: "settings", label: "设置", icon: "⚙️" },
          ].map((item) => (
            <button key={item.id} type="button" className={view === item.id ? "active" : ""} onClick={() => setView(item.id)}>
              <span className="nav-label">
                <span className={`nav-icon${(item.id === "chat" && runningActivity.chat) || (item.id === "group" && runningActivity.group) ? " nav-icon-running" : ""}`} aria-hidden="true">{item.icon}</span>
                <span>{item.label}</span>
              </span>
            </button>
          ))}
        </aside>
        <main className="main">
          {view === "chat" && <ChatView agents={availableAgents} preferences={preferences} />}
          {view === "files" && <FilesView user={user} />}
          {view === "settings" && (
            <SettingsView
              user={user} isAdmin={!!isAdmin} system={system} preferences={preferences} search={search}
              onUserUpdated={refreshAll}
              onPreferences={setPreferences}
              onSearchUpdated={setSearch}
              onSystemUpdated={(next) => {
                setSystem(next);
                if (user?.role === "superadmin") {
                  setSearch((cur) => ({
                    ...cur,
                    sources: next.searchSources ?? cur.sources,
                    resultCount: next.searchResultCount ?? cur.resultCount,
                    webSearchEnabled: next.webSearchEnabled ?? cur.webSearchEnabled,
                  }));
                }
              }}
            />
          )}
          {view === "group" && <GroupView agents={availableAgents} currentUserId={user.id} isAdmin={!!isAdmin} />}
        </main>
      </div>
    </div>
  );
}
