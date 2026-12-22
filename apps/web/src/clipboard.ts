/** Copy text to clipboard with a fallback for non-secure contexts (HTTP LAN / mobile browsers). */
export async function copyText(input: string): Promise<boolean> {
  const text = String(input ?? "");
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall back to execCommand */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "0";
    ta.style.width = "1px";
    ta.style.height = "1px";
    ta.style.padding = "0";
    ta.style.border = "none";
    ta.style.outline = "none";
    ta.style.boxShadow = "none";
    ta.style.background = "transparent";
    ta.style.opacity = "0";
    ta.style.fontSize = "12pt";
    ta.style.pointerEvents = "none";
    ta.style.userSelect = "text";
    (ta.style as any).webkitUserSelect = "text";
    document.body.appendChild(ta);
    const selection = document.getSelection();
    const prevRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    try { ta.focus({ preventScroll: true }); } catch { ta.focus(); }
    ta.select();
    try { ta.setSelectionRange(0, text.length); } catch { /* ignore */ }
    const ok = document.execCommand("copy");
    try { document.body.removeChild(ta); } catch { /* ignore */ }
    if (prevRange && selection) {
      try { selection.removeAllRanges(); selection.addRange(prevRange); } catch { /* ignore */ }
    }
    return ok;
  } catch {
    return false;
  }
}
