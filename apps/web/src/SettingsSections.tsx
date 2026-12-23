import { useCallback, useEffect, useState } from "react";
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

export function ProvidersTab({ isAdmin }: { isAdmin: boolean }) {
  const [providers, setProviders] = useState<any[]>([]);
  const [form, setForm] = useState({ ...EMPTY_PROVIDER_FORM });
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
  const canManage = (p: any) => isAdmin || p.scope === "user";

  function resetForm() {
    setEditingId("");
    setForm({ ...EMPTY_PROVIDER_FORM, scope: isAdmin ? "user" : "user" });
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
      if (isAdmin) body.scope = form.scope;
      if (editingId) {
        await api(`/api/v1/providers/${editingId}`, { method: "PATCH", body: JSON.stringify(body) });
        setMsg("供应商已更新");
      } else {
        await api("/api/v1/providers", { method: "POST", body: JSON.stringify({ ...body, scope: isAdmin ? form.scope : "user" }) });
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
          {isAdmin && <label>范围<select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}><option value="user">个人（仅自己）</option><option value="system">系统（全局共享）</option></select></label>}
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
        <p className="muted small">填写 Base URL 与 API Key 后点击「测试连接并获取模型」，即可在「默认模型」下拉列表中选择该供应商默认使用的模型；Agent 列表中也可以为每个 Agent 单独选择大模型。</p>
      </section>
      <section className="card">
        <h3>供应商列表（{providers.length}）</h3>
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
                  <td className="provider-meta muted small">{p.scope === "system" ? "系统" : "个人"} · {p.apiKeySet ? "Key 已设置" : "Key 未设置"}</td>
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
  const [bind, setBind] = useState<Record<string, { externalGroupId: string; groupId: string }>>({});
  const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const load = useCallback(async () => {
    try {
      const [c, g] = await Promise.all([api<any>("/api/v1/channels"), api<any>("/api/v1/groups")]);
      setChannels(c.channels || []); setGroups(g.groups || []);
    } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function create(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    try {
      let config: unknown = {};
      try { config = JSON.parse(form.config || "{}"); } catch { throw new Error("config 不是有效 JSON"); }
      await api("/api/v1/channels", { method: "POST", body: JSON.stringify({ ...form, config }) });
      setForm({ name: "", provider: "generic", token: "", config: "{}" }); setMsg("渠道已创建"); await load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function addBinding(channelId: string) {
    const b = bind[channelId] || { externalGroupId: "", groupId: "" };
    if (!b.externalGroupId || !b.groupId) { setErr("请填写外部群 ID 并选择 Nexus 群"); return; }
    try { await api(`/api/v1/channels/${channelId}/bindings`, { method: "POST", body: JSON.stringify(b) }); setMsg("绑定已保存"); await load(); }
    catch (e) { setErr(errMessage(e)); }
  }
  async function remove(id: string, name: string) {
    if (!confirm(`删除渠道 ${name}？`)) return;
    try { await api(`/api/v1/channels/${id}`, { method: "DELETE" }); await load(); } catch (e) { setErr(errMessage(e)); }
  }
  return (
    <div className="stack">
      {err && <div className="banner error">{err}</div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>新增渠道（Webhook）</h3>
        <form className="form grid2" onSubmit={create}>
          <label>名称<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
          <label>类型<select value={form.provider} onChange={(e) => setForm({ ...form, provider: e.target.value })}><option value="generic">通用 Webhook</option><option value="qq">QQ 官方机器人</option><option value="wecom">企业微信</option></select></label>
          <label>校验 Token<input value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} placeholder="webhook 请求需带 ?token=" /></label>
          <label>配置 JSON<input value={form.config} onChange={(e) => setForm({ ...form, config: e.target.value })} placeholder='{"defaultGroupId":"default","callbackUrl":""}' /></label>
          <div className="form-actions"><button className="primary" type="submit">创建渠道</button></div>
        </form>
        <p className="muted small">Webhook 地址：<code>POST /api/v1/channels/&lt;渠道ID&gt;/webhook?token=&lt;Token&gt;</code></p>
      </section>
      <section className="card">
        <h3>渠道列表</h3>
        {channels.map((ch) => (
          <div key={ch.id} className="card" style={{ marginBottom: 10 }}>
            <div className="card-head"><h3>{ch.name} <span className="tag">{ch.provider}</span></h3><button className="danger small-btn" type="button" onClick={() => remove(ch.id, ch.name)}>删除</button></div>
            <div className="muted small">ID: <code>{ch.id}</code> · Token: {ch.tokenSet ? "已设置" : "未设置"}</div>
            <div className="inline-form wrap" style={{ marginTop: 8 }}>
              <input placeholder="外部群 ID（如 group_openid / wx group）" value={bind[ch.id]?.externalGroupId || ""} onChange={(e) => setBind({ ...bind, [ch.id]: { ...(bind[ch.id] || { groupId: "" }), externalGroupId: e.target.value } })} />
              <select value={bind[ch.id]?.groupId || ""} onChange={(e) => setBind({ ...bind, [ch.id]: { ...(bind[ch.id] || { externalGroupId: "" }), groupId: e.target.value } })}>
                <option value="">选择 Nexus 群聊</option>
                {groups.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
              </select>
              <button type="button" onClick={() => addBinding(ch.id)}>绑定</button>
            </div>
            {ch.bindings?.length > 0 && <div className="muted small">已绑定：{ch.bindings.map((b: any) => `${b.externalGroupId} → ${b.groupId}`).join("；")}</div>}
          </div>
        ))}
        {!channels.length && <p className="muted">暂无渠道</p>}
      </section>
    </div>
  );
}

export async function fetchTtsVoices(): Promise<any[]> {
  try { return (await api<any>("/api/v1/tts/voices")).voices || []; } catch { return []; }
}
