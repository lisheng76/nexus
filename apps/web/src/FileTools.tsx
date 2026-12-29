import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "./api";

type Location = { scope: "workspace" | "local" | "remote"; deviceId?: string; path: string };
type Clip = { action: "copy" | "cut"; name: string; label: string; from: Location };
type Clipboard = { clip: Clip | null; busy: boolean; select: (item: Clip | null) => void; paste: (to: Location) => Promise<boolean> };
const FileClipboard = createContext<Clipboard | null>(null);
const names = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

export function FileClipboardProvider({ children }: { children: ReactNode }) {
  const [clip, setClip] = useState<Clip | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = window.setTimeout(() => setNotice(null), 3000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  function select(item: Clip | null) { setNotice(null); setClip(item); }
  async function paste(to: Location) {
    if (!clip || busy) return false;
    setBusy(true); setNotice(null);
    try {
      const remote = clip.from.scope === "remote" || to.scope === "remote";
      const result = await api<{ name: string; warning?: string; unchanged?: boolean }>(remote ? "/api/v1/federation/files/paste" : "/api/v1/files/paste", {
        method: "POST", body: JSON.stringify({ action: clip.action, from: clip.from, to }),
      });
      if (clip.action === "cut") setClip(null);
      const verb = clip.action === "cut" ? "已移动" : "已复制";
      setNotice({ error: !!result.warning, text: result.warning || (result.unchanged ? "文件已在当前目录" : `${verb} ${result.name}`) });
      return true;
    } catch (e) {
      const message = e instanceof Error && e.message !== "Internal server error" ? e.message : "粘贴失败，请检查源文件、目标目录权限和设备连接。";
      setNotice({ error: true, text: `${message} 目标：${to.path || "工作区"}` });
      return false;
    } finally { setBusy(false); }
  }
  return <FileClipboard.Provider value={{ clip, busy, select, paste }}>
    {notice && <div role="status" className={`banner ${notice.error ? "error" : "ok"}`}>{notice.text}<button type="button" className="small-btn" onClick={() => setNotice(null)}>关闭</button></div>}
    {children}
  </FileClipboard.Provider>;
}

export function useFileTools<T extends { path: string; name: string; mtimeMs: number }>(
  entries: T[], location: Location, label: string, refresh: () => Promise<void>, disabled = false,
) {
  const { clip, busy, select, paste } = useContext(FileClipboard)!;
  const [query, setQuery] = useState("");
  const [active, setActive] = useState("");
  const row = (entry: T) => ({
    className: active === entry.path ? "selected" : "",
    "aria-selected": active === entry.path,
    onClick: () => setActive(entry.path),
  });
  const folder = useRef(0);
  useEffect(() => {
    setQuery("");
    setActive("");
    return () => { folder.current++; };
  }, [location.path, location.deviceId, location.scope]);
  const [sort, setSort] = useState(location.scope === "workspace" ? "newest" : "az");
  const term = query.trim();
  const { scope, path, deviceId } = location;
  const [matches, setMatches] = useState<T[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [limit, setLimit] = useState(250);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setMatches([]); setSearchError(""); setLimit(250);
    const ready = Boolean(term && (scope === "workspace" || path));
    setSearching(ready);
    if (!ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    const url = scope === "workspace" ? "/api/v1/files/search" : scope === "local" ? "/api/v1/fs/search"
      : `/api/v1/federation/devices/${encodeURIComponent(deviceId!)}/fs/search`;
    const timer = window.setTimeout(async () => {
      let cursor: string | null = null;
      try {
        do {
          const page: { entries: T[]; cursor: string | null } = await api(url, {
            method: "POST", signal, body: JSON.stringify({ path, query: term, cursor }),
          });
          if (signal.aborted) return;
          if (page.entries.length) setMatches(old => old.concat(page.entries));
          cursor = page.cursor;
        } while (cursor);
      } catch (e) {
        if (!signal.aborted) setSearchError(e instanceof Error ? e.message : "搜索失败");
      } finally { if (!signal.aborted) setSearching(false); }
    }, 300);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [term, path, scope, deviceId, entries, retry]);
  const parentLabel = (entry: T) => {
    if (!term) return null;
    const parent = entry.path.slice(path.length, -entry.name.length).replace(/^[\\/]+|[\\/]+$/g, "");
    return <div className="muted small" style={{ overflowWrap: "anywhere" }}>{parent || "当前目录"}</div>;
  };
  const visible = useMemo(() => {
    const sorted = [...(term ? matches : entries)].sort((a, b) => {
      if (sort === "newest" || sort === "oldest") {
        const diff = a.mtimeMs - b.mtimeMs;
        if (diff) return sort === "newest" ? -diff : diff;
      }
      return names.compare(a.name, b.name) * (sort === "za" ? -1 : 1);
    });
    return term ? sorted.slice(0, limit) : sorted;
  }, [entries, term, matches, sort, limit]);
  const choose = (entry: T, action: Clip["action"]) => select({ action, label, name: entry.name, from: { ...location, path: entry.path } });
  const actions = (entry: T) => <>
    <button type="button" className="small-btn icon-btn" disabled={busy} title="复制" aria-label="复制" onClick={() => choose(entry, "copy")}>⧉</button>
    <button type="button" className="small-btn icon-btn" disabled={busy} title="剪切" aria-label="剪切" onClick={() => choose(entry, "cut")}>✂</button>
  </>;
  const toolbar = <div className="file-tools">
    <input type="search" aria-label="按文件名搜索" placeholder="搜索当前目录及所有子目录" value={query} onChange={e => setQuery(e.target.value)} />
    <select aria-label="排序方式" value={sort} onChange={e => setSort(e.target.value)}>
      <option value="newest">修改时间 ↓ 最新</option><option value="oldest">修改时间 ↑ 最早</option>
      <option value="az">文件名 ↑ 升序</option><option value="za">文件名 ↓ 降序</option>
    </select>
    {term && <span role="status" className="muted small">{searching ? "搜索中… " : ""}已找到 {matches.length} 项</span>}
    {term && matches.length > limit && <button type="button" onClick={() => setLimit(n => n + 250)}>显示更多（{limit}/{matches.length}）</button>}
    {term && searchError && <span role="alert">{searchError} <button type="button" onClick={() => setRetry(n => n + 1)}>重新搜索</button></span>}
    {clip && <div className="file-clipboard">
      <span title={clip.from.path}>{clip.action === "cut" ? "剪切" : "复制"} · {clip.label} / {clip.name}</span>
      <button type="button" className="primary small-btn" title={disabled ? "请先打开目标目录" : `粘贴到 ${location.path || "工作区"}`} disabled={busy || disabled || (!location.path && location.scope !== "workspace")} onClick={async () => {
        const original = folder.current;
        if (await paste(location) && folder.current === original) { setQuery(""); await refresh(); }
      }}>{busy ? "传输中…" : "粘贴"}</button>
      <button type="button" className="small-btn" disabled={busy} onClick={() => select(null)}>取消</button>
    </div>}
  </div>;
  const empty = !term ? "空目录" : searching ? "正在搜索当前目录及子目录…" : searchError ? "搜索未完成" : "没有匹配的文件或文件夹";
  return { visible, active, row, actions, toolbar, parentLabel, empty };
}
