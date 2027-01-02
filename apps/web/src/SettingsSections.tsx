import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "./api";

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

export function FriendsTab() {
  const [data, setData] = useState<any>({ friends: [], incoming: [], outgoing: [], invites: [] });
  const [contacts, setContacts] = useState<any[]>([]);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<any[]>([]);
  const [devices, setDevices] = useState<any[]>([]);
  const [remoteDevice, setRemoteDevice] = useState("");
  const [remoteQ, setRemoteQ] = useState("");
  const [remoteResults, setRemoteResults] = useState<any[]>([]);
  const [remoteInvite, setRemoteInvite] = useState("");
  const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const load = useCallback(async () => {
    try {
      const [f, c, d] = await Promise.all([
        api<any>("/api/v1/friends"),
        api<any>("/api/v1/channel-contacts"),
        api<any>("/api/v1/federation/devices").catch(() => ({ devices: [] })),
      ]);
      setData(f); setContacts(c.contacts || []); setDevices(d.devices || []);
    } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function search(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    try { setResults((await api<any>(`/api/v1/friends/search?q=${encodeURIComponent(q)}`)).users || []); } catch (e) { setErr(errMessage(e)); }
  }
  async function addFriend(username: string) {
    setErr(""); setMsg("");
    try { await api("/api/v1/friends/requests", { method: "POST", body: JSON.stringify({ username }) }); setMsg("好友申请已发送"); await load(); }
    catch (e) { setErr(errMessage(e)); }
  }
  async function respond(id: string, accept: boolean) {
    try {
      const req = [...(data.incoming || [])].find((r: any) => r.id === id);
      const path = req?.remote ? `/api/v1/friends/remote/requests/${encodeURIComponent(id)}/respond` : `/api/v1/friends/requests/${id}/respond`;
      await api(path, { method: "POST", body: JSON.stringify({ accept }) }); await load();
    }
    catch (e) { setErr(errMessage(e)); }
  }
  async function removeFriend(userId: string, name: string) {
    if (!confirm(`删除好友 ${name}？`)) return;
    try { await api(`/api/v1/friends/${encodeURIComponent(userId)}`, { method: "DELETE" }); await load(); } catch (e) { setErr(errMessage(e)); }
  }
  async function searchRemote(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    if (!remoteDevice) { setErr("请先选择已连接设备"); return; }
    try { setRemoteResults((await api<any>(`/api/v1/friends/remote/search?deviceId=${encodeURIComponent(remoteDevice)}&q=${encodeURIComponent(remoteQ)}`)).users || []); }
    catch (e) { setErr(errMessage(e)); }
  }
  async function addRemoteFriend(u: any) {
    setErr(""); setMsg("");
    try {
      await api("/api/v1/friends/remote/requests", { method: "POST", body: JSON.stringify({ deviceId: remoteDevice, userId: u.id, username: u.username, displayName: u.displayName }) });
      setMsg("跨设备好友申请已发送"); await load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function createRemoteInvite() {
    setErr(""); setMsg("");
    try {
      const res = await api<any>("/api/v1/friends/remote/invites", { method: "POST", body: JSON.stringify({}) });
      setRemoteInvite(res.invite?.invite || "");
      setMsg(`跨设备好友邀请串：${res.invite?.invite || res.invite?.code}`);
      await load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function acceptRemoteInvite() {
    const input = prompt("粘贴对方的跨设备好友邀请串");
    if (!input) return;
    setErr(""); setMsg("");
    try { await api("/api/v1/friends/remote/invites/accept", { method: "POST", body: JSON.stringify({ invite: input.trim() }) }); setMsg("已通过邀请串添加跨设备好友"); await load(); }
    catch (e) { setErr(errMessage(e)); }
  }
  async function createInvite() {
    try { const res = await api<any>("/api/v1/friends/invites", { method: "POST", body: JSON.stringify({}) }); setMsg(`邀请码：${res.invite.code}`); await load(); }
    catch (e) { setErr(errMessage(e)); }
  }
  async function acceptInvite() {
    const code = prompt("输入邀请码");
    if (!code) return;
    try { await api(`/api/v1/friends/invites/${encodeURIComponent(code.trim())}/accept`, { method: "POST" }); setMsg("已通过邀请码添加好友"); await load(); }
    catch (e) { setErr(errMessage(e)); }
  }
  return (
    <div className="stack">
      {err && <div className="banner error">{err}</div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>添加好友</h3>
        <form className="inline-form wrap" onSubmit={search}>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索用户名或显示名称" />
          <button className="primary" type="submit">搜索</button>
        </form>
        {results.length > 0 && (
          <table className="table"><tbody>
            {results.map((u) => <tr key={u.id}><td>{u.displayName} <span className="muted small">@{u.username}</span></td><td>{u.friend ? <span className="tag">已是好友</span> : <button className="small-btn" type="button" onClick={() => addFriend(u.username)}>加好友</button>}</td></tr>)}
          </tbody></table>
        )}
      </section>
      <section className="card">
        <h3>跨设备添加好友</h3>
        <div className="inline-form wrap">
          <select value={remoteDevice} onChange={(e) => setRemoteDevice(e.target.value)}>
            <option value="">选择已连接设备</option>
            {devices.map((d) => <option key={d.id} value={d.id}>{d.name || d.id}{d.online ? "" : "（离线）"}</option>)}
          </select>
          <button type="button" onClick={createRemoteInvite}>生成跨设备邀请串</button>
          <button type="button" onClick={acceptRemoteInvite}>使用跨设备邀请串</button>
        </div>
        <form className="inline-form wrap" onSubmit={searchRemote}>
          <input value={remoteQ} onChange={(e) => setRemoteQ(e.target.value)} placeholder="在该设备搜索用户名或显示名称" />
          <button className="primary" type="submit">跨设备搜索</button>
        </form>
        {remoteInvite && <div className="banner ok">邀请串：<code>{remoteInvite}</code></div>}
        {remoteResults.length > 0 && (
          <table className="table"><tbody>
            {remoteResults.map((u: any) => (
              <tr key={`${u.deviceId}:${u.id}`}>
                <td>{u.displayName} <span className="muted small">@{u.username}</span> <span className="tag">{u.deviceName || u.deviceId}</span></td>
                <td>{u.friend ? <span className="tag">已是好友</span> : <button className="small-btn" type="button" onClick={() => void addRemoteFriend(u)}>加好友</button>}</td>
              </tr>
            ))}
          </tbody></table>
        )}
        {(data.incoming || []).some((r: any) => r.remote) && (
          <div style={{ marginTop: 8 }}>
            <h4>跨设备好友申请</h4>
            <table className="table"><tbody>
              {data.incoming.filter((r: any) => r.remote).map((r: any) => (
                <tr key={r.id}><td>{r.fromUser?.displayName} <span className="muted small">@{r.fromUser?.username}</span> <span className="tag">{r.deviceName || r.deviceId}</span></td>
                  <td className="actions"><button className="primary small-btn" type="button" onClick={() => respond(r.id, true)}>接受</button><button className="small-btn" type="button" onClick={() => respond(r.id, false)}>拒绝</button></td></tr>
              ))}
            </tbody></table>
          </div>
        )}
      </section>
      {data.incoming.length > 0 && (
        <section className="card">
          <h3>收到的好友申请</h3>
          <table className="table"><tbody>
            {data.incoming.map((r: any) => (
              <tr key={r.id}><td>{r.fromUser?.displayName} <span className="muted small">@{r.fromUser?.username}</span><div className="muted small">{r.message}</div></td>
                <td className="actions"><button className="primary small-btn" type="button" onClick={() => respond(r.id, true)}>接受</button><button className="small-btn" type="button" onClick={() => respond(r.id, false)}>拒绝</button></td></tr>
            ))}
          </tbody></table>
        </section>
      )}
      <section className="card">
        <div className="card-head"><h3>我的好友</h3><div className="actions"><button type="button" onClick={createInvite}>生成邀请码</button><button type="button" onClick={acceptInvite}>使用邀请码</button></div></div>
        <table className="table">
          <thead><tr><th>好友</th><th>用户名</th><th></th></tr></thead>
          <tbody>
            {data.friends.map((u: any) => <tr key={u.id}><td>{u.displayName}{u.remote && <span className="tag">{u.deviceName || u.deviceId}</span>}</td><td className="muted">@{u.username}</td><td><button className="danger small-btn" type="button" onClick={() => removeFriend(u.id, u.username)}>删除</button></td></tr>)}
            {!data.friends.length && <tr><td colSpan={3} className="muted">暂无好友</td></tr>}
          </tbody>
        </table>
        {data.invites.length > 0 && <p className="muted small">我的邀请码：{data.invites.map((i: any) => <code key={i.id}>{i.code}</code>)}</p>}
      </section>
      <section className="card">
        <h3>渠道联系人</h3>
        <table className="table">
          <tbody>
            {contacts.map((c) => <tr key={c.id}><td>{c.displayName}</td><td className="muted">{c.channel}</td><td className="muted small">{c.externalId}</td></tr>)}
            {!contacts.length && <tr><td className="muted">暂无渠道联系人（外部渠道用户发消息后自动出现）</td></tr>}
          </tbody>
        </table>
      </section>
    </div>
  );
}

const EMPTY_PROVIDER_FORM = { name: "", baseUrl: "", apiKey: "", models: "", defaultModel: "", scope: "user" };

function parseModelText(text: string): string[] {
  return Array.from(new Set(String(text || "").split(/[\n,]+/).map((s) => s.trim()).filter(Boolean)));
}

const PROVIDER_SCOPE_LABEL: Record<string, string> = { system: "超级管理员全局", admin: "系统管理员（本机）", user: "个人" };
const PROVIDER_SCOPE_OPTIONS: Record<string, Array<{ value: string; label: string }>> = {
  superadmin: [
    { value: "system", label: "超级管理员全局（所有设备与用户）" },
    { value: "admin", label: "系统管理员（本机用户）" },
    { value: "user", label: "个人（仅自己）" },
  ],
  admin: [
    { value: "admin", label: "系统管理员（本机用户）" },
    { value: "user", label: "个人（仅自己）" },
  ],
  user: [{ value: "user", label: "个人（仅自己）" }],
};
export function ProvidersTab({ role }: { role: string }) {
  const isSuperadmin = role === "superadmin";
  const isManager = isSuperadmin || role === "admin";
  const defaultScope = isSuperadmin ? "system" : role === "admin" ? "admin" : "user";
  const [providers, setProviders] = useState<any[]>([]);
  const [form, setForm] = useState({ ...EMPTY_PROVIDER_FORM, scope: defaultScope });
  const [editingId, setEditingId] = useState("");
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [fetching, setFetching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rowStatus, setRowStatus] = useState<Record<string, string>>({});
  const [err, setErr] = useState(""); const [msg, setMsg] = useState("");
  const load = useCallback(async () => {
    try { setProviders((await api<any>("/api/v1/providers")).providers || []); } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const manualModels = parseModelText(form.models);
  const modelOptions = Array.from(new Set([
    ...fetchedModels,
    ...manualModels,
    ...(form.defaultModel ? [form.defaultModel] : []),
  ]));
  const canManage = (p: any) => isSuperadmin || (role === "admin" && (p.scope === "admin" || p.scope === "user")) || (role === "user" && p.scope === "user");

  function resetForm() {
    setEditingId("");
    setForm({ ...EMPTY_PROVIDER_FORM, scope: defaultScope });
    setFetchedModels([]);
  }

  function startEdit(p: any) {
    setErr(""); setMsg("");
    setEditingId(p.id);
    setForm({
      name: p.name || "",
      baseUrl: p.baseUrl || "",
      apiKey: "",
      models: (p.models || []).join(", "),
      defaultModel: p.defaultModel || "",
      scope: p.scope || "user",
    });
    setFetchedModels(p.models || []);
  }

  async function fetchModels() {
    setErr(""); setMsg(""); setFetching(true);
    try {
      const body: Record<string, unknown> = { baseUrl: form.baseUrl };
      if (form.apiKey.trim()) body.apiKey = form.apiKey.trim();
      if (editingId) body.providerId = editingId;
      const r = await api<any>("/api/v1/providers/models", { method: "POST", body: JSON.stringify(body) });
      if (!r.ok) {
        setErr(`连接测试失败：${r.error || "未知错误"}`);
        return;
      }
      const models: string[] = r.models || [];
      setFetchedModels(models);
      setForm((f) => ({
        ...f,
        models: models.join(", "),
        defaultModel: f.defaultModel && models.includes(f.defaultModel) ? f.defaultModel : (models[0] || ""),
      }));
      setMsg(`测试连接成功：获取到 ${models.length} 个模型，可在「默认模型」下拉列表中选择`);
    } catch (e) { setErr(`连接测试失败：${errMessage(e)}`); }
    finally { setFetching(false); }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg(""); setBusy(true);
    try {
      const models = Array.from(new Set([...parseModelText(form.models), ...fetchedModels, ...(form.defaultModel ? [form.defaultModel] : [])]));
      const body: Record<string, unknown> = {
        name: form.name,
        baseUrl: form.baseUrl,
        models,
        defaultModel: form.defaultModel,
      };
      if (form.apiKey.trim()) body.apiKey = form.apiKey.trim();
      if (isManager) body.scope = form.scope;
      if (editingId) {
        await api(`/api/v1/providers/${editingId}`, { method: "PATCH", body: JSON.stringify(body) });
        setMsg("供应商已更新");
      } else {
        await api("/api/v1/providers", { method: "POST", body: JSON.stringify({ ...body, scope: isManager ? form.scope : "user" }) });
        setMsg("供应商已保存");
      }
      resetForm(); await load();
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(false); }
  }

  async function saveDefaultModel(p: any, defaultModel: string) {
    setErr(""); setMsg("");
    try {
      await api(`/api/v1/providers/${p.id}`, { method: "PATCH", body: JSON.stringify({ defaultModel }) });
      setMsg(defaultModel ? "默认模型已更新" : "已清除默认模型");
      await load();
    } catch (e) { setErr(errMessage(e)); }
  }

  async function refreshProviderModels(p: any) {
    setErr(""); setMsg("");
    setRowStatus((s) => ({ ...s, [p.id]: "正在获取模型列表…" }));
    try {
      const r = await api<any>("/api/v1/providers/models", { method: "POST", body: JSON.stringify({ providerId: p.id }) });
      if (!r.ok) {
        const m = `获取模型列表失败：${r.error || "未知错误"}`;
        setErr(m); setRowStatus((s) => ({ ...s, [p.id]: m }));
        return;
      }
      const models: string[] = r.models || [];
      const defaultModel = p.defaultModel && models.includes(p.defaultModel) ? p.defaultModel : (models[0] || "");
      await api(`/api/v1/providers/${p.id}`, { method: "PATCH", body: JSON.stringify({ models, defaultModel }) });
      const info = `已同步 ${models.length} 个模型${defaultModel ? `，默认模型：${defaultModel}` : ""}`;
      setMsg(info); setRowStatus((s) => ({ ...s, [p.id]: info }));
      await load();
    } catch (e) {
      const m = errMessage(e); setErr(m); setRowStatus((s) => ({ ...s, [p.id]: `刷新失败：${m}` }));
    }
  }

  async function remove(id: string, name: string) {
    if (!confirm(`删除供应商 ${name}？`)) return;
    setErr(""); setMsg("");
    try { await api(`/api/v1/providers/${id}`, { method: "DELETE" }); if (editingId === id) resetForm(); await load(); } catch (e) { setErr(errMessage(e)); }
  }

  async function test(p: any) {
    setErr(""); setMsg("");
    setRowStatus((s) => ({ ...s, [p.id]: "测试中…" }));
    try {
      const r = await api<any>(`/api/v1/providers/${p.id}/test`, { method: "POST" });
      const info = r.ok ? `连接成功，模型数 ${r.modelCount}` : `测试失败：${r.error || "未知错误"}`;
      setRowStatus((s) => ({ ...s, [p.id]: info }));
      if (r.ok) setMsg(`「${p.name}」${info}`); else setErr(`「${p.name}」${info}`);
    } catch (e) {
      const m = errMessage(e); setErr(m); setRowStatus((s) => ({ ...s, [p.id]: `测试失败：${m}` }));
    }
  }

  return (
    <div className="stack">
      {err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>{editingId ? "编辑 LLM 供应商" : "添加 LLM 供应商"}</h3>
        <form className="form grid2" onSubmit={save}>
          <label>名称<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required placeholder="my-llm" /></label>
          <label>Base URL<input value={form.baseUrl} onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} required placeholder="https://api.example.com/v1" /></label>
          <label>API Key{editingId ? "（留空保持不变）" : ""}<input type="password" value={form.apiKey} onChange={(e) => setForm({ ...form, apiKey: e.target.value })} placeholder={editingId ? "留空则继续使用已保存的 Key" : "sk-..."} autoComplete="off" /></label>
          {isManager && <label>范围<select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}>{PROVIDER_SCOPE_OPTIONS[role]?.map((scope) => <option key={scope.value} value={scope.value}>{scope.label}</option>)}</select></label>}
          <label>模型列表（逗号或换行分隔）<input value={form.models} onChange={(e) => setForm({ ...form, models: e.target.value })} placeholder="model-a, model-b" /></label>
          <label>默认模型
            <select value={form.defaultModel} onChange={(e) => setForm({ ...form, defaultModel: e.target.value })} disabled={!modelOptions.length}>
              <option value="">{modelOptions.length ? "未选择（使用第一个模型）" : "请先获取模型列表"}</option>
              {modelOptions.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </label>
          <div className="form-actions">
            <button type="button" onClick={() => void fetchModels()} disabled={fetching || !form.baseUrl.trim()}>{fetching ? "测试中…" : "测试连接并获取模型"}</button>
            {editingId && <button type="button" onClick={resetForm}>取消编辑</button>}
            <button className="primary" type="submit" disabled={busy}>{busy ? "保存中…" : editingId ? "保存修改" : "保存供应商"}</button>
          </div>
        </form>
        <p className="muted small">填写 Base URL 与 API Key 后点击「测试连接并获取模型」，即可在「默认模型」下拉列表中选择该供应商默认使用的模型；Agent 列表中也可以为每个 Agent 单独选择大模型。发生冲突和差异时优先级从高到低为用户设置 &gt; 系统管理员设置 &gt; 超级管理员全局设置；列表按该优先级显示。</p>
      </section>
      <section className="card">
        <h3>供应商列表（{providers.length}）</h3>
        <p className="muted small">包含当前账号可见的全部层级：用户个人优先，其次系统管理员（本机），最后超级管理员全局；系统管理员和超级管理员维护的供应商作为适用用户的默认供应商显示并可用。</p>
        <table className="table providers-table">
          <thead><tr><th>名称</th><th>Base URL</th><th>默认模型</th><th>模型</th><th>范围 / Key</th><th></th></tr></thead>
          <tbody>
            {providers.map((p) => {
              const models: string[] = Array.from(new Set([...(p.models || []), ...(p.defaultModel ? [p.defaultModel] : [])]));
              return (
                <tr key={p.id} className="provider-row">
                  <td className="provider-name"><b>{p.name}</b>{!p.enabled && <span className="badge error">已禁用</span>}</td>
                  <td className="provider-url"><code title={p.baseUrl}>{p.baseUrl}</code></td>
                  <td className="provider-default">
                    {canManage(p) ? (
                      <select value={p.defaultModel || ""} onChange={(e) => void saveDefaultModel(p, e.target.value)}>
                        <option value="">未设置</option>
                        {models.map((m) => <option key={m} value={m}>{m}</option>)}
                      </select>
                    ) : <span>{p.defaultModel || "-"}</span>}
                  </td>
                  <td className="provider-models muted small">{models.length ? `${models.length} 个` : "未获取"}</td>
                  <td className="provider-meta muted small">{PROVIDER_SCOPE_LABEL[p.scope] || p.scope} · {p.apiKeySet ? "Key 已设置" : "Key 未设置"}</td>
                  <td className="provider-actions-cell">
                    <div className="provider-actions">
                      {canManage(p) && <button className="small-btn" type="button" onClick={() => void refreshProviderModels(p)}>刷新模型</button>}
                      {canManage(p) && <button className="small-btn" type="button" onClick={() => startEdit(p)}>编辑</button>}
                      {canManage(p) && <button className="small-btn" type="button" onClick={() => void test(p)}>测试</button>}
                      {canManage(p) && <button className="danger small-btn" type="button" onClick={() => void remove(p.id, p.name)}>删除</button>}
                    </div>
                    {rowStatus[p.id] && <div className="provider-row-status muted small" title={rowStatus[p.id]}>{rowStatus[p.id]}</div>}
                  </td>
                </tr>
              );
            })}
            {!providers.length && <tr className="provider-empty-row"><td colSpan={6} className="muted">暂无供应商</td></tr>}
          </tbody>
        </table>
      </section>
    </div>
  );
}

export function TtsAdminTab() {
  const [cfg, setCfg] = useState<any>({ defaultProvider: "edge-tts", edgeTts: { command: "edge-tts", proxy: "http://127.0.0.1:7897", defaultVoice: "zh-CN-XiaoxiaoNeural" }, openai: { enabled: false, baseUrl: "", model: "tts-1", voice: "alloy", apiKeySet: false } });
  const [apiKey, setApiKey] = useState("");
  const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const load = useCallback(async () => {
    try { setCfg((await api<any>("/api/v1/admin/tts")).config); } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function save(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    try {
      const body: any = { defaultProvider: cfg.defaultProvider, edgeTts: cfg.edgeTts, openai: { enabled: cfg.openai.enabled, baseUrl: cfg.openai.baseUrl, model: cfg.openai.model, voice: cfg.openai.voice } };
      if (apiKey) body.openai.apiKey = apiKey;
      const res = await api<any>("/api/v1/admin/tts", { method: "PUT", body: JSON.stringify(body) });
      setCfg(res.config); setApiKey(""); setMsg("TTS 设置已保存");
    } catch (e) { setErr(errMessage(e)); }
  }
  return (
    <div className="stack">
      {err && <div className="banner error">{err}</div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>语音（TTS）设置</h3>
        <form className="form grid2" onSubmit={save}>
          <label>默认供应商<select value={cfg.defaultProvider} onChange={(e) => setCfg({ ...cfg, defaultProvider: e.target.value })}><option value="edge-tts">edge-tts</option><option value="openai-tts">OpenAI 兼容 TTS</option></select></label>
          <label>edge-tts 命令<input value={cfg.edgeTts.command} onChange={(e) => setCfg({ ...cfg, edgeTts: { ...cfg.edgeTts, command: e.target.value } })} /></label>
          <label>edge-tts 代理<input value={cfg.edgeTts.proxy} onChange={(e) => setCfg({ ...cfg, edgeTts: { ...cfg.edgeTts, proxy: e.target.value } })} placeholder="http://127.0.0.1:7897" /></label>
          <label>默认音色<input value={cfg.edgeTts.defaultVoice} onChange={(e) => setCfg({ ...cfg, edgeTts: { ...cfg.edgeTts, defaultVoice: e.target.value } })} /></label>
          <label className="check-row"><input type="checkbox" checked={cfg.openai.enabled} onChange={(e) => setCfg({ ...cfg, openai: { ...cfg.openai, enabled: e.target.checked } })} />启用 OpenAI 兼容 TTS</label>
          <label>OpenAI TTS Base URL<input value={cfg.openai.baseUrl} onChange={(e) => setCfg({ ...cfg, openai: { ...cfg.openai, baseUrl: e.target.value } })} placeholder="https://api.openai.com/v1" /></label>
          <label>模型<input value={cfg.openai.model} onChange={(e) => setCfg({ ...cfg, openai: { ...cfg.openai, model: e.target.value } })} /></label>
          <label>音色<input value={cfg.openai.voice} onChange={(e) => setCfg({ ...cfg, openai: { ...cfg.openai, voice: e.target.value } })} /></label>
          <label>API Key（{cfg.openai.apiKeySet ? "已设置，留空保持不变" : "未设置"}）<input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="off" /></label>
          <div className="form-actions"><button className="primary" type="submit">保存 TTS 设置</button></div>
        </form>
      </section>
    </div>
  );
}

export function ChannelsTab() {
  const [channels, setChannels] = useState<any[]>([]);
  const [groups, setGroups] = useState<any[]>([]);
  const [form, setForm] = useState({ name: "", provider: "generic", token: "", config: "{}" });
  const [wxForm, setWxForm] = useState({ bridgeUrl: "http://10.144.144.3:18090", bridgeToken: "", webhookUrl: "" });
  const [bind, setBind] = useState<Record<string, { externalGroupId: string; groupId: string }>>({});
  const [wxStatus, setWxStatus] = useState<Record<string, any>>({});
  const [wxQr, setWxQr] = useState<Record<string, { dataUrl?: string; at?: number; loading?: boolean; error?: string }>>({});
  const [wxGroups, setWxGroups] = useState<Record<string, { list?: Array<{ id: string; name: string }>; loading?: boolean; error?: string }>>({});
  const [editing, setEditing] = useState<Record<string, { name: string; config: string; bridgeUrl: string; bridgeToken: string; webhookUrl: string }>>({});
  const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const qrLoadingRef = useRef<Set<string>>(new Set());
  const groupsLoadedRef = useRef<Set<string>>(new Set());
  const load = useCallback(async () => {
    try {
      const [c, g] = await Promise.all([api<any>("/api/v1/channels"), api<any>("/api/v1/groups")]);
      setChannels(c.channels || []); setGroups(g.groups || []);
    } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const wechatIds = channels.filter((c) => c.provider === "wechat").map((c) => c.id).join(",");
  const fetchWxQr = useCallback(async (channelId: string, manual = false) => {
    if (qrLoadingRef.current.has(channelId)) return;
    qrLoadingRef.current.add(channelId);
    setWxQr((cur) => ({ ...cur, [channelId]: { ...(cur[channelId] || {}), loading: true, error: undefined } }));
    try {
      const q = await api<any>(`/api/v1/channels/${channelId}/wechat/qrcode`);
      if (q.bridgeReachable === false || q.error) {
        setWxQr((cur) => ({ ...cur, [channelId]: { loading: false, dataUrl: "", error: String(q.error || "桥接不可达") } }));
      } else {
        setWxQr((cur) => ({ ...cur, [channelId]: { loading: false, dataUrl: q.qrDataUrl || "", at: Date.now(), error: undefined } }));
        setWxStatus((cur) => ({ ...cur, [channelId]: { ...(cur[channelId] || {}), bridgeReachable: true, loggedIn: !!q.loggedIn, account: q.account || null } }));
      }
    } catch (e) {
      setWxQr((cur) => ({ ...cur, [channelId]: { loading: false, dataUrl: "", error: errMessage(e) } }));
    } finally {
      qrLoadingRef.current.delete(channelId);
      if (manual) setMsg("二维码已刷新");
    }
  }, []);
  const fetchWxGroups = useCallback(async (channelId: string) => {
    setWxGroups((cur) => ({ ...cur, [channelId]: { ...(cur[channelId] || {}), loading: true, error: undefined } }));
    try {
      const g = await api<any>(`/api/v1/channels/${channelId}/wechat/groups`);
      if (g.bridgeReachable === false || g.error) setWxGroups((cur) => ({ ...cur, [channelId]: { loading: false, list: [], error: String(g.error || "桥接不可达") } }));
      else setWxGroups((cur) => ({ ...cur, [channelId]: { loading: false, list: Array.isArray(g.groups) ? g.groups : [], error: undefined } }));
    } catch (e) {
      setWxGroups((cur) => ({ ...cur, [channelId]: { loading: false, list: [], error: errMessage(e) } }));
    }
  }, []);

  const wxQrRef = useRef(wxQr);
  wxQrRef.current = wxQr;

  useEffect(() => {
    const ids = wechatIds.split(",").filter(Boolean);
    if (!ids.length) return;
    let stopped = false;
    const poll = async () => {
      for (const id of ids) {
        if (stopped) return;
        try {
          const st = await api<any>(`/api/v1/channels/${id}/wechat/status`);
          if (stopped) return;
          setWxStatus((cur) => ({ ...cur, [id]: { ...(cur[id] || {}), ...st } }));
          if (st.bridgeReachable && st.loggedIn) {
            setWxQr((cur) => (cur[id]?.dataUrl ? { ...cur, [id]: { ...cur[id], dataUrl: "" } } : cur));
            if (!groupsLoadedRef.current.has(id)) {
              groupsLoadedRef.current.add(id);
              void fetchWxGroups(id);
            }
          } else {
            groupsLoadedRef.current.delete(id);
            setWxGroups((cur) => (cur[id] ? { ...cur, [id]: { list: [] } } : cur));
            if (st.bridgeReachable && !qrLoadingRef.current.has(id)) {
              const q = wxQrRef.current[id];
              if (!q?.dataUrl || Date.now() - (q.at || 0) > 70000) void fetchWxQr(id);
            }
          }
        } catch (e) {
          if (!stopped) setWxStatus((cur) => ({ ...cur, [id]: { bridgeReachable: false, loggedIn: false, error: errMessage(e) } }));
        }
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 6000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [wechatIds, fetchWxQr, fetchWxGroups]);

  async function create(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    try {
      let config: Record<string, unknown>;
      if (form.provider === "wechat") {
        config = { bridgeUrl: wxForm.bridgeUrl.trim(), bridgeToken: wxForm.bridgeToken.trim() };
        if (wxForm.webhookUrl.trim()) config.webhookUrl = wxForm.webhookUrl.trim();
      } else {
        try { config = JSON.parse(form.config || "{}"); } catch { throw new Error("config 不是有效 JSON"); }
      }
      await api("/api/v1/channels", { method: "POST", body: JSON.stringify({ name: form.name, provider: form.provider, token: form.token, config }) });
      setForm({ name: "", provider: "generic", token: "", config: "{}" });
      setMsg("渠道已创建"); await load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function addBinding(ch: any) {
    const b = bind[ch.id] || { externalGroupId: "", groupId: "" };
    if (!b.externalGroupId || !b.groupId) { setErr(ch.provider === "wechat" ? "请选择微信群和 Nexus 群" : "请填写外部群 ID 并选择 Nexus 群"); return; }
    setErr(""); setMsg("");
    try { await api(`/api/v1/channels/${ch.id}/bindings`, { method: "POST", body: JSON.stringify(b) }); setMsg("绑定已保存"); await load(); }
    catch (e) { setErr(errMessage(e)); }
  }
  async function enterWechatGroup(ch: any) {
    const b = bind[ch.id + ":enter"] || { groupId: "" };
    if (!b.groupId) { setErr("请选择要进入的 Nexus 群聊"); return; }
    setErr(""); setMsg("正在微信里创建/查找同名微信群…");
    try {
      const res = await api<any>(`/api/v1/channels/${ch.id}/wechat/enter-group`, { method: "POST", body: JSON.stringify({ groupId: b.groupId }) });
      setMsg(`已进入微信群「${res.wechatGroup?.name || ""}」并绑定到 Nexus 群聊`);
      groupsLoadedRef.current.add(ch.id); void fetchWxGroups(ch.id);
      await load();
    } catch (e) { setMsg(""); setErr(errMessage(e)); }
  }
  async function addDirectBinding(ch: any) {
    const b = bind[ch.id + ":direct"] || { groupId: "" };
    if (!b.groupId) { setErr("请选择要直接进入的 Nexus 群聊"); return; }
    setErr(""); setMsg("");
    try { await api(`/api/v1/channels/${ch.id}/bindings`, { method: "POST", body: JSON.stringify({ externalGroupId: "direct", groupId: b.groupId }) }); setMsg("已直接进入 Nexus 群"); await load(); }
    catch (e) { setErr(errMessage(e)); }
  }
  async function removeBinding(ch: any, externalGroupId: string) {
    setErr(""); setMsg("");
    try { await api(`/api/v1/channels/${ch.id}/bindings/${encodeURIComponent(externalGroupId)}`, { method: "DELETE" }); setMsg("已解除绑定"); await load(); }
    catch (e) { setErr(errMessage(e)); }
  }
  async function toggleEnabled(ch: any) {
    setErr("");
    try { await api(`/api/v1/channels/${ch.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !ch.enabled }) }); await load(); }
    catch (e) { setErr(errMessage(e)); }
  }
  function startEdit(ch: any) {
    setEditing({ ...editing, [ch.id]: { name: ch.name, config: JSON.stringify(ch.config || {}, null, 2), bridgeUrl: String(ch.config?.bridgeUrl || ""), bridgeToken: String(ch.config?.bridgeToken || ""), webhookUrl: String(ch.config?.webhookUrl || "") } });
  }
  async function saveEdit(ch: any) {
    const ed = editing[ch.id];
    if (!ed) return;
    setErr(""); setMsg("");
    try {
      let config: Record<string, unknown>;
      if (ch.provider === "wechat") {
        config = { ...(ch.config || {}), bridgeUrl: ed.bridgeUrl.trim(), bridgeToken: ed.bridgeToken.trim(), webhookUrl: ed.webhookUrl.trim() };
      } else {
        try { config = JSON.parse(ed.config || "{}"); } catch { throw new Error("config 不是有效 JSON"); }
      }
      await api(`/api/v1/channels/${ch.id}`, { method: "PATCH", body: JSON.stringify({ name: ed.name, config }) });
      const next = { ...editing }; delete next[ch.id]; setEditing(next);
      setMsg("渠道已更新"); await load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function wxLogout(ch: any) {
    if (!confirm("退出当前微信登录？退出后需要重新扫码。")) return;
    setErr(""); setMsg("");
    try {
      await api(`/api/v1/channels/${ch.id}/wechat/logout`, { method: "POST", body: "{}" });
      groupsLoadedRef.current.delete(ch.id);
      setWxStatus((cur) => ({ ...cur, [ch.id]: { bridgeReachable: true, loggedIn: false, account: null } }));
      setWxGroups((cur) => ({ ...cur, [ch.id]: { list: [] } }));
      setWxQr((cur) => ({ ...cur, [ch.id]: { dataUrl: "", at: 0 } }));
      setMsg("已退出微信登录，正在重新获取二维码…");
      window.setTimeout(() => void fetchWxQr(ch.id), 4000);
    } catch (e) { setErr(errMessage(e)); }
  }
  async function remove(id: string, name: string) {
    if (!confirm(`删除渠道 ${name}？`)) return;
    try { await api(`/api/v1/channels/${id}`, { method: "DELETE" }); await load(); } catch (e) { setErr(errMessage(e)); }
  }
  function copyWebhook(ch: any) {
    const url = `${window.location.origin}/api/v1/channels/${ch.id}/webhook${ch.token ? `?token=${encodeURIComponent(ch.token)}` : ""}`;
    navigator.clipboard?.writeText(url).then(() => setMsg("Webhook 地址已复制")).catch(() => setErr("复制失败，请手动复制"));
  }
  return (
    <div className="stack">
      {err && <div className="banner error">{err}</div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>新增渠道</h3>
        <form className="form grid2" onSubmit={create}>
          <label>名称<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
          <label>类型<select value={form.provider} onChange={(e) => setForm({ ...form, provider: e.target.value })}><option value="generic">通用 Webhook</option><option value="qq">QQ 官方机器人</option><option value="wecom">企业微信</option><option value="wechat">个人微信</option></select></label>
          {form.provider === "wechat" ? <>
            <label>桥接地址<input value={wxForm.bridgeUrl} onChange={(e) => setWxForm({ ...wxForm, bridgeUrl: e.target.value })} placeholder="http://10.144.144.3:18090" required /></label>
            <label>桥接令牌<input value={wxForm.bridgeToken} onChange={(e) => setWxForm({ ...wxForm, bridgeToken: e.target.value })} placeholder="桥接进程的 bridge-token" /></label>
            <label>回调地址（桥接访问本服务）<input value={wxForm.webhookUrl} onChange={(e) => setWxForm({ ...wxForm, webhookUrl: e.target.value })} placeholder="http://127.0.0.1:8091（8号填 http://10.144.144.8:8091）" /></label>
          </> : <>
            <label>校验 Token<input value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} placeholder="webhook 请求需带 ?token=" /></label>
            <label>配置 JSON<input value={form.config} onChange={(e) => setForm({ ...form, config: e.target.value })} placeholder='{"defaultGroupId":"default","callbackUrl":""}' /></label>
          </>}
          <div className="form-actions"><button className="primary" type="submit">创建渠道</button></div>
        </form>
        <p className="muted small">Webhook 地址：<code>POST /api/v1/channels/&lt;渠道ID&gt;/webhook?token=&lt;Token&gt;</code></p>
      </section>
      <section className="card">
        <h3>渠道列表</h3>
        {channels.map((ch) => {
          const st = wxStatus[ch.id] || {};
          const qr = wxQr[ch.id] || {};
          const wg = wxGroups[ch.id] || {};
          const ed = editing[ch.id];
          const webhookUrl = `${window.location.origin}/api/v1/channels/${ch.id}/webhook${ch.token ? `?token=${ch.token}` : ""}`;
          return (
            <div key={ch.id} className="card" style={{ marginBottom: 10 }}>
              <div className="card-head">
                <h3>{ch.name} <span className="tag">{ch.provider}</span> {!ch.enabled && <span className="tag">已停用</span>}</h3>
                <div className="actions">
                  <button type="button" className="small-btn" onClick={() => void toggleEnabled(ch)}>{ch.enabled ? "停用" : "启用"}</button>
                  <button type="button" className="small-btn" onClick={() => startEdit(ch)}>编辑</button>
                  <button type="button" className="danger small-btn" onClick={() => remove(ch.id, ch.name)}>删除</button>
                </div>
              </div>
              <div className="muted small">ID: <code>{ch.id}</code> · Token: {ch.tokenSet ? "已设置" : "未设置"}</div>
              <div className="muted small">Webhook: <code style={{ wordBreak: "break-all" }}>{webhookUrl}</code> <button type="button" className="small-btn" onClick={() => copyWebhook(ch)}>复制</button></div>
              {ed && (
                <div className="inline-form wrap" style={{ marginTop: 8 }}>
                  <input value={ed.name} onChange={(e) => setEditing({ ...editing, [ch.id]: { ...ed, name: e.target.value } })} placeholder="渠道名称" />
                  {ch.provider === "wechat" ? <>
                    <input value={ed.bridgeUrl} onChange={(e) => setEditing({ ...editing, [ch.id]: { ...ed, bridgeUrl: e.target.value } })} placeholder="桥接地址" />
                    <input value={ed.bridgeToken} onChange={(e) => setEditing({ ...editing, [ch.id]: { ...ed, bridgeToken: e.target.value } })} placeholder="桥接令牌" />
                    <input value={ed.webhookUrl} onChange={(e) => setEditing({ ...editing, [ch.id]: { ...ed, webhookUrl: e.target.value } })} placeholder="回调地址" />
                  </> : (
                    <input value={ed.config} onChange={(e) => setEditing({ ...editing, [ch.id]: { ...ed, config: e.target.value } })} placeholder="配置 JSON" style={{ minWidth: 260 }} />
                  )}
                  <button type="button" className="primary small-btn" onClick={() => void saveEdit(ch)}>保存</button>
                  <button type="button" className="small-btn" onClick={() => { const next = { ...editing }; delete next[ch.id]; setEditing(next); }}>取消</button>
                </div>
              )}
              {ch.provider === "wechat" && (
                <div style={{ marginTop: 8, padding: 10, border: "1px solid var(--border)", borderRadius: 8 }}>
                  <div className="small">
                    桥接：{st.bridgeReachable === false ? <span className="chat-error">不可达 {st.error ? `（${st.error}）` : ""}</span> : st.bridgeReachable ? "可访问" : "检测中…"}
                    {" · "}
                    微信：{st.loggedIn ? <b>已登录 {st.account?.name ? `（${st.account.name}）` : ""}</b> : "未登录"}
                  </div>
                  {st.loggedIn ? (<>
                    <div className="inline-form wrap" style={{ marginTop: 8 }}>
                      <button type="button" className="danger small-btn" onClick={() => void wxLogout(ch)}>退出登录</button>
                      <button type="button" className="small-btn" onClick={() => { groupsLoadedRef.current.add(ch.id); void fetchWxGroups(ch.id); }}>刷新微信群</button>
                      <select value={bind[ch.id]?.externalGroupId || ""} onChange={(e) => setBind({ ...bind, [ch.id]: { ...(bind[ch.id] || { groupId: "" }), externalGroupId: e.target.value } })}>
                        <option value="">{wg.loading ? "加载微信群…" : (wg.list && wg.list.length ? "选择微信群" : "暂无微信群（先在微信群里发条消息再刷新）")}</option>
                        {(wg.list || []).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                      </select>
                      <select value={bind[ch.id]?.groupId || ""} onChange={(e) => setBind({ ...bind, [ch.id]: { ...(bind[ch.id] || { externalGroupId: "" }), groupId: e.target.value } })}>
                        <option value="">选择 Nexus 群聊</option>
                        {groups.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
                      </select>
                      <button type="button" onClick={() => void addBinding(ch)}>绑定</button>
                      {wg.error && <span className="chat-error small">{wg.error}</span>}
                    </div>
                    <div className="small muted" style={{ marginTop: 8 }}>微信端进入同名群聊：选择 Nexus 群聊后点「进入同名微信群」，会自动在微信里创建与 Nexus 群同名的微信群并绑定（已存在同名群则直接绑定）。群里会收到并置顶（群公告）成员列表：智能体和其他用户成员都会列出，输入 @成员名 可指定与之对话；其他用户成员在 Nexus 群里的消息也会带 [用户名] 前缀显示到微信群，微信群里发的文件/图片会交给智能体读取；智能体回复带 [智能体名] 前缀，生成的图片直接显示、文件以文件消息发送。</div>
                    <div className="inline-form wrap" style={{ marginTop: 4 }}>
                      <select value={bind[ch.id + ":enter"]?.groupId || ""} onChange={(e) => setBind({ ...bind, [ch.id + ":enter"]: { externalGroupId: "", groupId: e.target.value } })}>
                        <option value="">选择 Nexus 群聊</option>
                        {groups.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
                      </select>
                      <button type="button" className="primary" onClick={() => void enterWechatGroup(ch)}>进入同名微信群</button>
                    </div>
                    <div className="small muted" style={{ marginTop: 8 }}>或绑定已有微信群（只列出近期有消息的群，先在群里发一条消息再点「刷新微信群」）：</div>
                    <div className="small muted" style={{ marginTop: 8 }}>不选微信群，直接进入 Nexus 群（微信私聊消息仅记录到所选群聊，不触发智能体、不自动回复；智能体只在绑定的微信群里回复）：</div>
                    <div className="inline-form wrap" style={{ marginTop: 4 }}>
                      <select value={bind[ch.id + ":direct"]?.groupId || ""} onChange={(e) => setBind({ ...bind, [ch.id + ":direct"]: { externalGroupId: "direct", groupId: e.target.value } })}>
                        <option value="">选择要直接进入的 Nexus 群聊</option>
                        {groups.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
                      </select>
                      <button type="button" className="primary" onClick={() => void addDirectBinding(ch)}>直接进入</button>
                    </div>
                  </>) : (
                    <div style={{ marginTop: 8 }}>
                      {qr.dataUrl ? (
                        <div style={{ display: "flex", gap: 12, alignItems: "flex-start", flexWrap: "wrap" }}>
                          <img src={qr.dataUrl} alt="微信扫码登录" style={{ width: 220, maxWidth: "100%", borderRadius: 8, border: "1px solid var(--border)" }} />
                          <div className="stack" style={{ gap: 6 }}>
                            <div className="small">请用微信扫描二维码登录</div>
                            <button type="button" className="small-btn" onClick={() => void fetchWxQr(ch.id, true)} disabled={!!qr.loading}>{qr.loading ? "刷新中…" : "刷新二维码"}</button>
                          </div>
                        </div>
                      ) : (
                        <div className="small muted">{qr.error ? <span className="chat-error">{qr.error}</span> : st.bridgeReachable === false ? "等待桥接进程恢复…" : "正在获取登录二维码…"}
                          <button type="button" className="small-btn" style={{ marginLeft: 8 }} onClick={() => void fetchWxQr(ch.id, true)} disabled={!!qr.loading}>获取二维码</button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
              {ch.provider !== "wechat" && (
                <div className="inline-form wrap" style={{ marginTop: 8 }}>
                  <input placeholder="外部群 ID（如 group_openid / wx group）" value={bind[ch.id]?.externalGroupId || ""} onChange={(e) => setBind({ ...bind, [ch.id]: { ...(bind[ch.id] || { groupId: "" }), externalGroupId: e.target.value } })} />
                  <select value={bind[ch.id]?.groupId || ""} onChange={(e) => setBind({ ...bind, [ch.id]: { ...(bind[ch.id] || { externalGroupId: "" }), groupId: e.target.value } })}>
                    <option value="">选择 Nexus 群聊</option>
                    {groups.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
                  </select>
                  <button type="button" onClick={() => void addBinding(ch)}>绑定</button>
                </div>
              )}
              {ch.bindings?.length > 0 && (
                <div className="muted small" style={{ marginTop: 6 }}>
                  已绑定：
                  {ch.bindings.map((b: any) => {
                    const gname = groups.find((g) => g.id === b.groupId)?.title || b.groupId;
                    const extLabel = b.externalGroupId === "direct" ? "微信私聊（直接进入）" : b.externalGroupId;
                    return <span key={b.externalGroupId} style={{ marginRight: 10 }}>{extLabel} → {gname} <button type="button" className="small-btn" onClick={() => void removeBinding(ch, b.externalGroupId)}>解绑</button></span>;
                  })}
                </div>
              )}
            </div>
          );
        })}
        {!channels.length && <p className="muted">暂无渠道</p>}
      </section>
    </div>
  );
}

export async function fetchTtsVoices(): Promise<any[]> {
  try { return (await api<any>("/api/v1/tts/voices")).voices || []; } catch { return []; }
}
