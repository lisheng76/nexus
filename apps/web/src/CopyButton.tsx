import { useState } from "react";

export default function CopyButton({ text, title = "复制回复" }: { text: string; title?: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore clipboard failures */ }
  }
  return (
    <button type="button" className="act-btn" title={copied ? "已复制" : title} onClick={() => void copy()}>
      {copied ? "✅" : "📋"}
    </button>
  );
}
