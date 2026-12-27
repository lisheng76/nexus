import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "./api";
import FilePreview from "./FilePreview";
import HostFilesView from "./HostFilesView";
import { copyText } from "./clipboard";

type FileEntry = { name: string; path: string; type: "file" | "dir"; size: number; mtimeMs: number };
type Snapshot = { id: string; label: string; fileCount: number; totalBytes: number; createdAt: string };

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}
function isTextName(name: string): boolean {
  return /\.(txt|md|markdown|json|jsonc|js|mjs|cjs|ts|tsx|jsx|py|css|html|htm|xml|csv|yml|yaml|toml|ini|log|sh|ps1|sql)$/i.test(name);
}
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || "");
      resolve(s.includes(",") ? s.slice(s.indexOf(",") + 1) : s);
    };
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsDataURL(file);
  });
}
function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function WorkspaceFiles() {
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [content, setContent] = useState("");
  const [draft, setDraft] = useState("");
  const [isText, setIsText] = useState(false);
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [showSnapshots, setShowSnapshots] = useState(false);
  const [preview, setPreview] = useState(false);
  const [shareUrl, setShareUrl] = useState("");
  const [shareBusy, setShareBusy] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setFullscreen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen]);

  const load = useCallback(async (dir: string) => {
    try {
      const res = await api<{ path: string; entries: FileEntry[] }>(`/api/v1/files?path=${encodeURIComponent(dir)}`);
      setEntries([...res.entries].sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1)));
      setPath(res.path);
    } catch (e) { setError(errMessage(e)); }
  }, []);
  const loadSnapshots = useCallback(async () => {
    try { setSnapshots((await api<{ snapshots: Snapshot[] }>("/api/v1/files/snapshots")).snapshots); } catch { /* ignore */ }
  }, []);
  useEffect(() => { void load(""); void loadSnapshots(); }, [load, loadSnapshots]);

  async function openEntry(ent: FileEntry) {
    setError(""); setMsg("");
    setPreview(false); setShareUrl(""); setFullscreen(false);
    if (ent.type === "dir") {
      setSelected("");
      await load(ent.path);
      return;
    }
    setSelected(ent.path);
    setIsText(isTextName(ent.name));
    if (isTextName(ent.name)) {
      try {
        const res = await api<{ content: string }>(`/api/v1/files/read?path=${encodeURIComponent(ent.path)}`);
        setContent(res.content); setDraft(res.content);
      } catch (e) { setError(errMessage(e)); setContent(""); setDraft(""); }
    } else {
      setContent(""); setDraft("");
    }
  }

  async function save() {
    if (!selected) return;
    setBusy(true); setError(""); setMsg("");
    try {
      await api("/api/v1/files/write", { method: "POST", body: JSON.stringify({ path: selected, content: draft }) });
      setContent(draft); setMsg("已保存"); await load(path); await loadSnapshots();
    } catch (e) { setError(errMessage(e)); }
    finally { setBusy(false); }
  }

  async function uploadFiles(files: FileList | null) {
    if (!files || !files.length) return;
    setBusy(true); setError(""); setMsg("");
    try {
      for (const file of Array.from(files)) {
        const dataBase64 = await fileToBase64(file);
        const target = path ? `${path}/${file.name}` : file.name;
        await api("/api/v1/files/upload", { method: "POST", body: JSON.stringify({ path: target, name: file.name, dataBase64 }) });
      }
      setMsg(`已上传 ${files.length} 个文件`);
      await load(path);
    } catch (e) { setError(errMessage(e)); }
    finally { setBusy(false); }
  }

  async function mkdir() {
    const name = prompt("新文件夹名称");
    if (!name || !name.trim()) return;
    const target = path ? `${path}/${name.trim()}` : name.trim();
    try { await api("/api/v1/files/mkdir", { method: "POST", body: JSON.stringify({ path: target }) }); await load(path); }
    catch (e) { setError(errMessage(e)); }
  }

  async function rename(ent: FileEntry) {
    const name = prompt("新名称", ent.name);
    if (!name || !name.trim() || name.trim() === ent.name) return;
    setError(""); setMsg("");
    try {
      const to = ent.path.slice(0, ent.path.length - ent.name.length) + name.trim();
      await api("/api/v1/files/move", { method: "POST", body: JSON.stringify({ from: ent.path, to }) });
      if (selected === ent.path) { setSelected(""); setContent(""); setDraft(""); setPreview(false); setShareUrl(""); setFullscreen(false); }
      setMsg("已重命名");
      await load(path);
    } catch (e) { setError(errMessage(e)); }
  }

  async function remove(ent: FileEntry) {
    if (!confirm(`删除 ${ent.path}？`)) return;
    try {
      await api("/api/v1/files/delete", { method: "POST", body: JSON.stringify({ path: ent.path }) });
      if (selected === ent.path) { setSelected(""); setContent(""); setDraft(""); }
      await load(path); await loadSnapshots();
    } catch (e) { setError(errMessage(e)); }
  }

  async function shareFile() {
    if (!selected || shareBusy) return;
    setShareBusy(true); setError(""); setMsg("");
    try {
      const res = await api<{ token: string; shareUrl: string }>("/api/v1/files/share", { method: "POST", body: JSON.stringify({ path: selected }) });
      const url = `${window.location.origin}${res.shareUrl}`;
      setShareUrl(url);
      const ok = await copyText(url);
      setMsg(ok ? "分享链接已复制" : "已生成分享链接");
    } catch (e) { setError(errMessage(e)); }
    finally { setShareBusy(false); }
  }

  const crumbs = path ? path.split("/") : [];
  const rawUrl = selected ? `/api/v1/files/raw?path=${encodeURIComponent(selected)}` : "";
  const isWebFile = !!selected && /\.(html?|xhtml)$/i.test(selected);

  return (
    <div className="files-layout">
      <section className="card files-list-card">
        <div className="card-head">
          <div className="crumbs">
            <button type="button" className={!path ? "active" : ""} onClick={() => { setSelected(""); void load(""); }}>工作区</button>
            {crumbs.map((c, i) => (
              <span key={i}><span className="muted">/</span> <button type="button" onClick={() => { setSelected(""); void load(crumbs.slice(0, i + 1).join("/")); }}>{c}</button></span>
            ))}
          </div>
        </div>
        <div className="inline-form wrap">
          <label className="attach-btn">上传文件<input type="file" multiple hidden onChange={(e) => { void uploadFiles(e.target.files); e.target.value = ""; }} /></label>
          <button type="button" onClick={mkdir}>新建文件夹</button>
          <button type="button" onClick={() => { setShowSnapshots((v) => !v); void loadSnapshots(); }}>快照 ({snapshots.length})</button>
          <button type="button" onClick={() => void load(path)}>刷新</button>
        </div>
        {showSnapshots && (
          <div className="snapshot-list">
            {snapshots.slice(0, 10).map((s) => (
              <div key={s.id} className="muted small">{s.createdAt.slice(0, 19).replace("T", " ")} · {s.label} · {s.fileCount} 文件 · {fmtSize(s.totalBytes)}</div>
            ))}
            {!snapshots.length && <div className="muted small">暂无快照</div>}
          </div>
        )}
        <table className="table files-table">
          <thead><tr><th>名称</th><th>类型 / 大小</th><th>修改时间</th><th></th></tr></thead>
          <tbody>
            {entries.map((ent) => (
              <tr key={ent.path} className={selected === ent.path ? "selected" : ""}>
                <td>
                  <button type="button" className="link-btn" onClick={() => void openEntry(ent)}>{ent.type === "dir" ? "📁" : "📄"} {ent.name}</button>
                  <div className="file-row-date muted small">{new Date(ent.mtimeMs).toLocaleString()}</div>
                </td>
                <td className="muted">{ent.type === "dir" ? "目录" : fmtSize(ent.size)}</td>
                <td className="muted small">{new Date(ent.mtimeMs).toLocaleString()}</td>
                <td className="files-row-actions">
                  <a className="button-link small-link-btn icon-btn" href={`/api/v1/files/download?path=${encodeURIComponent(ent.path)}`} title={ent.type === "dir" ? "打包下载" : "下载"} aria-label={ent.type === "dir" ? "打包下载" : "下载"}>⬇</a>
                  <button type="button" className="small-btn icon-btn" title="重命名" aria-label="重命名" onClick={() => void rename(ent)}>✎</button>
                  <button type="button" className="danger small-btn icon-btn" title="删除" aria-label="删除" onClick={() => void remove(ent)}>🗑</button>
                </td>
              </tr>
            ))}
            {!entries.length && <tr><td colSpan={4} className="muted">空目录</td></tr>}
          </tbody>
        </table>
      </section>
      <section className={`card files-preview-card${fullscreen ? " content-panel-fullscreen" : ""}`}>
        {error && <div className="banner error">{error}<button className="small-btn" type="button" onClick={() => setError("")}>关闭</button></div>}
        {msg && <div className="banner ok">{msg}</div>}
        {!selected && <div className="muted pad">选择文件查看或编辑</div>}
        {selected && (
          <>
            <div className="card-head">
              <h3>{selected}</h3>
              <div className="actions">
                {isWebFile && <button type="button" onClick={() => setPreview((v) => !v)}>{preview ? "返回编辑" : "预览"}</button>}
                {isWebFile && <button type="button" onClick={() => void shareFile()} disabled={shareBusy}>{shareBusy ? "生成中…" : "分享"}</button>}
                <a className="button-link" href={`/api/v1/files/download?path=${encodeURIComponent(selected)}`}>下载</a>
                {isText && <button className="primary" type="button" onClick={() => void save()} disabled={busy || draft === content}>{busy ? "保存中…" : "保存"}</button>}
                <button type="button" onClick={() => setFullscreen((v) => !v)}>{fullscreen ? "退出全屏" : "全屏"}</button>
              </div>
            </div>
            {shareUrl && (
              <div className="inline-form wrap">
                <input readOnly value={shareUrl} onFocus={(e) => e.currentTarget.select()} style={{ minWidth: 280, flex: 1 }} />
                <button type="button" onClick={() => { void (async () => { const ok = await copyText(shareUrl); setMsg(ok ? "分享链接已复制" : "复制失败，请手动复制"); })(); }}>复制链接</button>
                <a className="button-link" href={shareUrl} target="_blank" rel="noreferrer">打开链接</a>
                <button type="button" onClick={() => { setShareUrl(""); setMsg(""); }}>关闭</button>
              </div>
            )}
            {isWebFile && preview && <iframe className="file-preview-html files-html-preview" sandbox="" src={rawUrl} title={selected} />}
            {isText && !(isWebFile && preview) && <textarea className="file-editor" value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} />}
            {!isText && <FilePreview block={{ id: "", name: selected.split("/").pop() || selected, mime: "", size: 0, path: selected }} url={rawUrl} />}
          </>
        )}
      </section>
    </div>
  );
}

export default function FilesView({ user }: { user: { role: string } }) {
  const role = user?.role || "user";
  const isManager = role === "superadmin" || role === "admin";
  const [mode, setMode] = useState<"workspace" | "local" | "remote">("workspace");
  return (
    <div className="stack files-page">
      <div className="tabs compact">
        <button type="button" className={mode === "workspace" ? "active" : ""} onClick={() => setMode("workspace")}>工作区文件</button>
        {isManager && <button type="button" className={mode === "local" ? "active" : ""} onClick={() => setMode("local")}>本机文件</button>}
        {role === "superadmin" && <button type="button" className={mode === "remote" ? "active" : ""} onClick={() => setMode("remote")}>设备文件</button>}
      </div>
      {mode === "workspace" && <WorkspaceFiles />}
      {mode === "local" && isManager && <HostFilesView key="local" mode="local" />}
      {mode === "remote" && role === "superadmin" && <HostFilesView key="remote" mode="remote" />}
    </div>
  );
}
