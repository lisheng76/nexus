import { useEffect, useState } from "react";
import FilePreview from "./FilePreview";
import { copyText } from "./clipboard";
import { api } from "./api";

function WebPreview({ endpoint, path, draft }: { endpoint: string; path: string; draft?: string }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let closed = false;
    let session = "";
    let timer: number | undefined;
    const release = () => {
      if (session) void api(session, { method: "DELETE", keepalive: true }).catch(() => {});
    };
    setUrl("");
    setError("");
    void api<{ url: string; session: string }>(endpoint, {
      method: "POST", body: JSON.stringify({ path, draft }),
    }).then(result => {
      session = result.session;
      if (closed) return release();
      setUrl(result.url);
      timer = window.setInterval(() => {
        void api(session, { method: "POST" }).catch(e => {
          if (!closed && [401, 403, 404].includes(e.status)) {
            window.clearInterval(timer);
            setError("预览已过期，请刷新预览");
          }
        });
      }, 120000);
    }).catch(e => { if (!closed) setError(e.message); });
    return () => { closed = true; window.clearInterval(timer); release(); };
  }, [endpoint, path, draft]);
  if (error) return <div className="banner error">{error}</div>;
  if (!url) return <div className="muted pad">正在加载网页…</div>;
  return <iframe className="file-preview-html files-html-preview" title={path} src={url}
    sandbox="allow-scripts allow-pointer-lock" allow="fullscreen; autoplay; gamepad" allowFullScreen referrerPolicy="no-referrer" />;
}

export type FileContentPanelProps = {
  path: string;
  name?: string;
  isText: boolean;
  content: string;
  draft: string;
  onDraftChange: (value: string) => void;
  onSave?: () => void;
  saving?: boolean;
  downloadHref?: string;
  onDownload?: () => void;
  webPreviewEndpoint: string;
  previewUrl?: string;
  onShare?: () => Promise<string | null>;
  onClose?: () => void;
  error?: string;
  msg?: string;
  onClearError?: () => void;
  onClearMsg?: () => void;
};

export default function FileContentPanel({
  path, name, isText, content, draft, onDraftChange, onSave, saving,
  downloadHref, onDownload, webPreviewEndpoint, previewUrl, onShare, onClose,
  error, msg, onClearError, onClearMsg,
}: FileContentPanelProps) {
  const [preview, setPreview] = useState(false);
  const [reload, setReload] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [shareUrl, setShareUrl] = useState("");
  const [shareBusy, setShareBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const isWebFile = !!path && /\.(html?|xhtml)$/i.test(path);

  useEffect(() => {
    setPreview(false);
    setFullscreen(false);
    setShareUrl("");
    setCopied(false);
  }, [path]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setFullscreen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen]);

  async function doShare() {
    if (!onShare || shareBusy) return;
    setShareBusy(true);
    try {
      const url = await onShare();
      if (url) {
        setShareUrl(url);
        const ok = await copyText(url);
        setCopied(ok);
      }
    } finally {
      setShareBusy(false);
    }
  }

  const displayName = name || path.split(/[\\/]/).pop() || path;

  return (
    <section className={`card files-preview-card${fullscreen ? " content-panel-fullscreen" : ""}`}>
      {error && <div className="banner error">{error}<button className="small-btn" type="button" onClick={onClearError}>关闭</button></div>}
      {msg && <div className="banner ok">{msg}{onClearMsg && <button className="small-btn" type="button" onClick={onClearMsg}>关闭</button>}</div>}
      {!path && <div className="muted pad">选择文件查看或编辑</div>}
      {path && (
        <>
          <div className="card-head">
            <div className="files-panel-title">
              <h3>{path}</h3>
              {onClose && (
                <button type="button" className="panel-close-btn" title="关闭面板" aria-label="关闭面板" onClick={onClose}>✕</button>
              )}
            </div>
            <div className="actions">
              {isWebFile && (
                <button type="button" onClick={() => setPreview((v) => !v)}>{preview ? "返回编辑" : "预览"}</button>
              )}
              {isWebFile && preview && <button type="button" onClick={() => setReload(n => n + 1)}>刷新预览</button>}
              {onShare && (
                <button type="button" onClick={() => void doShare()} disabled={shareBusy}>{shareBusy ? "生成中…" : "分享"}</button>
              )}
              {downloadHref
                ? <a className="button-link" href={downloadHref}>下载</a>
                : onDownload ? <button type="button" onClick={onDownload}>下载</button> : null}
              {isText && onSave && (
                <button className="primary" type="button" onClick={onSave} disabled={saving || draft === content}>{saving ? "保存中…" : "保存"}</button>
              )}
              <button type="button" onClick={() => setFullscreen((v) => !v)}>{fullscreen ? "退出全屏" : "全屏"}</button>
            </div>
          </div>
          {shareUrl && (
            <div className="inline-form wrap">
              <input readOnly value={shareUrl} onFocus={(e) => e.currentTarget.select()} style={{ minWidth: 280, flex: 1 }} />
              <button type="button" onClick={() => { void (async () => { const ok = await copyText(shareUrl); setCopied(ok); })(); }}>{copied ? "已复制" : "复制链接"}</button>
              <a className="button-link" href={shareUrl} target="_blank" rel="noreferrer">打开链接</a>
              <button type="button" onClick={() => { setShareUrl(""); setCopied(false); }}>关闭</button>
            </div>
          )}
          {isWebFile && !preview && <div className="muted small">预览会运行脚本，允许读取当前目录及子目录的网页资源。请仅预览可信网页。</div>}
          {isWebFile && preview && (
            <WebPreview key={reload} endpoint={webPreviewEndpoint} path={path} draft={draft === content ? undefined : draft} />
          )}
          {isText && !(isWebFile && preview) && (
            <textarea className="file-editor" value={draft} onChange={(e) => onDraftChange(e.target.value)} spellCheck={false} />
          )}
          {!isText && previewUrl && (
            <FilePreview block={{ id: "", name: displayName, mime: "", size: 0, path }} url={previewUrl} />
          )}
          {!isText && !previewUrl && <div className="muted pad">无法预览</div>}
        </>
      )}
    </section>
  );
}
