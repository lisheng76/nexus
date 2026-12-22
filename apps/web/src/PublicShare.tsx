import { useEffect, useState } from "react";
import { ApiError, api } from "./api";
import RichText from "./RichText";
import FilePreview, { type FileBlockData } from "./FilePreview";
import { formatMessageTime } from "./time";

type SharedMessage = {
  id: string;
  role: "user" | "assistant";
  createdAt: string;
  content: Array<{ type: "text"; text: string } | ({ type: "file" } & FileBlockData)>;
};

type SharedChat = {
  title: string;
  agentName: string;
  createdAt: string;
  updatedAt: string;
  messages: SharedMessage[];
};

export default function PublicShare({ token }: { token: string }) {
  const [data, setData] = useState<SharedChat | null>(null);
  const [siteName, setSiteName] = useState("Nexus");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    document.documentElement.dataset.theme = document.documentElement.dataset.theme || "light";
    api<{ settings?: { siteName?: string } }>("/api/v1/settings/public")
      .then((res) => { if (!cancelled && res.settings?.siteName) setSiteName(res.settings.siteName); })
      .catch(() => { /* keep default */ });
    api<SharedChat>(`/api/v1/share/chat/${encodeURIComponent(token)}`)
      .then((res) => {
        if (cancelled) return;
        setData(res);
        document.title = `${res.title} · ${siteName}`;
      })
      .catch((e) => {
        if (cancelled) return;
        setError(e instanceof ApiError && e.status === 404 ? "分享链接不存在或已失效" : (e instanceof Error ? e.message : String(e)));
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [token]);

  return (
    <div className="share-page">
      <div className="share-card">
        <header className="share-head">
          <div className="brand-row small">
            <div className="logo">N</div>
            <div>
              <b>{siteName}</b>
              <div className="muted small">分享的会话 · 只读</div>
            </div>
          </div>
          {data && (
            <div className="share-meta">
              <h1>{data.title || "新会话"}</h1>
              <div className="muted small">智能体：{data.agentName} · {data.messages.length} 条消息</div>
            </div>
          )}
        </header>
        <main className="share-thread">
          {loading && <div className="center-page">加载中…</div>}
          {!loading && error && <div className="banner error">{error}</div>}
          {!loading && !error && data && data.messages.map((m) => (
            <div key={m.id} className={`chat-msg ${m.role === "user" ? "user" : "assistant"}`}>
              {m.role !== "user" && <div className="chat-msg-head">{data.agentName}</div>}
              <div className={`chat-bubble ${m.role === "user" ? "user-bubble" : "ai-bubble"}`}>
                {m.content.map((b, i) => {
                  if (b.type === "file") {
                    const url = `/api/v1/share/chat/${encodeURIComponent(token)}/file?path=${encodeURIComponent(b.path)}`;
                    return <FilePreview key={`${b.id || b.path || i}`} block={b} url={url} />;
                  }
                  return <RichText key={i} text={b.text} />;
                })}
                <div className="share-msg-time"><span className="msg-time">{formatMessageTime(m.createdAt)}</span></div>
              </div>
            </div>
          ))}
          {!loading && !error && data && data.messages.length === 0 && <p className="muted">该会话暂无消息。</p>}
        </main>
        <footer className="share-foot muted small">由 {siteName} 分享 · 链接可匿名访问</footer>
      </div>
    </div>
  );
}
