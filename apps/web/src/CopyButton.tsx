import { useRef, useState } from "react";
import { copyText } from "./clipboard";

export default function CopyButton({ text, title = "复制回复" }: { text: string; title?: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);
  async function copy() {
    const ok = await copyText(text);
    setStatus(ok ? "copied" : "failed");
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setStatus("idle"), ok ? 1500 : 2500);
  }
  const label = status === "copied" ? "已复制" : status === "failed" ? "复制失败，请长按文字手动复制" : title;
  return (
    <button type="button" className="act-btn" title={label} aria-label={label} onClick={() => void copy()}>
      {status === "copied" ? "✅" : status === "failed" ? "❌" : "📋"}
    </button>
  );
}
