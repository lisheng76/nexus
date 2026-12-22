import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "./api";
import { copyText } from "./clipboard";

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

export default function FederationTab() {
  const [info, setInfo] = useState<any>(null);
  const [devices, setDevices] = useState<any[]>([]);
  const [name, setName] = useState("");
  const [relayUrl, setRelayUrl] = useState("");
  const [manual, setManual] = useState({ url: "", token: "", invite: "" });
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await api<{ device: any; devices: any[] }>("/api/v1/federation/info");
      setInfo(res.device);
      setDevices(res.devices || []);
      setName(res.device?.name || "");
      setRelayUrl(res.device?.relayUrl || "");
    } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function saveSettings(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg(""); setBusy("settings");
    try {
      await api("/api/v1/federation/settings", { method: "PUT", body: JSON.stringify({ name, relayUrl }) });
      setMsg("设备设置已保存"); await load();
    } catch (e) { setErr(errMessage(e)); } finally { setBusy(""); }
  }
  async function resetToken() {
    if (!confirm("重置设备互联 Token？旧 Token 将立即失效。")) return;
    setErr(""); setMsg(""); setBusy("token");
    try {
      const res = await api<{ device: any }>("/api/v1/federation/token/reset", { method: "POST" });
      setInfo(res.device); setMsg("设备互联 Token 已重置"); await load();
    } catch (e) { setErr(errMessage(e)); } finally { setBusy(""); }
  }
  async function addManual(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg(""); setBusy("add");
    try {
      const body = manual.invite.trim() ? { invite: manual.invite.trim() } : { url: manual.url.trim(), token: manual.token.trim() };
      await api("/api/v1/federation/devices", { method: "POST", body: JSON.stringify(body) });
      setManual({ url: "", token: "", invite: "" }); setMsg("设备已添加并连接"); await load();
    } catch (e) { setErr(errMessage(e)); } finally { setBusy(""); }
  }
  async function refreshDevice(id: string) {
    setErr(""); setMsg(""); setBusy(`r:${id}`);
    try { await api(`/api/v1/federation/devices/${id}/refresh`, { method: "POST" }); setMsg("已刷新该设备智能体"); await load(); }
    catch (e) { setErr(errMessage(e)); } finally { setBusy(""); }
  }
  async function removeDevice(d: any) {
    if (!confirm(`移除设备 ${d.name || d.id}？`)) return;
    setErr(""); setMsg("");
    try { await api(`/api/v1/federation/devices/${d.id}`, { method: "DELETE" }); setMsg("设备已移除"); await load(); }
    catch (e) { setErr(errMessage(e)); }
  }
  async function copy(value: string, label: string) {
    const ok = await copyText(value);
    setMsg(ok ? `${label}已复制` : "复制失败，请手动选择复制");
  }

  return (
    <div className="stack">
      {err && <div className="banner error">{err}</div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>本机设备互联</h3>
        {info && (
          <>
            <p className="muted small">设备 ID：<code>{info.id}</code> · 地址：<code>{info.address}</code> · 中继：{info.relayOnline ? "已连接" : "未连接"}</p>
            <form className="form grid2" onSubmit={saveSettings}>
              <label>设备名称<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} /></label>
              <label>中继服务器 URL<input value={relayUrl} onChange={(e) => setRelayUrl(e.target.value)} placeholder="http://82.157.11.229:40963/" /></label>
              <div className="form-actions"><button className="primary" type="submit" disabled={busy === "settings"}>{busy === "settings" ? "保存中…" : "保存设备设置"}</button></div>
            </form>
            <div className="form grid2" style={{ marginTop: 10 }}>
              <label>设备互联 Token
                <div className="inline-form" style={{ marginBottom: 0 }}>
                  <input value={info.token} readOnly />
                  <button type="button" onClick={() => copy(info.token, "Token")}>复制</button>
                  <button type="button" className="danger" onClick={() => void resetToken()} disabled={busy === "token"}>重置/吊销</button>
                </div>
              </label>
              <label>设备邀请串（对方粘贴到“添加设备”）
                <div className="inline-form" style={{ marginBottom: 0 }}>
                  <input value={info.invite} readOnly />
                  <button type="button" onClick={() => copy(info.invite, "邀请串")}>复制</button>
                </div>
              </label>
            </div>
          </>
        )}
      </section>

      <section className="card">
        <h3>手动添加设备（不使用中继直连）</h3>
        <form className="form grid2" onSubmit={addManual}>
          <label>对方地址<input value={manual.url} onChange={(e) => setManual({ ...manual, url: e.target.value })} placeholder="http://192.168.1.20:8091" /></label>
          <label>对方设备 Token<input value={manual.token} onChange={(e) => setManual({ ...manual, token: e.target.value })} placeholder="nxdev_..." /></label>
          <label>或粘贴设备邀请串<input value={manual.invite} onChange={(e) => setManual({ ...manual, invite: e.target.value })} placeholder="nexus-device:..." /></label>
          <div className="form-actions"><button className="primary" type="submit" disabled={busy === "add"}>{busy === "add" ? "连接中…" : "添加并连接"}</button></div>
        </form>
      </section>

      <section className="card">
        <div className="card-head"><h3>已连接设备</h3><button type="button" onClick={() => void load()}>刷新</button></div>
        <table className="table">
          <thead><tr><th>设备名称</th><th>设备 ID</th><th>状态</th><th>来源</th><th>地址</th><th>操作</th></tr></thead>
          <tbody>
            {devices.map((d) => (
              <tr key={d.id}>
                <td>{d.name}</td>
                <td><code>{d.id}</code></td>
                <td>{d.online ? <span className="tag">在线</span> : <span className="muted">离线</span>}</td>
                <td>{d.source}</td>
                <td className="muted small">{d.address || "-"}</td>
                <td className="actions">
                  <button className="small-btn" type="button" onClick={() => void refreshDevice(d.id)} disabled={busy === `r:${d.id}`}>刷新智能体</button>
                  <button className="danger small-btn" type="button" onClick={() => void removeDevice(d)}>移除</button>
                </td>
              </tr>
            ))}
            {!devices.length && <tr><td colSpan={6} className="muted">暂无其他设备。连接同一中继或在“手动添加设备”中连接其他电脑。</td></tr>}
          </tbody>
        </table>
      </section>
    </div>
  );
}
