import { memo, useEffect, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkBreaks from "remark-breaks";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import "katex/contrib/mhchem";
import "katex/dist/katex.min.css";
import { copyText } from "./clipboard";

/** Wrap bare \ce{...}/\pu{...} chemistry outside math delimiters; normalize \(...\)/\[...\]. */
function transformOutsideMath(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s.startsWith("$$", i)) {
      const end = s.indexOf("$$", i + 2);
      if (end > i) { out += s.slice(i, end + 2); i = end + 2; continue; }
    }
    if (s.startsWith("\\[", i)) {
      const end = s.indexOf("\\]", i + 2);
      if (end > i) { out += `$$${s.slice(i + 2, end)}$$`; i = end + 2; continue; }
    }
    if (s.startsWith("\\(", i)) {
      const end = s.indexOf("\\)", i + 2);
      if (end > i) { out += `$${s.slice(i + 2, end)}$`; i = end + 2; continue; }
    }
    if (s[i] === "$" && s[i - 1] !== "\\") {
      let end = -1;
      for (let j = i + 1; j < s.length && s[j] !== "\n"; j++) {
        if (s[j] === "$" && s[j - 1] !== "\\") { end = j; break; }
      }
      if (end > i + 1) { out += s.slice(i, end + 1); i = end + 1; continue; }
    }
    if ((s.startsWith("\\ce{", i) || s.startsWith("\\pu{", i))) {
      const braceStart = i + 3;
      if (s[braceStart] === "{") {
        let depth = 0;
        let k = braceStart;
        for (; k < s.length; k++) {
          if (s[k] === "{" && s[k - 1] !== "\\") depth++;
          else if (s[k] === "}" && s[k - 1] !== "\\") {
            depth--;
            if (depth === 0) { k++; break; }
          }
        }
        if (depth === 0 && k > braceStart) {
          out += `$${s.slice(i, k)}$`;
          i = k;
          continue;
        }
      }
    }
    out += s[i++];
  }
  return out;
}

function prepareMarkdown(text: string): string {
  const segments = String(text || "").split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return segments.map((seg, idx) => (idx % 2 === 1 ? seg : transformOutsideMath(seg))).join("");
}

function nodeText(node: any): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (typeof node === "object" && node.props) return nodeText(node.props.children);
  return "";
}

let mermaidSeq = 0;

function MermaidBlock({ code }: { code: string }) {
  const [svg, setSvg] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const mermaid = (await import("mermaid")).default;
        const dark = document.documentElement.dataset.theme === "dark" || (document.documentElement.dataset.theme !== "light" && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
        mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "default", fontFamily: "inherit" });
        const id = `nexus-mermaid-${Date.now()}-${++mermaidSeq}`;
        const res = await mermaid.render(id, code);
        if (!cancelled) { setSvg(res.svg || ""); setErr(""); }
      } catch (e) {
        if (!cancelled) { setSvg(""); setErr(String((e as Error)?.message || e)); }
      }
    })();
    return () => { cancelled = true; };
  }, [code]);
  if (err) {
    return (
      <div className="mermaid-error">
        <div className="muted small">Mermaid 图表渲染失败：{err}</div>
        <pre><code>{code}</code></pre>
      </div>
    );
  }
  if (!svg) return <pre className="mermaid-loading"><code>{code}</code></pre>;
  return <div className="mermaid-block" dangerouslySetInnerHTML={{ __html: svg }} />;
}

function CodeBlock({ children, raw, language }: { children: ReactNode; raw: string; language: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      const ok = await copyText(raw);
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore clipboard failures */ }
  }
  return (
    <div className="code-block">
      <div className="code-block-head">
        <span className="code-lang">{language || "code"}</span>
        <button type="button" className="code-copy-btn" onClick={() => void copy()}>{copied ? "已复制" : "复制代码"}</button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

function PreBlock({ children }: { children?: ReactNode }) {
  const child: any = Array.isArray(children) ? children[0] : children;
  const className = String(child?.props?.className || "");
  const raw = nodeText(child?.props?.children ?? children).replace(/\n$/, "");
  if (/\blanguage-mermaid\b/.test(className)) return <MermaidBlock code={raw} />;
  const match = /language-([a-zA-Z0-9_+-]+)/.exec(className);
  return <CodeBlock language={match ? match[1] : ""} raw={raw}>{children}</CodeBlock>;
}

function RichTextImpl({ text, className }: { text: string; className?: string }) {
  return (
    <div className={`md-body${className ? ` ${className}` : ""}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath, remarkBreaks]}
        rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: false }], [rehypeHighlight, { ignoreMissing: true, detect: false }]]}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
          pre: ({ children }) => <PreBlock>{children}</PreBlock>,
        }}
      >
        {prepareMarkdown(text)}
      </ReactMarkdown>
    </div>
  );
}

export default memo(RichTextImpl);
