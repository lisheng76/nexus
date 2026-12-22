/** Convert markdown / rich formatting into clean spoken plain text (no formatting symbols). */
export function cleanSpeechText(input: string): string {
  let text = String(input || "").replace(/\r\n?/g, "\n");
  // Remove fenced code blocks and display code (formatting symbols should not be read).
  text = text.replace(/```[\s\S]*?```/g, "\n");
  text = text.replace(/~~~[\s\S]*?~~~/g, "\n");
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  // Convert math to something without LaTeX/format symbols.
  const mathToSpeech = (s: string) => String(s || "")
    .replace(/\\ce\{([\s\S]*?)\}/g, "$1")
    .replace(/\\pu\{([\s\S]*?)\}/g, "$1")
    .replace(/\\[a-zA-Z]+/g, " ")
    .replace(/[{}^_$\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, (_m, inner) => ` ${mathToSpeech(inner)} `);
  text = text.replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner) => ` ${mathToSpeech(inner)} `);
  text = text.replace(/\\\(([\s\S]*?)\\\)/g, (_m, inner) => ` ${mathToSpeech(inner)} `);
  text = text.replace(/\$([^$\n]+)\$/g, (_m, inner) => ` ${mathToSpeech(inner)} `);

  const cleanInline = (raw: string): string => {
    let s = raw;
    // Images / links -> keep visible text only; drop URLs.
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
    s = s.replace(/`([^`]+)`/g, "$1");
    s = s.replace(/(\*\*|__)(.*?)\1/g, "$2");
    s = s.replace(/~~(.*?)~~/g, "$1");
    s = s.replace(/(^|[^\w])\*([^*\n]+)\*(?=[^\w]|$)/g, "$1$2");
    s = s.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2");
    s = s.replace(/<[^>]+>/g, " ");
    s = s.replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, "\"").replace(/&#39;/gi, "'");
    // Remove emoji / arrows / pictographs that TTS may read as meaningless symbols.
    s = s.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{25A0}-\u{25FF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu, "");
    // Remove residual markdown formatting characters.
    s = s.replace(/[*_`~#>|^${}\[\]\\]/g, "");
    s = s.replace(/[ \t]+/g, " ");
    return s.trim();
  };

  const outLines: string[] = [];
  for (const rawLine of text.split("\n")) {
    let line = rawLine.replace(/\t/g, " ");
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line)) continue; // table separator
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) continue; // horizontal rule / setext underline
    if (/^\s*=+\s*$/.test(line)) continue; // setext underline
    line = line.replace(/^\s*(?:>\s*)+/, ""); // blockquote markers
    line = line.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/^\s{0,3}#{1,6}$/, ""); // heading hashes
    line = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/, ""); // list bullets / numbers / checkboxes
    line = line.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/, ""); // link reference definitions
    if (line.includes("|")) line = line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").replace(/\s*\|\s*/g, "，"); // table cells
    line = cleanInline(line);
    outLines.push(line);
  }
  return outLines
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([，。！？；：、])/g, "$1")
    .trim();
}

/** Split cleaned speech text into small sentence chunks so playback can start quickly. */
export function splitSpeechChunks(text: string): string[] {
  const raw = String(text || "").trim();
  if (!raw) return [];
  const sentences: string[] = [];
  for (const line of raw.split(/\r?\n+/)) {
    const cleanLine = line.trim();
    if (!cleanLine) continue;
    const re = /[^。！？!?；;…]+[。！？!?；;…]+["'”’）)]*|[^。！？!?；;…]+$/g;
    const found = cleanLine.match(re);
    const lineSentences: string[] = [];
    if (found && found.length) {
      for (const s of found) {
        const t = String(s || "").trim();
        if (t) lineSentences.push(t);
      }
    } else {
      lineSentences.push(cleanLine);
    }
    if (lineSentences.length) {
      const lastIdx = lineSentences.length - 1;
      const last = lineSentences[lastIdx];
      if (!/[。！？!?；;…：:，,、.]$/.test(last)) {
        lineSentences[lastIdx] = last + (/[A-Za-z0-9)]$/.test(last) ? "." : "。");
      }
      for (const s of lineSentences) sentences.push(s);
    }
  }
  const chunks: string[] = [];
  const maxFor = (idx: number) => (idx === 0 ? 90 : 240);
  let cur = "";
  const flush = () => {
    if (cur.trim()) chunks.push(cur.trim());
    cur = "";
  };
  const splitLong = (sentence: string): string => {
    let rest = sentence.trim();
    while (rest.length > maxFor(chunks.length)) {
      const limit = maxFor(chunks.length);
      let cut = -1;
      for (let i = Math.min(limit, rest.length - 1); i >= Math.max(20, Math.floor(limit * 0.5)); i--) {
        if (/[，,、：:\s]/.test(rest[i])) { cut = i + 1; break; }
      }
      if (cut < 0) cut = limit;
      chunks.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    return rest;
  };
  for (const sentence of sentences) {
    if (!cur && chunks.length === 0 && sentence.length > maxFor(0)) {
      const rest = splitLong(sentence);
      if (rest) cur = rest;
      continue;
    }
    if (cur && cur.length + sentence.length > maxFor(chunks.length)) flush();
    if (sentence.length > maxFor(chunks.length)) {
      const rest = splitLong(sentence);
      if (rest) cur = rest;
    } else {
      cur += sentence;
      if (chunks.length === 0 && cur.length >= 50) flush();
    }
  }
  flush();
  return chunks;
}
