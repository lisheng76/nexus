import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "./api";
import FileContentPanel from "./FileContentPanel";
import HostFilesView from "./HostFilesView";
import { FileClipboardProvider, useFileTools } from "./FileTools";

type FileEntry = { name: string; path: string; type: "file" | "dir"; size: number; mtimeMs: number };
type Snapshot = { id: string; label: string; fileCount: number; totalBytes: number; createdAt: string };

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}
function isTextName(name: string): boolean {
  return /\.(txt|md|markdown|json|jsonc|js|mjs|cjs|ts|tsx|jsx|py|css|html|htm|xhtml|xml|csv|yml|yaml|toml|ini|log|sh|ps1|sql)$/i.test(name);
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

  const listing = useRef(0);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async (dir: string) => {
    const request = ++listing.current;
    setLoading(true);
    try {
      const res = await api<{ path: string; entries: FileEntry[] }>(`/api/v1/files?path=${encodeURIComponent(dir)}`);
      if (request !== listing.current) return;
      setEntries(res.entries);
      setPath(res.path);
    } catch (e) { if (request === listing.current) setError(errMessage(e)); }
    finally { if (request === listing.current) setLoading(false); }
  }, []);
  const loadSnapshots = useCallback(async () => {
    try { setSnapshots((await api<{ snapshots: Snapshot[] }>("/api/v1/files/snapshots")).snapshots); } catch { /* ignore */ }
  }, []);
  useEffect(() => { void load(""); void loadSnapshots(); }, [load, loadSnapshots]);

  async function openEntry(ent: FileEntry) {
    setError(""); setMsg("");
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
      if (selected === ent.path) { setSelected(""); setContent(""); setDraft(""); }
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

  async function shareFile(): Promise<string | null> {
    if (!selected) return null;
    setError(""); setMsg("");
    try {
      const res = await api<{ token: string; shareUrl: string }>("/api/v1/files/share", { method: "POST", body: JSON.stringify({ path: selected }) });
      return `${window.location.origin}${res.shareUrl}`;
    } catch (e) { setError(errMessage(e)); return null; }
  }

  const tools = useFileTools(entries, { scope: "workspace", path }, "工作区", () => load(path), loading);
  const crumbs = path ? path.split("/") : [];
  const rawUrl = selected ? `/api/v1/files/raw?path=${encodeURIComponent(selected)}` : "";

  return (
    <div className="stack files-workspace">
      {!selected && error && <div className="banner error">{error}<button className="small-btn" type="button" onClick={() => setError("")}>关闭</button></div>}
      {!selected && msg && <div className="banner ok">{msg}<button className="small-btn" type="button" onClick={() => setMsg("")}>关闭</button></div>}
      <div className={`files-layout${selected ? "" : " no-preview"}`}>
      <section className="card files-list-card">
        <div className="files-toolbar">
          <div className="crumbs">
            <button type="button" className={!path ? "active" : ""} onClick={() => { setSelected(""); void load(""); }}>工作区</button>
            {crumbs.map((c, i) => (
              <span key={i}><span className="muted">/</span> <button type="button" onClick={() => { setSelected(""); void load(crumbs.slice(0, i + 1).join("/")); }}>{c}</button></span>
            ))}
          </div>
          <div className="files-toolbar-actions">
            <label className="attach-btn">上传文件<input type="file" multiple hidden onChange={(e) => { void uploadFiles(e.target.files); e.target.value = ""; }} /></label>
            <button type="button" onClick={mkdir}>新建文件夹</button>
            <button type="button" onClick={() => { setShowSnapshots((v) => !v); void loadSnapshots(); }}>快照 ({snapshots.length})</button>
            <button type="button" onClick={() => void load(path)}>刷新</button>
          </div>
        </div>
        {tools.toolbar}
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
                  <a className="button-link small-link-btn icon-btn" href={`/api/v1/files/download?path=${encodeURIComponent(ent.path)}`} title={ent.type === "dir" ? "打包下载" : "下载"} aria-label={ent.type === "dir" ? "打包下载" : "下载"}>⬇</a>
                  <button type="button" className="small-btn icon-btn" title="重命名" aria-label="重命名" onClick={() => void rename(ent)}>✎</button>
                  <button type="button" className="danger small-btn icon-btn" title="删除" aria-label="删除" onClick={() => void remove(ent)}>🗑</button>
                  </>}
                </td>
              </tr>
            ))}
            {!tools.visible.length && <tr><td colSpan={4} className="muted">{tools.empty}</td></tr>}
          </tbody>
        </table>
      </section>
      {selected && (
        <FileContentPanel
          key={selected}
          path={selected}
          name={selected.split("/").pop() || selected}
          isText={isText}
          content={content}
          draft={draft}
          onDraftChange={setDraft}
          onSave={() => void save()}
          saving={busy}
          downloadHref={`/api/v1/files/download?path=${encodeURIComponent(selected)}`}
          webPreviewEndpoint="/api/v1/files/preview"
          previewUrl={!isText ? rawUrl : undefined}
          onShare={shareFile}
          onClose={() => { setSelected(""); setContent(""); setDraft(""); }}
          error={error}
          msg={msg}
          onClearError={() => setError("")}
          onClearMsg={() => setMsg("")}
        />
      )}
      </div>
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
      <FileClipboardProvider>
      {mode === "workspace" && <WorkspaceFiles />}
      {mode === "local" && isManager && <HostFilesView key="local" mode="local" />}
      {mode === "remote" && role === "superadmin" && <HostFilesView key="remote" mode="remote" />}
      </FileClipboardProvider>
    </div>
  );
}
