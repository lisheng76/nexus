export type SearchSourceType = "exa" | "searxng" | "360" | "duckduckgo" | "sogou" | "quark" | "baidu" | "bing" | "qunar";

export interface SearchSourceConfig {
  id: string;
  type: SearchSourceType;
  name: string;
  url?: string;
  apiKey?: string;
  hasApiKey?: boolean;
  enabled: boolean;
}

const TYPE_LABELS: Record<SearchSourceType, string> = {
  exa: "Exa",
  searxng: "SearXNG",
  "360": "360 搜索",
  duckduckgo: "DuckDuckGo",
  sogou: "搜狗",
  quark: "夸克",
  baidu: "百度",
  bing: "必应",
  qunar: "去哪儿",
};

const DEFAULT_URLS: Record<SearchSourceType, string> = {
  exa: "",
  searxng: "http://127.0.0.1:8888",
  "360": "https://m.so.com/s?q=",
  duckduckgo: "https://lite.duckduckgo.com/lite/?q=",
  sogou: "https://m.sogou.com/web/searchList.jsp?keyword=",
  quark: "https://quark.sm.cn/s?q=",
  baidu: "https://www.baidu.com/s?wd=",
  bing: "https://cn.bing.com/search?q=",
  qunar: "https://touch.piao.qunar.com/touch/list.htm?keyword=",
};

const TYPES = Object.keys(TYPE_LABELS) as SearchSourceType[];

export default function SearchSourcesEditor({ sources, onChange }: { sources: SearchSourceConfig[]; onChange: (sources: SearchSourceConfig[]) => void }) {
  const update = (index: number, patch: Partial<SearchSourceConfig>) => {
    onChange(sources.map((s, i) => (i === index ? { ...s, ...patch } : s)));
  };
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= sources.length) return;
    const next = [...sources];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  };
  const add = () => {
    const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    onChange([...sources, { id, type: "searxng", name: "SearXNG", url: DEFAULT_URLS.searxng, enabled: true }]);
  };
  const remove = (index: number) => onChange(sources.filter((_, i) => i !== index));
  return (
    <div className="search-sources-editor">
      {sources.map((s, i) => (
        <div className="search-source-row" key={s.id}>
          <label className="search-source-enabled" title="启用">
            <input type="checkbox" checked={s.enabled} onChange={(e) => update(i, { enabled: e.target.checked })} />
          </label>
          <label className="search-source-field name">
            <span>名称</span>
            <input value={s.name} onChange={(e) => update(i, { name: e.target.value })} placeholder="名称" />
          </label>
          <label className="search-source-field type">
            <span>类型</span>
            <select value={s.type} onChange={(e) => {
              const type = e.target.value as SearchSourceType;
              update(i, { type, url: DEFAULT_URLS[type] ? (s.url || DEFAULT_URLS[type]) : undefined, ...(type === "exa" ? {} : { apiKey: undefined, hasApiKey: undefined }) });
            }}>
              {TYPES.map((t) => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}
            </select>
          </label>
          <label className="search-source-field url">
            <span>地址</span>
            <input value={s.url || ""} onChange={(e) => update(i, { url: e.target.value })} placeholder={s.type === "exa" ? "默认 https://mcp.exa.ai/mcp" : "https://..."} />
          </label>
          {s.type === "exa" && (
            <label className="search-source-field key">
              <span>API Key</span>
              <input type="password" value={s.apiKey || ""} onChange={(e) => update(i, { apiKey: e.target.value })} placeholder={s.hasApiKey ? "已设置，留空保持不变" : "Exa API Key"} autoComplete="off" />
            </label>
          )}
          <div className="search-source-actions">
            <button type="button" className="small-btn" disabled={i === 0} onClick={() => move(i, -1)} title="上移">↑</button>
            <button type="button" className="small-btn" disabled={i === sources.length - 1} onClick={() => move(i, 1)} title="下移">↓</button>
            <button type="button" className="danger small-btn" title="删除" onClick={() => remove(i)}>×</button>
          </div>
        </div>
      ))}
      {!sources.length && <div className="muted small">未配置搜索源</div>}
      <div className="form-actions"><button type="button" className="small-btn" onClick={add}>添加搜索源</button></div>
    </div>
  );
}
