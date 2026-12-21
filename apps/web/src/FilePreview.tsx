import { useEffect, useState } from "react";
import RichText from "./RichText";

export type FileBlockData = {
  id: string;
  name: string;
  mime: string;
  size: number;
  path: string;
};

export function fmtFileSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

type FileKind = "image" | "audio" | "video" | "html" | "pdf" | "text" | "file";

function fileKind(b: FileBlockData): FileKind {
  const mime = String(b.mime || "").toLowerCase();
  const name = String(b.name || b.path || "").toLowerCase();
  if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/.test(name)) return "image";
  if (mime.startsWith("audio/") || /\.(mp3|wav|ogg|oga|m4a|flac|aac|opus)$/.test(name)) return "audio";
  if (mime.startsWith("video/") || /\.(mp4|webm|mov|m4v|ogv)$/.test(name)) return "video";
  if (mime === "text/html" || mime === "application/xhtml+xml" || /\.(html?|xhtml)$/.test(name)) return "html";
  if (mime === "application/pdf" || /\.pdf$/.test(name)) return "pdf";
  if (
    mime.startsWith("text/") || mime.includes("json") || mime.includes("xml") || mime.includes("javascript") || mime.includes("csv") ||
    /\.(txt|md|markdown|jsonc?|csv|tsv|log|ya?ml|toml|ini|conf|xml|js|mjs|cjs|ts|tsx|jsx|py|css|scss|less|sql|sh|ps1|bat|java|c|h|cpp|hpp|go|rs|rb|php|swift|kt|vue|svelte|tex)$/.test(name)
  ) return "text";
  return "file";
}

function fenceFor(lang: string, text: string): string {
  const runs = text.match(/`+/g) || [];
  const size = Math.max(3, ...runs.map((r) => r.length + 1));
  const fence = "`".repeat(size);
  return `${fence}${lang}\n${text}\n${fence}`;
}

function extLang(name: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(name);
  const ext = (m?.[1] || "").toLowerCase();
  const map: Record<string, string> = { py: "python", js: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", tsx: "tsx", jsx: "jsx", md: "markdown", yml: "yaml", sh: "bash", ps1: "powershell", rb: "ruby", rs: "rust", kt: "kotlin", cs: "csharp", cpp: "cpp", h: "c", hpp: "cpp" };
  return map[ext] || ext || "text";
}

function parseCsvLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else quoted = false;
      } else cur += ch;
    } else if (ch === '"' && cur === "") {
      quoted = true;
    } else if (ch === sep) {
      out.push(cur); cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function CsvTable({ text, sep }: { text: string; sep: string }) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const rows = lines.slice(0, 200).map((l) => parseCsvLine(l, sep));
  if (!rows.length) return <div className="muted small pad">空文件</div>;
  const header = rows[0];
  const body = rows.slice(1);
  return (
    <div className="csv-table-wrap">
      <table className="csv-table">
        <thead><tr>{header.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
        <tbody>
          {body.map((r, ri) => <tr key={ri}>{header.map((_, ci) => <td key={ci}>{r[ci] ?? ""}</td>)}</tr>)}
        </tbody>
      </table>
      {lines.length > 200 && <div className="muted small">仅预览前 200 行（共 {lines.length} 行）</div>}
    </div>
  );
}

function TextPreview({ url, block }: { url: string; block: FileBlockData }) {
  const [state, setState] = useState<{ loading: boolean; text: string; error: string }>({ loading: true, text: "", error: "" });
  useEffect(() => {
    let cancelled = false;
    setState({ loading: true, text: "", error: "" });
    (async () => {
      try {
        const res = await fetch(url, { credentials: "same-origin" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        if (!cancelled) setState({ loading: false, text: text.slice(0, 60000), error: "" });
      } catch (e) {
        if (!cancelled) setState({ loading: false, text: "", error: String((e as Error)?.message || e) });
      }
    })();
    return () => { cancelled = true; };
  }, [url]);
  if (state.loading) return <div className="muted small pad">加载文本预览…</div>;
  if (state.error) return <div className="muted small pad">无法预览：{state.error}</div>;
  const lower = String(block.name || block.path || "").toLowerCase();
  if (/\.(md|markdown)$/.test(lower)) {
    return <div className="file-text-preview file-text-md"><RichText text={state.text} /></div>;
  }
  if (/\.(csv|tsv)$/.test(lower)) {
    return <div className="file-text-preview"><CsvTable text={state.text} sep={lower.endsWith(".tsv") ? "\t" : ","} /></div>;
  }
  if (/\.jsonc?$/.test(lower) || String(block.mime).includes("json")) {
    try {
      const pretty = JSON.stringify(JSON.parse(state.text), null, 2);
      return <div className="file-text-preview"><RichText text={fenceFor("json", pretty)} /></div>;
    } catch { /* fall through to plain text */ }
  }
  return <div className="file-text-preview"><RichText text={fenceFor(extLang(lower), state.text)} /></div>;
}

export default function FilePreview({ block, url }: { block: FileBlockData; url: string }) {
  const kind = fileKind(block);
  const icon = kind === "image" ? "🖼" : kind === "audio" ? "🔊" : kind === "video" ? "🎬" : kind === "html" ? "🌐" : kind === "pdf" ? "📕" : kind === "text" ? "📝" : "📎";
  const canText = kind === "text" && (block.size === 0 || block.size <= 512 * 1024);
  return (
    <div className={`file-preview file-${kind}`}>
      <div className="file-preview-head">
        <span>{icon}</span>
        <a href={url} target="_blank" rel="noreferrer">{block.name || block.path}</a>
        <span className="muted small">{block.mime}{block.size ? ` · ${fmtFileSize(block.size)}` : ""}</span>
        <a className="file-preview-download" href={`${url}${url.includes("?") ? "&" : "?"}download=1`} target="_blank" rel="noreferrer">下载</a>
      </div>
      {kind === "image" && <img className="file-preview-img" src={url} alt={block.name || block.path} loading="lazy" />}
      {kind === "audio" && <audio className="file-preview-audio" controls preload="metadata" src={url} />}
      {kind === "video" && <video className="file-preview-video" controls preload="metadata" src={url} />}
      {kind === "html" && (
        <iframe className="file-preview-html" sandbox="" src={url} title={block.name || block.path} loading="lazy" />
      )}
      {kind === "pdf" && <iframe className="file-preview-pdf" src={url} title={block.name || block.path} loading="lazy" />}
      {kind === "text" && (canText ? <TextPreview url={url} block={block} /> : <div className="muted small pad">文本较大，请点击文件名或下载查看</div>)}
    </div>
  );
}
