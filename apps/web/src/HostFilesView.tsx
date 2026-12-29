import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "./api";
import FileContentPanel from "./FileContentPanel";
import { useFileTools } from "./FileTools";

type Entry = { name: string; path: string; type: "file" | "dir"; size: number; mtimeMs: number };
type Listing = { path: string; entries: Entry[]; writable?: boolean };

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}
function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function isTextName(name: string): boolean {
  return /\.(txt|md|markdown|json|jsonc|js|mjs|cjs|ts|tsx|jsx|py|css|html|htm|xhtml|xml|csv|yml|yaml|toml|ini|log|sh|ps1|sql|conf|env)$/i.test(name) || !/\.[a-z0-9]{2,6}$/i.test(name);
}
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => { const s = String(reader.result || ""); resolve(s.includes(",") ? s.slice(s.indexOf(",") + 1) : s); };
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsDataURL(file);
  });
}

export default function HostFilesView({ mode }: { mode: "local" | "remote" }) {
  const [roots, setRoots] = useState<Array<{ name: string; path: string }>>([]);
  const [devices, setDevices] = useState<any[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [path, setPath] = useState("");
  const [pathInput, setPathInput] = useState<string | null>(null);
  const listing = useRef(0);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [readOnly, setReadOnly] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [selected, setSelected] = useState("");
  const [content, setContent] = useState("");
  const [draft, setDraft] = useState("");
  const [isText, setIsText] = useState(false);
  const [previewUrl, setPreviewUrl] = useState("");
  const [err, setErr] = useState(""); const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const apiBaseFor = useCallback((suffix: string, devId: string) => {
    if (mode === "local") return `/api/v1/fs/${suffix}`;
    if (!devId) throw new Error("请先选择远程设备");
    return `/api/v1/federation/devices/${encodeURIComponent(devId)}/fs/${suffix}`;
  }, [mode]);

  const apiBase = useCallback((suffix: string) => apiBaseFor(suffix, deviceId), [apiBaseFor, deviceId]);

  const loadList = useCallback(async (target?: string) => {
    const request = ++listing.current;
    setLoading(true);
    try {
      const p = target !== undefined ? target : path;
      const q = p ? `?path=${encodeURIComponent(p)}` : "";
      const res = await api<Listing>(apiBase(`list${q}`));
      if (request !== listing.current) return;
      setErr(""); setReadOnly(res.writable === false);
      setEntries(res.entries || []);
      setPath(res.path || p);
      setPathInput(null);
    } catch (e) { if (request === listing.current) setErr(errMessage(e)); }
    finally { if (request === listing.current) setLoading(false); }
  }, [apiBase, path]);

  // Mode-specific bootstrap (the component is keyed by mode in FilesView, so state never leaks between local/remote).
  useEffect(() => {
    let cancelled = false;
    const request = ++listing.current;
    setLoading(true);
    setErr("");
    setRoots([]); setEntries([]); setPath(""); setSelected(""); setPreviewUrl(""); setContent(""); setDraft("");
    if (mode === "local") {
      void (async () => {
        try {
          const r = await api<{ roots: Array<{ name: string; path: string }> }>(apiBaseFor("roots", ""));
          if (cancelled) return;
          setRoots(r.roots || []);
          if ((r.roots || []).length) {
            const target = r.roots[0].path;
            const res = await api<Listing>(apiBaseFor(`list?path=${encodeURIComponent(target)}`, ""));
            if (cancelled || request !== listing.current) return;
            setReadOnly(res.writable === false);
            setEntries(res.entries || []);
            setPath(res.path || target);
          }
        } catch (e) { if (!cancelled && request === listing.current) setErr(errMessage(e)); }
        finally { if (!cancelled && request === listing.current) setLoading(false); }
      })();
    } else {
      void (async () => {
        try {
          const d = await api<{ devices: any[] }>("/api/v1/federation/devices");
          if (cancelled) return;
          const list = [...(d.devices || [])].sort((a, b) => Number(a.online === false) - Number(b.online === false));
          setDevices(list);
          if (list.length) setDeviceId(list[0].id);
          else { setDeviceId(""); setEntries([]); setPath(""); setLoading(false); }
        } catch (e) { if (!cancelled) { setErr(errMessage(e)); setLoading(false); } }
      })();
    }
    return () => { cancelled = true; };
  }, [mode, apiBaseFor, retry]);

  // Remote device selected/changed: load that device's roots and first directory.
  useEffect(() => {
    if (mode !== "remote" || !deviceId) return;
    let cancelled = false;
    const request = ++listing.current;
    setPathInput(null); setLoading(true); setReadOnly(false);
    setErr("");
    setRoots([]); setEntries([]); setPath(""); setSelected(""); setPreviewUrl(""); setContent(""); setDraft("");
    void (async () => {
      try {
        const r = await api<{ roots: Array<{ name: string; path: string }> }>(apiBaseFor("roots", deviceId));
        if (cancelled) return;
        if (!r.roots?.length) throw new Error("设备未返回可浏览的目录，请刷新重试。");
        setRoots(r.roots || []);
        if ((r.roots || []).length) {
          const target = r.roots[0].path;
          const res = await api<Listing>(apiBaseFor(`list?path=${encodeURIComponent(target)}`, deviceId));
          if (cancelled || request !== listing.current) return;
          setReadOnly(res.writable === false);
          setEntries(res.entries || []);
          setPath(res.path || target);
        }
      } catch (e) { if (!cancelled && request === listing.current) setErr(errMessage(e)); }
      finally { if (!cancelled && request === listing.current) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [mode, deviceId, apiBaseFor]);

  async function openEntry(ent: Entry) {
    setErr(""); setMsg("");
    if (ent.type === "dir") { setSelected(""); setPreviewUrl(""); await loadList(ent.path); return; }
    setSelected(ent.path);
    setIsText(isTextName(ent.name));
    setContent(""); setDraft(""); setPreviewUrl("");
    if (isTextName(ent.name)) {
      try {
        const res = await api<{ content: string }>(apiBase(`read?path=${encodeURIComponent(ent.path)}`));
        setContent(res.content); setDraft(res.content);
      } catch (e) { setErr(errMessage(e)); }
    } else if (mode === "remote") {
      try {
        const res = await api<{ mime: string; dataBase64: string }>(apiBase(`raw?path=${encodeURIComponent(ent.path)}`));
        setPreviewUrl(`data:${res.mime || "application/octet-stream"};base64,${res.dataBase64}`);
      } catch (e) { setErr(errMessage(e)); }
    } else {
      setPreviewUrl(apiBase(`raw?path=${encodeURIComponent(ent.path)}`));
    }
  }

  async function save() {
    if (!selected) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      await api(apiBase("write"), { method: "POST", body: JSON.stringify({ path: selected, content: draft }) });
      setContent(draft); setMsg("已保存"); await loadList();
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(false); }
  }

  async function uploadFiles(files: FileList | null) {
    if (!files || !files.length) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      for (const file of Array.from(files)) {
        const dataBase64 = await fileToBase64(file);
        const target = path ? `${path.replace(/[\\/]+$/, "")}/${file.name}` : file.name;
        await api(apiBase("upload"), { method: "POST", body: JSON.stringify({ path: target, dataBase64 }) });
      }
      setMsg(`已上传 ${files.length} 个文件`); await loadList();
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(false); }
  }

  async function mkdir() {
    const name = prompt("文件夹名称");
    if (!name || !name.trim()) return;
    try {
      const target = path ? `${path.replace(/[\\/]+$/, "")}${path.includes("\\") ? "\\" : "/"}${name.trim()}` : name.trim();
      await api(apiBase("mkdir"), { method: "POST", body: JSON.stringify({ path: target }) });
      await loadList();
    } catch (e) { setErr(errMessage(e)); }
  }

  async function remove(ent: Entry) {
    if (!confirm(`删除 ${ent.path}？`)) return;
    try {
      await api(apiBase("delete"), { method: "POST", body: JSON.stringify({ path: ent.path, recursive: ent.type === "dir" }) });
      if (selected === ent.path) { setSelected(""); setPreviewUrl(""); }
      setMsg("已删除"); await loadList();
    } catch (e) { setErr(errMessage(e)); }
  }

  async function downloadEntry(ent: Entry) {
    setErr(""); setMsg("");
    try {
      const res = await api<{ name: string; mime: string; dataBase64: string }>(apiBase(`archive?path=${encodeURIComponent(ent.path)}`));
      const bin = atob(res.dataBase64 || "");
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: res.mime || "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.name || ent.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) { setErr(errMessage(e)); }
  }

  async function shareSelected(): Promise<string | null> {
    if (!selected) return null;
    setErr(""); setMsg("");
    try {
      const res = await api<{ shareUrl: string }>(apiBase("share"), { method: "POST", body: JSON.stringify({ path: selected }) });
      return `${window.location.origin}${res.shareUrl}`;
    } catch (e) { setErr(errMessage(e)); return null; }
  }

  async function rename(ent: Entry) {
    const name = prompt("新名称", ent.name);
    if (!name || !name.trim() || name.trim() === ent.name) return;
    try {
      const sep = ent.path.includes("\\") ? "\\" : "/";
      const to = ent.path.slice(0, ent.path.length - ent.name.length) + name.trim();
      await api(apiBase("move"), { method: "POST", body: JSON.stringify({ from: ent.path, to }) });
      setMsg("已重命名"); await loadList();
    } catch (e) { setErr(errMessage(e)); }
  }

  const selectedEntry = selected ? entries.find((e) => e.path === selected) || null : null;
  const home = roots.find(r => r.name === "主目录");
  const blockWrite = !path || loading || pathInput !== null || readOnly;
  const tools = useFileTools(entries, { scope: mode, path, deviceId }, mode === "local" ? "本机" : devices.find(d => d.id === deviceId)?.name || deviceId, () => loadList(path), blockWrite);
  const parent = path.replace(/[\\/]+$/, "").replace(/[^\\/]+$/, "");
  function navigate(dir: string) { setSelected(""); void loadList(dir); }

  return (
    <div className="stack host-files-page">
      {err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
      {msg && <div className="banner ok">{msg}</div>}
      {mode === "remote" && (
        <div className="inline-form wrap">
          <label>远程设备 <select value={deviceId} onChange={(e) => setDeviceId(e.target.value)}><option value="" disabled>选择设备</option>{devices.map((d) => <option key={d.id} value={d.id}>{d.name || d.id}{d.online === false ? "（离线）" : ""}</option>)}</select></label>
        </div>
      )}
      <div className="inline-form wrap">
        <label>路径 <input value={pathInput ?? path} onChange={(e) => { listing.current++; setLoading(false); setPathInput(e.target.value); }} style={{ minWidth: 240 }} onKeyDown={(e) => { if (e.key === "Enter") navigate(pathInput ?? path); }} /></label>
        <button type="button" onClick={() => navigate(pathInput ?? path)}>打开</button>
        <button type="button" disabled={!parent} onClick={() => navigate(parent)}>上一级</button>
        {roots.map((r) => <button key={r.path} type="button" className="small-btn" onClick={() => { setSelected(""); setPreviewUrl(""); void loadList(r.path); }}>{r.name}</button>)}
        <label className="attach-btn" aria-disabled={blockWrite}>上传文件<input type="file" multiple hidden disabled={blockWrite} onChange={(e) => { void uploadFiles(e.target.files); e.target.value = ""; }} /></label>
        <button type="button" disabled={blockWrite} onClick={() => void mkdir()}>新建文件夹</button>
        <button type="button" disabled={loading} onClick={() => {
          if (path) void loadList();
          else { setDeviceId(""); setRetry(n => n + 1); }
        }}>刷新</button>
      </div>
      <div className={`files-layout${selected ? "" : " no-preview"}`}>
      <section className="card files-list-card">
        {readOnly && path && <div className="banner" role="status">
          当前目录 {path} 只读，请进入可写目录后再粘贴。
          {home && home.path !== path && <button type="button" className="small-btn" onClick={() => navigate(home.path)}>打开主目录</button>}
        </div>}
        {tools.toolbar}
        <table className="table files-table">
          <thead><tr><th>名称</th><th>类型 / 大小</th><th>修改时间</th><th></th></tr></thead>
          <tbody>
            {tools.visible.map((ent) => (
              <tr key={ent.path} {...tools.row(ent)}>
                <td>
                  <button type="button" className="file-select" aria-label={`选中 ${ent.name}`} title="选中并显示操作">{ent.type === "dir" ? "📁" : "📄"}</button>
                  <button type="button" className="link-btn" onClick={() => void openEntry(ent)}>{ent.name}</button>
                  {tools.parentLabel(ent)}
                  <div className="file-row-date muted small">{new Date(ent.mtimeMs).toLocaleString()}</div>
                </td>
                <td className="muted">{ent.type === "dir" ? "目录" : fmtSize(ent.size)}</td>
                <td className="muted small">{new Date(ent.mtimeMs).toLocaleString()}</td>
                <td className="files-row-actions">
                  {tools.active === ent.path && <>
                  {tools.actions(ent)}
                  {mode === "local"
                    ? <a className="button-link small-link-btn icon-btn" href={`${apiBase("download")}?path=${encodeURIComponent(ent.path)}`} title={ent.type === "dir" ? "打包下载" : "下载"} aria-label={ent.type === "dir" ? "打包下载" : "下载"}>⬇</a>
                    : <button className="small-btn icon-btn" type="button" onClick={() => void downloadEntry(ent)} title={ent.type === "dir" ? "打包下载" : "下载"} aria-label={ent.type === "dir" ? "打包下载" : "下载"}>⬇</button>}
                  <button className="small-btn icon-btn" type="button" disabled={blockWrite} onClick={() => void rename(ent)} title="重命名" aria-label="重命名">✎</button>
                  <button className="danger small-btn icon-btn" type="button" disabled={blockWrite} onClick={() => void remove(ent)} title="删除" aria-label="删除">🗑</button>
                  </>}
                </td>
              </tr>
            ))}
            {loading && <tr><td colSpan={4} className="muted" role="status">{mode === "remote" && !deviceId ? "正在获取设备列表…" : "正在加载目录…"}</td></tr>}
            {!loading && !tools.visible.length && <tr><td colSpan={4} className="muted">{path ? tools.empty : err ? "加载失败，请刷新重试" : mode === "remote" && !devices.length ? "暂无关联设备，请刷新重试" : "请选择目录"}</td></tr>}
          </tbody>
        </table>
      </section>
      {selected && (
        <FileContentPanel
          key={`${deviceId}:${selected}`}
          path={selected}
          name={selected.split(/[\\/]/).pop() || selected}
          isText={isText}
          content={content}
          draft={draft}
          onDraftChange={setDraft}
          onSave={() => void save()}
          saving={busy}
          downloadHref={mode === "local" ? `${apiBase("download")}?path=${encodeURIComponent(selected)}` : undefined}
          onDownload={mode === "remote" && selectedEntry ? () => void downloadEntry(selectedEntry) : undefined}
          webPreviewEndpoint={apiBase("preview")}
          previewUrl={isText ? undefined : (previewUrl || undefined)}
          onShare={shareSelected}
          onClose={() => { setSelected(""); setContent(""); setDraft(""); setPreviewUrl(""); }}
        />
      )}
      </div>
    </div>
  );
}
