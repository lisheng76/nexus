import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "./api";

type DshInstalledPlugin = {
  name: string;
  version: string;
  description: string;
  repository?: string;
  homepage?: string;
  hasBundle: boolean;
  bundlePatch?: string;
  installed: boolean;
  selected: boolean;
  enabled: boolean;
  core: boolean;
  protected: boolean;
  hasClient: boolean;
  availability: string;
};

type DshCompatibility = {
  level: "compatible" | "incompatible" | "unknown";
  installable: boolean;
  summary: string;
  reasons: string[];
  warnings: string[];
  runtimeVersion?: string;
  packageVersion?: string;
  enginesDsh?: string;
  platforms?: string[];
  category?: string;
};

type DshStatus = {
  available: boolean;
  bin: string | null;
  version: string;
  dshHome: string;
  profile: string;
  profiles: string[];
  config: { profile: string; sources: string[]; proxy: string; npmRegistry: string };
  proxyEffective: string;
  installed: Array<DshInstalledPlugin & { compatibility?: DshCompatibility }>;
  compatibility: { nexusPlugins: string; dshPlugins: string; usage: string; preflight?: string };
};

type DshMarketEntry = {
  name: string;
  slug?: string;
  title: string;
  description: string;
  author: string;
  category: string;
  version: string;
  installSpec: string;
  registry?: string;
  tags: string[];
  features: string[];
  repo?: string;
  homepage?: string;
  stars?: number;
  forks?: number;
  verified?: boolean;
  updatedAt?: string;
  installed?: boolean;
  installedVersion?: string;
  source?: "hub" | "format1";
  compatibility?: DshCompatibility;
};

type MarketResponse = {
  source: string;
  format: string;
  title: string;
  description: string;
  categories: Array<{ id: string; title: string }>;
  fetchedAt: number;
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  entries: DshMarketEntry[];
  sources: string[];
  compatFilter?: "compatible" | "all";
  scanned?: number;
  matched?: number;
};

const DEFAULT_SOURCE = "https://api.dsh-plugin.org/plugins.zh.json";

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

export default function DshMarketPanel() {
  const [status, setStatus] = useState<DshStatus | null>(null);
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [sort, setSort] = useState("relevance");
  const [compatFilter, setCompatFilter] = useState<"compatible" | "all">("compatible");
  const [source, setSource] = useState("");
  const [market, setMarket] = useState<MarketResponse | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [loadingMarket, setLoadingMarket] = useState(false);
  const [busyKey, setBusyKey] = useState("");
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [showConfig, setShowConfig] = useState(false);
  const [profileDraft, setProfileDraft] = useState("headless");
  const [sourcesDraft, setSourcesDraft] = useState(DEFAULT_SOURCE);
  const [proxyDraft, setProxyDraft] = useState("");
  const [registryDraft, setRegistryDraft] = useState("https://registry.npmjs.org/");
  const marketRequest = useRef(0);

  const loadStatus = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const res = await api<DshStatus>("/api/v1/admin/plugins/dsh/status");
      setStatus(res);
      setProfileDraft(res.config.profile);
      setSourcesDraft(res.config.sources.join("\n"));
      setProxyDraft(res.config.proxy);
      setRegistryDraft(res.config.npmRegistry || "https://registry.npmjs.org/");
      setSource((cur) => (cur && res.config.sources.includes(cur) ? cur : res.config.sources[0] || ""));
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  const loadMarket = useCallback(async (opts: { query?: string; category?: string; sort?: string; source?: string; compat?: "compatible" | "all"; refresh?: boolean } = {}) => {
    const activeSource = opts.source ?? source;
    const requestId = ++marketRequest.current;
    setLoadingMarket(true);
    try {
      const params = new URLSearchParams();
      if (activeSource) params.set("source", activeSource);
      const query = opts.query ?? q;
      if (query.trim()) params.set("q", query.trim());
      const cat = opts.category ?? category;
      if (cat) params.set("category", cat);
      params.set("sort", opts.sort ?? sort);
      params.set("compat", opts.compat ?? compatFilter);
      params.set("limit", "24");
      if (opts.refresh) params.set("refresh", "1");
      const res = await api<MarketResponse>(`/api/v1/admin/plugins/dsh/market?${params.toString()}`);
      if (requestId === marketRequest.current) setMarket(res);
    } catch (e) {
      if (requestId === marketRequest.current) setErr(errMessage(e));
    } finally {
      if (requestId === marketRequest.current) setLoadingMarket(false);
    }
  }, [q, category, sort, source, compatFilter]);

  useEffect(() => { void loadStatus(); }, [loadStatus]);

  useEffect(() => {
    if (!source) return;
    const timer = setTimeout(() => { void loadMarket({ source }); }, 250);
    return () => clearTimeout(timer);
  }, [source, q, category, sort, compatFilter, loadMarket]);

  async function saveConfig(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setMsg(""); setBusyKey("config");
    try {
      const res = await api<{ config: DshStatus["config"] }>("/api/v1/admin/plugins/dsh/config", {
        method: "PUT",
        body: JSON.stringify({ profile: profileDraft, sources: sourcesDraft, proxy: proxyDraft, npmRegistry: registryDraft }),
      });
      setShowConfig(false);
      setMsg("DeepSeek Harness 插件市场设置已保存");
      await loadStatus();
      const nextSource = res.config.sources[0] || "";
      setSource(nextSource);
      await loadMarket({ source: nextSource, refresh: true });
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusyKey(""); }
  }

  async function install(entry: DshMarketEntry) {
    setErr(""); setMsg(""); setBusyKey(`install:${entry.name}`);
    try {
      const res = await api<{ status: DshStatus }>("/api/v1/admin/plugins/dsh/install", {
        method: "POST",
        body: JSON.stringify({
          name: entry.name,
          version: entry.version,
          spec: entry.installSpec,
          source: entry.source,
          category: entry.category,
          registry: entry.registry,
        }),
      });
      setStatus(res.status);
      setMsg(`已安装 DSH 插件 ${entry.title || entry.name}，DeepSeek Harness 智能体下次运行即可加载使用`);
      await loadMarket({ source });
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusyKey(""); }
  }

  async function uninstall(name: string) {
    if (!confirm(`从 DeepSeek Harness profile 卸载 DSH 插件 ${name}？`)) return;
    setErr(""); setMsg(""); setBusyKey(`uninstall:${name}`);
    try {
      const res = await api<{ status: DshStatus }>("/api/v1/admin/plugins/dsh/uninstall", { method: "POST", body: JSON.stringify({ name }) });
      setStatus(res.status);
      setMsg(`已卸载 DSH 插件 ${name}`);
      await loadMarket({ source });
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusyKey(""); }
  }

  async function toggle(name: string, enabled: boolean) {
    setErr(""); setMsg(""); setBusyKey(`toggle:${name}`);
    try {
      const res = await api<{ status: DshStatus }>("/api/v1/admin/plugins/dsh/toggle", { method: "POST", body: JSON.stringify({ name, enabled }) });
      setStatus(res.status);
      setMsg(`${enabled ? "已启用" : "已停用"} DSH 插件 ${name}`);
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusyKey(""); }
  }

  const categoryTitle = (id: string) => market?.categories.find((c) => c.id === id)?.title || id;
  const busy = !!busyKey;

  return (
    <div className="stack">
      {err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}>
          <div style={{ maxWidth: 760 }}>
            <h3>DeepSeek Harness 插件市场</h3>
            <p className="muted small">
              浏览并安装 DSH 插件市场（社区 DSH Plugin Hub / 官方 format 1 索引）中的插件。安装后的 DSH 插件进入所选 DeepSeek Harness profile（默认 <code>headless</code>），由 Nexus 内的「DeepSeek Harness」智能体加载使用。
            </p>
            <p className="muted small">
              <b>兼容性说明：</b>Nexus 外部插件与 DSH 插件都基于 Cordis，但并非完全兼容。{status?.compatibility?.dshPlugins || "DSH 插件依赖 @deepseek-ai/dsh-* 宿主服务及 dsh.client 浏览器半部，不能直接作为 Nexus 原生插件加载。"}
            </p>
            <p className="muted small">
              <b>安装前兼容性预检：</b>{status?.compatibility?.preflight || "安装前会检查插件 package.json 的 DSH 版本/Node 版本/平台要求、dsh.bundle、headless 宿主服务依赖与 Web UI 情况；默认只允许兼容当前系统的插件安装。"}
            </p>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="small-btn" onClick={() => void loadStatus()} disabled={loadingStatus}>{loadingStatus ? "检测中…" : "重新检测"}</button>
            <button type="button" className="small-btn" onClick={() => setShowConfig((v) => !v)}>{showConfig ? "收起设置" : "市场设置"}</button>
          </div>
        </div>
        <div className="muted small" style={{ marginTop: 8, display: "flex", gap: 16, flexWrap: "wrap" }}>
          <span>DSH CLI：{status?.available ? <b>{status.version || "已安装"}</b> : <b style={{ color: "#b42318" }}>未检测到</b>}</span>
          <span>Profile：<b>{status?.profile || "headless"}</b></span>
          <span>已安装 DSH 插件：<b>{status ? status.installed.filter((p) => !p.core && p.installed).length : 0}</b></span>
          {status?.proxyEffective && <span>索引代理：<b>{status.proxyEffective}</b></span>}
        </div>
        {status && !status.available && (
          <div className="banner warn" style={{ marginTop: 10 }}>
            未找到 <code>dsh</code> 命令。请先安装 DeepSeek Harness CLI（<code>npm i -g @deepseek-ai/dsh</code>），或确认 dsh 在网关用户的 PATH / npm 全局目录中。
          </div>
        )}
        {showConfig && (
          <form className="form grid2" style={{ marginTop: 12 }} onSubmit={saveConfig}>
            <label>DeepSeek Harness profile
              <input list="nexus-dsh-profiles" value={profileDraft} onChange={(e) => setProfileDraft(e.target.value)} placeholder="headless" required />
              <datalist id="nexus-dsh-profiles">
                {(status?.profiles || []).map((p) => <option key={p} value={p} />)}
              </datalist>
            </label>
            <label>网络代理（可选，用于拉取市场索引与安装插件）
              <input value={proxyDraft} onChange={(e) => setProxyDraft(e.target.value)} placeholder="http://127.0.0.1:7897（留空则自动检测/环境变量）" />
            </label>
            <label>npm registry（可选，用于安装前读取插件 package.json 做兼容性预检）
              <input value={registryDraft} onChange={(e) => setRegistryDraft(e.target.value)} placeholder="https://registry.npmjs.org/" />
            </label>
            <label style={{ gridColumn: "1 / -1" }}>插件索引源（每行一个 URL；支持 DSH Plugin Hub 目录 JSON 与官方 format 1 索引 JSON）
              <textarea rows={3} value={sourcesDraft} onChange={(e) => setSourcesDraft(e.target.value)} placeholder={DEFAULT_SOURCE} required />
            </label>
            <div className="form-actions" style={{ gridColumn: "1 / -1", display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button className="primary" type="submit" disabled={busy}>{busyKey === "config" ? "保存中…" : "保存市场设置"}</button>
              <button type="button" onClick={() => setSourcesDraft(DEFAULT_SOURCE)}>恢复默认索引源</button>
            </div>
          </form>
        )}
      </section>

      <section className="card">
        <h3>已安装的 DSH 插件（profile: {status?.profile || "headless"}）</h3>
        {status && status.installed.length === 0 && <div className="muted small">该 DSH profile 尚未安装插件。</div>}
        {status && status.installed.length > 0 && (
          <table className="table">
            <thead><tr><th>插件</th><th>版本</th><th>类型</th><th>启用</th><th></th></tr></thead>
            <tbody>
              {status.installed.map((p) => (
                <tr key={p.name}>
                  <td>
                    <b>{p.name}</b>
                    {p.description && <div className="muted small">{p.description}</div>}
                    {p.repository && <div className="muted small"><a href={p.repository} target="_blank" rel="noreferrer">源码仓库</a></div>}
                    {p.compatibility?.warnings?.map((w, i) => <div key={i} className="small" style={{ color: "#8a6d3b" }}>{w}</div>)}
                    {p.compatibility?.reasons?.map((r, i) => <div key={i} className="small" style={{ color: "#b42318" }}>{r}</div>)}
                  </td>
                  <td>{p.version || "-"}</td>
                  <td className="small">
                    {p.core ? "DSH 核心 bundle" : p.hasBundle ? "DSH bundle" : "普通依赖"}
                    {p.hasClient && <div className="muted small">含浏览器半部</div>}
                  </td>
                  <td>
                    {p.protected
                      ? <span className="muted small">{p.enabled ? "已启用" : "未启用"}</span>
                      : <input type="checkbox" checked={p.enabled} disabled={busy} onChange={() => void toggle(p.name, !p.enabled)} />}
                  </td>
                  <td>
                    {!p.protected && (
                      <button className="danger small-btn" type="button" disabled={busy} onClick={() => void uninstall(p.name)}>
                        {busyKey === `uninstall:${p.name}` ? "卸载中…" : "卸载"}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card">
        <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
          <h3 style={{ margin: 0 }}>
            发现插件
            {market ? (
              market.compatFilter === "all"
                ? `（索引共 ${market.total} 个，当前显示 ${market.entries.length} 个）`
                : `（已扫描 ${market.scanned ?? market.entries.length} 个，匹配兼容 ${market.entries.length} 个；索引共 ${market.total} 个）`
            ) : ""}
          </h3>
          <div className="muted small">{market ? `${market.title}${market.format === "format1" ? " · 官方 format 1" : " · Hub 目录"}` : ""}</div>
        </div>
        <div className="form grid2" style={{ marginTop: 10 }}>
          <label>搜索插件<input value={q} onChange={(e) => setQ(e.target.value)} placeholder="名称、功能、标签，例如 sidebar / 搜索 / memory" /></label>
          <label>索引源
            <select value={source} onChange={(e) => setSource(e.target.value)}>
              {(status?.config.sources || []).map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          <label>分类
            <select value={category} onChange={(e) => setCategory(e.target.value)}>
              <option value="">全部分类</option>
              {(market?.categories || []).map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
            </select>
          </label>
          <label>排序
            <select value={sort} onChange={(e) => setSort(e.target.value)}>
              <option value="relevance">相关度</option>
              <option value="stars">星标数</option>
              <option value="updated">最近更新</option>
              <option value="name">名称</option>
              <option value="index">索引默认顺序</option>
            </select>
          </label>
          <label>兼容性
            <select value={compatFilter} onChange={(e) => setCompatFilter(e.target.value as "compatible" | "all")}>
              <option value="compatible">仅兼容当前系统（推荐）</option>
              <option value="all">全部（显示不兼容标记，不可安装）</option>
            </select>
          </label>
          <div className="form-actions" style={{ gridColumn: "1 / -1", display: "flex", gap: 8 }}>
            <button className="primary" type="button" onClick={() => void loadMarket({ source, refresh: true })} disabled={loadingMarket || !source}>{loadingMarket ? "加载中…" : "刷新市场"}</button>
          </div>
        </div>
        {loadingMarket && !market && <div className="muted small" style={{ marginTop: 10 }}>正在加载插件市场索引…</div>}
        {market && market.entries.length === 0 && !loadingMarket && <div className="muted small" style={{ marginTop: 10 }}>没有匹配的 DSH 插件。</div>}
        <div className="stack" style={{ marginTop: 12 }}>
          {(market?.entries || []).map((entry) => (
            <div key={`${entry.source || ""}:${entry.name}:${entry.version}`} className="card" style={{ padding: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <b>{entry.title || entry.name}</b>
                    <span className="muted small"><code>{entry.name}</code></span>
                    {entry.version && <span className="muted small">v{entry.version}</span>}
                    <span className="muted small">{categoryTitle(entry.category)}</span>
                    {entry.verified && <span className="small" style={{ color: "#1f7a4d" }}>✓ 已验证</span>}
                    {entry.installed && <span className="small" style={{ color: "#1f7a4d" }}>已安装{entry.installedVersion ? ` (${entry.installedVersion})` : ""}</span>}
                    {entry.compatibility && (
                      <span
                        className="small"
                        style={{ color: entry.compatibility.level === "compatible" ? "#1f7a4d" : entry.compatibility.level === "incompatible" ? "#b42318" : "#8a6d3b" }}
                      >
                        {entry.compatibility.level === "compatible" ? "✓ 兼容当前系统" : entry.compatibility.level === "incompatible" ? "✗ 不兼容" : "? 无法验证"}
                      </span>
                    )}
                  </div>
                  <div className="muted small" style={{ marginTop: 4 }}>
                    {entry.author && <>作者 {entry.author} · </>}
                    {typeof entry.stars === "number" && <>★ {entry.stars} · </>}
                    {entry.updatedAt && <>更新 {entry.updatedAt} · </>}
                    {entry.repo && <a href={`https://github.com/${entry.repo}`} target="_blank" rel="noreferrer">{entry.repo}</a>}
                  </div>
                  <div style={{ marginTop: 6 }}>{entry.description}</div>
                  {entry.compatibility && (entry.compatibility.reasons.length > 0 || entry.compatibility.warnings.length > 0) && (
                    <div className="small" style={{ marginTop: 4, color: entry.compatibility.level === "compatible" ? "#8a6d3b" : "#b42318" }}>
                      {[...entry.compatibility.reasons, ...entry.compatibility.warnings].join("；")}
                    </div>
                  )}
                  {entry.features.length > 0 && (
                    <div className="muted small" style={{ marginTop: 4 }}>功能：{entry.features.join("；")}</div>
                  )}
                  {entry.tags.length > 0 && (
                    <div className="muted small" style={{ marginTop: 4 }}>标签：{entry.tags.slice(0, 12).join(", ")}</div>
                  )}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-end" }}>
                  <button
                    className="primary small-btn"
                    type="button"
                    disabled={busy || !status?.available || entry.installed || !entry.compatibility?.installable}
                    title={entry.compatibility && !entry.compatibility.installable ? entry.compatibility.reasons.join("；") || entry.compatibility.summary : undefined}
                    onClick={() => void install(entry)}
                  >
                    {busyKey === `install:${entry.name}`
                      ? "安装中…"
                      : entry.installed
                        ? "已安装"
                        : entry.compatibility && !entry.compatibility.installable
                          ? "不兼容"
                          : "安装到 DSH"}
                  </button>
                  {entry.homepage && <a className="small" href={entry.homepage} target="_blank" rel="noreferrer">详情</a>}
                </div>
              </div>
            </div>
          ))}
        </div>
        {market && market.nextOffset !== null && (
          <div style={{ marginTop: 10 }}>
            <button type="button" className="small-btn" disabled={loadingMarket} onClick={async () => {
              try {
                const params = new URLSearchParams();
                params.set("source", source);
                if (q.trim()) params.set("q", q.trim());
                if (category) params.set("category", category);
                params.set("sort", sort);
                params.set("compat", compatFilter);
                params.set("offset", String(market.nextOffset));
                params.set("limit", "24");
                const next = await api<MarketResponse>(`/api/v1/admin/plugins/dsh/market?${params.toString()}`);
                setMarket({
                  ...next,
                  entries: [...market.entries, ...next.entries],
                  matched: [...market.entries, ...next.entries].length,
                  scanned: (market.scanned || 0) + (next.scanned || 0),
                });
              } catch (e) { setErr(errMessage(e)); }
            }}>加载更多</button>
          </div>
        )}
      </section>
    </div>
  );
}
