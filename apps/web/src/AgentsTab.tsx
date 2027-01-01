import { useCallback, useEffect, useState, Fragment } from "react";
import { ApiError, api } from "./api";
import LlmModelSelect, { splitLlmValue } from "./LlmModelSelect";
import LearningCenter from './LearningCenter';

type Agent = {
  id: string;
  name: string;
  description: string;
  kind: "local" | "remote";
  scope: "system" | "user";
  ownerUserId?: string | null;
  enabled: boolean;
  own?: boolean;
  canEdit?: boolean;
  canDelete?: boolean;
  config?: Record<string, unknown>;
  alias?: string;
  deviceId?: string;
  deviceName?: string;
  remoteAgentId?: string;
  settings?: { alias?: string; llmProviderId: string; llmModel: string; customInstruction: string; updatedAt: string | null };
  defaults?: { llmProviderId: string; llmModel: string };
};
type User = { id: string; username: string; displayName: string };

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

export default function AgentsTab({ users, onChanged, isAdmin, isSuperadmin = isAdmin }: { users: User[]; onChanged: () => Promise<void>; isAdmin: boolean; isSuperadmin?: boolean }) {
  const emptyForm = { name: "", description: "", kind: "local", scope: "system", ownerUserId: "", config: "{}", llm: "", remoteFriendId: "", remoteAgentId: "" };
  const [agents, setAgents] = useState<Agent[]>([]);
  const [providers, setProviders] = useState<any[]>([]);
  const [friends, setFriends] = useState<any[]>([]);
  const [devices, setDevices] = useState<any[]>([]);
  const [selectedDevice, setSelectedDevice] = useState("local");
  const [remoteAgents, setRemoteAgents] = useState<any[]>([]);
  const [remoteProviders, setRemoteProviders] = useState<any[]>([]);
  const [remoteForm, setRemoteForm] = useState({ name: "", description: "", config: "{}", llm: "" });
  const [remoteAliasDrafts, setRemoteAliasDrafts] = useState<Record<string, string>>({});
  const [remoteBusy, setRemoteBusy] = useState("");
  const [friendAgents, setFriendAgents] = useState<any[]>([]);
  const [loadingFriendAgents, setLoadingFriendAgents] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [aliasDrafts, setAliasDrafts] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState("");
  const [reviewId,setReviewId]=useState('');
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState(""); const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    try {
      const [a, p, f, d] = await Promise.all([
        api<{ agents: Agent[] }>("/api/v1/agents/manage"),
        api<{ providers: any[] }>("/api/v1/providers"),
        api<{ friends: any[] }>("/api/v1/friends").catch(() => ({ friends: [] })),
        api<{ devices: any[] }>("/api/v1/federation/devices").catch(() => ({ devices: [] })),
      ]);
      const list = a.agents || [];
      setAgents(list);
      setProviders(p.providers || []);
      setFriends(f.friends || []);
      setDevices(d.devices || []);
      setDrafts(Object.fromEntries(list.map((ag) => [ag.id, ag.settings?.customInstruction || ""])));
      setAliasDrafts(Object.fromEntries(list.map((ag) => [ag.id, ag.settings?.alias || ""])));
    } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const loadRemote = useCallback(async () => {
    if (!isSuperadmin || selectedDevice === "local") { setRemoteAgents([]); setRemoteProviders([]); return; }
    setRemoteBusy("load"); setErr("");
    try {
      const [a, p] = await Promise.all([
        api<{ agents: any[] }>(`/api/v1/federation/devices/${encodeURIComponent(selectedDevice)}/agents`),
        api<{ providers: any[] }>(`/api/v1/federation/devices/${encodeURIComponent(selectedDevice)}/providers`).catch(() => ({ providers: [] })),
      ]);
      const list = a.agents || [];
      setRemoteAgents(list);
      setRemoteProviders(p.providers || []);
      setRemoteAliasDrafts((cur) => {
        const next = { ...cur };
        for (const ra of list) {
          const pid = `federation:${selectedDevice}:${ra.id}`;
          const localProxy = agents.find((x) => x.id === pid);
          next[pid] = localProxy?.settings?.alias || "";
        }
        return next;
      });
    } catch (e) { setErr(errMessage(e)); } finally { setRemoteBusy(""); }
  }, [isSuperadmin, selectedDevice, agents]);
  useEffect(() => { void loadRemote(); }, [loadRemote]);

  async function createRemoteAgent(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg(""); setRemoteBusy("create");
    try {
      let config: unknown = {};
      try { config = JSON.parse(remoteForm.config || "{}"); } catch { throw new Error("config 不是有效 JSON"); }
      if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("config 必须是 JSON 对象");
      const nextConfig: Record<string, unknown> = { ...(config as Record<string, unknown>) };
      const llm = splitLlmValue(remoteForm.llm);
      if (llm) { nextConfig.llmProviderId = llm.llmProviderId; nextConfig.llmModel = llm.llmModel; }
      await api(`/api/v1/federation/devices/${encodeURIComponent(selectedDevice)}/agents`, { method: "POST", body: JSON.stringify({ name: remoteForm.name, description: remoteForm.description, kind: "local", scope: "system", config: nextConfig, enabled: true }) });
      setRemoteForm({ name: "", description: "", config: "{}", llm: "" });
      setMsg("远程设备智能体已创建"); await load(); await loadRemote();
    } catch (e) { setErr(errMessage(e)); } finally { setRemoteBusy(""); }
  }
  async function patchRemoteAgent(agentId: string, body: Record<string, unknown>, okMsg?: string) {
    setErr(""); setMsg(""); setRemoteBusy(agentId);
    try {
      await api(`/api/v1/federation/devices/${encodeURIComponent(selectedDevice)}/agents/${encodeURIComponent(agentId)}`, { method: "PATCH", body: JSON.stringify(body) });
      if (okMsg) setMsg(okMsg);
      await load(); await loadRemote();
    } catch (e) { setErr(errMessage(e)); } finally { setRemoteBusy(""); }
  }
  async function deleteRemoteAgent(agentId: string, name: string) {
    if (!confirm(`删除远程设备智能体 ${name}？`)) return;
    setErr(""); setMsg(""); setRemoteBusy(agentId);
    try {
      await api(`/api/v1/federation/devices/${encodeURIComponent(selectedDevice)}/agents/${encodeURIComponent(agentId)}`, { method: "DELETE" });
      setMsg("远程设备智能体已删除"); await load(); await loadRemote();
    } catch (e) { setErr(errMessage(e)); } finally { setRemoteBusy(""); }
  }
  async function editRemoteAgent(ra: any) {
    const name = prompt("智能体名称", ra.name || "");
    if (name === null) return;
    const description = prompt("智能体描述", ra.description || "");
    if (description === null) return;
    const configText = prompt("配置 JSON", JSON.stringify(ra.config || {}));
    if (configText === null) return;
    let config: unknown;
    try { config = JSON.parse(configText || "{}"); } catch { setErr("config 不是有效 JSON"); return; }
    if (!config || typeof config !== "object" || Array.isArray(config)) { setErr("config 必须是 JSON 对象"); return; }
    await patchRemoteAgent(ra.id, { name, description, config }, "远程设备智能体已更新");
  }
  async function saveRemoteAlias(ra: any) {
    const pid = `federation:${selectedDevice}:${ra.id}`;
    const alias = (remoteAliasDrafts[pid] || "").trim();
    setErr(""); setMsg("");
    try {
      await api(`/api/v1/agents/settings/${encodeURIComponent(pid)}`, { method: "PUT", body: JSON.stringify({ alias }) });
      setMsg(alias ? `已为远程智能体设置别名「${alias}」` : "已清除远程智能体别名");
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }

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
        const friend = friends.find((f) => f.id === form.remoteFriendId);
        if (friend?.remote && friend.deviceId) {
          const remoteUserId = friend.userId || String(friend.id).split(":").pop();
          nextConfig = { remoteDeviceId: friend.deviceId, remoteUserId, remoteAgentId: form.remoteAgentId };
        } else {
          nextConfig = { remoteUserId: form.remoteFriendId, remoteAgentId: form.remoteAgentId };
        }
      } else {
        let config: unknown = {};
        try { config = JSON.parse(form.config || "{}"); } catch { throw new Error("config 不是有效 JSON"); }
        if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("config 必须是 JSON 对象");
        nextConfig = { ...(config as Record<string, unknown>) };
        const llm = splitLlmValue(form.llm);
        if (llm) { nextConfig.llmProviderId = llm.llmProviderId; nextConfig.llmModel = llm.llmModel; }
      }
      const payload: Record<string, unknown> = { name: form.name, description: form.description, kind: form.kind, config: nextConfig };
      if (isAdmin) {
        payload.scope = form.scope;
        if (form.scope === "user") payload.ownerUserId = form.ownerUserId;
      }
      await api("/api/v1/agents/manage", { method: "POST", body: JSON.stringify(payload) });
      setForm(emptyForm);
      setFriendAgents([]);
      setMsg(form.kind === "remote" ? "远程 Agent 已创建，可在单聊和群聊中使用" : "Agent 已创建");
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }

  async function toggle(a: Agent) {
    setErr(""); setMsg("");
    try {
      await api(`/api/v1/agents/manage/${a.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !a.enabled }) });
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }

  async function remove(a: Agent) {
    if (!confirm(`删除 Agent ${a.name}？`)) return;
    setErr(""); setMsg("");
    try {
      await api(`/api/v1/agents/manage/${a.id}`, { method: "DELETE" });
      setMsg("Agent 已删除");
      if (expanded === a.id) setExpanded("");
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }

  async function setAgentLlm(a: Agent, value: string) {
    setErr(""); setMsg("");
    const nextConfig: Record<string, unknown> = { ...(a.config || {}) };
    const llm = splitLlmValue(value);
    if (llm) { nextConfig.llmProviderId = llm.llmProviderId; nextConfig.llmModel = llm.llmModel; }
    else { delete nextConfig.llmProviderId; delete nextConfig.llmModel; }
    try {
      await api(`/api/v1/agents/manage/${a.id}`, { method: "PATCH", body: JSON.stringify({ config: nextConfig }) });
      setMsg(value ? `已为 ${a.name} 设置默认大模型` : `已清除 ${a.name} 的默认大模型设置`);
      await load(); await onChanged();
    } catch (e) { setErr(errMessage(e)); }
  }

  async function setPersonalModel(a: Agent, value: string) {
    setErr(""); setMsg("");
    const parsed = splitLlmValue(value);
    try {
      await api(`/api/v1/agents/settings/${a.id}`, {
        method: "PUT",
        body: JSON.stringify({
          llmProviderId: parsed?.llmProviderId || "",
          llmModel: parsed?.llmModel || "",
          customInstruction: a.settings?.customInstruction || "",
        }),
      });
      setMsg(value ? `已为 ${a.name} 设置个人默认模型（仅对你生效）` : `已清除 ${a.name} 的个人模型覆盖`);
      await load();
    } catch (e) { setErr(errMessage(e)); }
  }

  async function discover() {
    setErr(""); setMsg(""); setBusy("__discover");
    try {
      const res = await api<{ discovered: string[] }>("/api/v1/admin/agents/discover", { method: "POST" });
      const added = res.discovered || [];
      setMsg(added.length ? `已发现并添加本机智能体：${added.join("、")}` : "已扫描本机，未发现新安装的智能体");
      await load();
      await onChanged();
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(""); }
  }

  async function saveAlias(a: Agent, raw?: string) {
    setErr(""); setMsg("");
    const alias = (raw ?? aliasDrafts[a.id] ?? "").trim();
    setAliasDrafts((cur) => ({ ...cur, [a.id]: alias }));
    if (alias === (a.settings?.alias || "").trim()) return;
    setBusy(a.id);
    try {
      await api(`/api/v1/agents/settings/${a.id}`, { method: "PUT", body: JSON.stringify({ alias }) });
      setMsg(alias ? `已为「${a.name}」设置别名「${alias}」（仅对你生效）` : `已清除「${a.name}」的别名`);
      await load();
      await onChanged();
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(""); }
  }

  async function saveInstruction(a: Agent, reset = false) {
    setErr(""); setMsg(""); setBusy(a.id);
    try {
      const body = reset
        ? { llmProviderId: "", llmModel: "", customInstruction: "" }
        : { llmProviderId: a.settings?.llmProviderId || "", llmModel: a.settings?.llmModel || "", customInstruction: drafts[a.id] || "" };
      await api(`/api/v1/agents/settings/${a.id}`, { method: "PUT", body: JSON.stringify(body) });
      setMsg(reset ? `已重置「${a.name}」的个人设置` : `已保存「${a.name}」的个人设置（仅对你生效）`);
      await load();
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(""); }
  }

  const llmValue = (a: Agent) => {
    if (isAdmin || a.own) {
      return a.config?.llmProviderId && a.config?.llmModel ? `${String(a.config.llmProviderId)}::${String(a.config.llmModel)}` : "";
    }
    return a.settings?.llmProviderId && a.settings?.llmModel ? `${a.settings.llmProviderId}::${a.settings.llmModel}` : "";
  };
  const isFriendRemote = (a: Agent) => a.kind === "remote" && typeof a.config?.remoteAgentId === "string" && !!a.config.remoteAgentId;
  const remoteInfo = (a: Agent) => {
    const friendId = typeof a.config?.remoteUserId === "string" ? a.config.remoteUserId : "";
    const friend = friends.find((f) => f.id === friendId) || users.find((u) => u.id === friendId);
    return `${friend ? `${friend.displayName || friend.username} / ` : ""}${String(a.config?.remoteAgentId || "")}`;
  };

  const localAgents = isSuperadmin ? agents.filter((a) => !a.deviceId) : agents;
  const deviceSelector = isSuperadmin ? (
    <section className="card">
      <label className="form-label">选择设备（先选设备，再管理该设备的智能体）
        <select value={selectedDevice} onChange={(e) => setSelectedDevice(e.target.value)}>
          <option value="local">本机</option>
          {devices.map((d) => <option key={d.id} value={d.id}>{d.name || d.id}{d.online ? "" : "（离线）"}</option>)}
        </select>
      </label>
    </section>
  ) : null;

  if (isSuperadmin && selectedDevice !== "local") {
    const dev = devices.find((d) => d.id === selectedDevice);
    return (
      <div className="stack">
        {err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
        {msg && <div className="banner ok">{msg}</div>}
        {deviceSelector}
        <section className="card">
          <div className="card-head">
            <h3>设备智能体：{dev?.name || selectedDevice}</h3>
            <span className="muted small">{dev?.online ? "在线" : "离线"} · <code>{selectedDevice}</code></span>
          </div>
          <form className="form grid2" onSubmit={createRemoteAgent}>
            <label>名称<input value={remoteForm.name} onChange={(e) => setRemoteForm({ ...remoteForm, name: e.target.value })} required /></label>
            <label>描述<input value={remoteForm.description} onChange={(e) => setRemoteForm({ ...remoteForm, description: e.target.value })} /></label>
            <label>默认大模型
              <LlmModelSelect value={remoteForm.llm} onChange={(llm) => setRemoteForm({ ...remoteForm, llm })} providers={remoteProviders} />
            </label>
            <label>配置 JSON<textarea rows={2} value={remoteForm.config} onChange={(e) => setRemoteForm({ ...remoteForm, config: e.target.value })} /></label>
            <div className="form-actions"><button className="primary" type="submit" disabled={remoteBusy === "create" || !dev?.online}>{remoteBusy === "create" ? "创建中…" : "在该设备创建 Agent"}</button></div>
          </form>
        </section>
        <section className="card">
          <div className="card-head"><h3>远程 Agent 列表</h3><button type="button" onClick={() => void loadRemote()} disabled={remoteBusy === "load"}>{remoteBusy === "load" ? "刷新中…" : "刷新"}</button></div>
          <table className="table agents-table">
            <thead><tr><th>ID</th><th>名称</th><th>别名</th><th>类型</th><th>启用</th><th>默认大模型</th><th>配置</th><th>操作</th></tr></thead>
            <tbody>
              {remoteAgents.map((ra) => {
                const pid = `federation:${selectedDevice}:${ra.id}`;
                const llmVal = ra.config?.llmProviderId && ra.config?.llmModel ? `${ra.config.llmProviderId}::${ra.config.llmModel}` : "";
                return (
                  <tr key={ra.id}>
                    <td data-label="ID"><code>{ra.id}</code></td>
                    <td data-label="名称">{ra.name}<div className="muted small">{ra.description}</div></td>
                    <td data-label="别名">
                      <input
                        className="agent-alias-input"
                        maxLength={60}
                        value={remoteAliasDrafts[pid] || ""}
                        onChange={(e) => setRemoteAliasDrafts((cur) => ({ ...cur, [pid]: e.target.value }))}
                        onBlur={() => void saveRemoteAlias(ra)}
                        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }}
                        placeholder="设置别名"
                        aria-label={`${ra.name} 的别名`}
                      />
                    </td>
                    <td data-label="类型">{ra.kind === "local" ? "本地" : "远程"}</td>
                    <td data-label="启用"><input type="checkbox" checked={!!ra.enabled} disabled={remoteBusy === ra.id} onChange={() => void patchRemoteAgent(ra.id, { enabled: !ra.enabled }, ra.enabled ? "已禁用远程智能体" : "已启用远程智能体")} /></td>
                    <td data-label="默认大模型">
                      <LlmModelSelect value={llmVal} onChange={(v) => {
                        const next: Record<string, unknown> = { ...(ra.config || {}) };
                        const parsed = splitLlmValue(v);
                        if (parsed) { next.llmProviderId = parsed.llmProviderId; next.llmModel = parsed.llmModel; }
                        else { delete next.llmProviderId; delete next.llmModel; }
                        void patchRemoteAgent(ra.id, { config: next }, "已更新远程智能体默认大模型");
                      }} providers={remoteProviders} />
                    </td>
                    <td data-label="配置"><code className="ellipsis">{JSON.stringify(ra.config || {})}</code></td>
                    <td data-label="操作" className="actions">
                      <button className="small-btn" type="button" onClick={() => void editRemoteAgent(ra)} disabled={remoteBusy === ra.id}>编辑</button>
                      <button className="danger small-btn" type="button" onClick={() => void deleteRemoteAgent(ra.id, ra.name)} disabled={remoteBusy === ra.id}>删除</button>
                    </td>
                  </tr>
                );
              })}
              {!remoteAgents.length && <tr><td colSpan={8} className="muted">该设备暂无 Agent 或当前离线。</td></tr>}
            </tbody>
          </table>
        </section>
      </div>
    );
  }

  return (
    <div className="stack">
      {err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
      {msg && <div className="banner ok">{msg}</div>}
      {deviceSelector}
      <section className="card">
        <h3>新增 Agent（本地 / 远程）</h3>
        <form className="form grid2" onSubmit={createAgent}>
          <label>名称<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
          <label>描述<input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
          <label>类型<select value={form.kind} onChange={(e) => handleKindChange(e.target.value)}><option value="local">本地</option><option value="remote">远程</option></select></label>
          {isAdmin ? (
            <label>范围<select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}><option value="system">系统级</option><option value="user">用户级</option></select></label>
          ) : (
            <label>范围<select value="user" disabled><option value="user">个人（仅自己）</option></select></label>
          )}
          {isAdmin && form.scope === "user" && (
            <label>所属用户<select value={form.ownerUserId} onChange={(e) => setForm({ ...form, ownerUserId: e.target.value })} required>
              <option value="">选择用户</option>{users.map((u) => <option key={u.id} value={u.id}>{u.username} ({u.displayName})</option>)}
            </select></label>
          )}
          {form.kind === "remote" && (
            <>
              <label>好友名称
                <select value={form.remoteFriendId} onChange={(e) => void handleFriendChange(e.target.value)} required>
                  <option value="">选择好友</option>
                  {friends.map((f) => <option key={f.id} value={f.id}>{f.displayName || f.username} (@{f.username}){f.remote ? ` · ${f.deviceName || f.deviceId}` : ""}</option>)}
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
        <div className="card-head">
          <h3>Agent 列表</h3>
          {isSuperadmin && <button type="button" onClick={() => void discover()} disabled={busy === "__discover"}>{busy === "__discover" ? "扫描中…" : "扫描本机智能体"}</button>}
        </div>
        <p className="muted small">{isAdmin ? "「别名」列可为每个 Agent 设置仅对自己生效的显示名称，保存后单聊、群聊、@ 提及等处都会优先显示别名；「默认大模型」可为每个 Agent 选择系统或个人的 LLM 供应商及模型，单聊和群聊都会使用该设置；远程 Agent 则跟随所选好友的智能体。系统会自动发现本机已安装的常见智能体 CLI（如 Pi、Aider、Claude Code、Codex、Gemini、OpenCode、CodeBuddy 等），新安装后会自动加入列表。" : "自己添加的智能体可修改默认大模型、启停和删除；「别名」列可设置仅对自己生效的显示名称，保存后单聊、群聊、@ 提及等处都会优先显示别名。管理员共享的智能体可通过默认模型下拉框或「个人设置」配置仅对自己生效的覆盖。"}</p>
        <table className="table agents-table">
          <thead><tr><th>ID</th><th>名称</th><th>别名</th><th>类型</th><th>范围</th><th>默认大模型 / 远程来源</th><th>启用</th><th>配置</th><th>操作</th></tr></thead>
          <tbody>
            {localAgents.map((a) => {
              const editable = isAdmin || !!a.canEdit || !!a.own;
              const canDelete = isAdmin || !!a.canDelete || !!a.own;
              const isOpen = expanded === a.id;
              return (
                <Fragment key={a.id}>
                  <tr>
                    <td data-label="ID"><code>{a.id}</code></td><td data-label="名称">{a.name}<div className="muted small">{a.description}</div></td>
                    <td data-label="别名">
                      <input
                        className="agent-alias-input"
                        maxLength={60}
                        value={aliasDrafts[a.id] || ""}
                        onChange={(e) => setAliasDrafts((cur) => ({ ...cur, [a.id]: e.target.value }))}
                        onBlur={() => void saveAlias(a)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); }
                        }}
                        disabled={busy === a.id}
                        placeholder={busy === a.id ? "保存中…" : "设置别名"}
                        aria-label={`${a.name} 的别名`}
                        title="仅对自己生效；留空恢复原名称"
                      />
                    </td>
                    <td data-label="类型">{a.kind === "local" ? "本地" : "远程"}</td>
                    <td data-label="范围">{a.scope === "system" ? "system" : `user${a.ownerUserId ? ` · ${a.ownerUserId}` : ""}`}</td>
                    <td data-label="默认大模型 / 远程来源">{isFriendRemote(a) ? <span className="muted small">远程调用：{remoteInfo(a)}</span> : <LlmModelSelect value={llmValue(a)} onChange={(v) => { if (isAdmin || a.own) void setAgentLlm(a, v); else void setPersonalModel(a, v); }} providers={providers} placeholder={isAdmin || a.own ? undefined : "跟随默认配置（不覆盖）"} />}</td>
                    <td data-label="启用">{editable ? <input type="checkbox" checked={a.enabled} onChange={() => void toggle(a)} /> : <input type="checkbox" checked={a.enabled} disabled title="共享智能体由管理员启停" />}</td>
                    <td data-label="配置">{editable && a.config ? <code className="ellipsis">{JSON.stringify(a.config)}</code> : <span className="muted small">管理员配置</span>}</td>
                    <td className="actions" data-label="操作">
                      {!isAdmin && <button className="small-btn" type="button" onClick={() => setExpanded(isOpen ? "" : a.id)}>{isOpen ? "收起" : "个人设置"}</button>}
                      {a.enabled&&<button type="button" className="small-btn" aria-expanded={reviewId===a.id} onClick={()=>setReviewId(reviewId===a.id?'':a.id)}>学习中心</button>}
                      {canDelete && <button className="danger small-btn" onClick={() => void remove(a)} type="button">删除</button>}
                    </td>
                  </tr>
                  {reviewId===a.id&&<tr className="agent-settings-row"><td colSpan={9}><LearningCenter key={a.id} id={a.id} providers={providers} onPublish={load}/></td></tr>}
                  {isOpen && !isAdmin && (
                    <tr className="agent-settings-row">
                      <td colSpan={9}>
                        <div className="agent-personal-panel">
                          <p className="muted small">{a.own ? "默认大模型可在上表直接修改；下方自定义指令仅对你自己生效。" : "默认大模型可在上表选择个人覆盖（仅对自己生效）；下方自定义指令同样仅对你生效。"}</p>
                          <label className="form-label">自定义指令（仅自己）
                            <textarea
                              rows={2}
                              maxLength={2000}
                              value={drafts[a.id] || ""}
                              onChange={(e) => setDrafts((cur) => ({ ...cur, [a.id]: e.target.value }))}
                              placeholder="例如：回答尽量简洁并使用中文；会附加到此智能体的系统提示或对话上下文中"
                            />
                          </label>
                          <div className="actions" style={{ marginTop: 6 }}>
                            <button type="button" onClick={() => void saveInstruction(a, true)} disabled={busy === a.id}>重置个人设置</button>
                            <button className="primary" type="button" onClick={() => void saveInstruction(a)} disabled={busy === a.id}>{busy === a.id ? "保存中…" : "保存个人设置"}</button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {!localAgents.length && <tr><td colSpan={9} className="muted" data-label="">暂无 Agent</td></tr>}
          </tbody>
        </table>
      </section>
    </div>
  );
}
