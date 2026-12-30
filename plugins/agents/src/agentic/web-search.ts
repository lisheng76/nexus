import { getMcpPool, mcpResultText } from "./mcp-client.js";

type Source = { name: string; run: (query: string, count: number) => Promise<string> };
class Throttled extends Error {
  constructor(readonly delay = 120_000) { super("限流"); }
}

function decode(value: string) {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", hellip: "…" };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (raw, name: string) => {
    if (!name.startsWith("#")) return Object.hasOwn(named, name) ? named[name] : raw;
    const n = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
  });
}

const plain = (s: string) => decode(s.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();

export function parseResults(html: string, count: number, bing: boolean) {
  const results = new Map<string, string>();
  const blocks = bing ? html.split(/<li\s+class=["']b_algo\b/i) : html.split(/<h3\s+class=["']res-title\b/i);
  for (const block of blocks.slice(1)) {
    const item = block.split("</li>", 1)[0];
    const heading = bing ? item.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i)?.[1] : item.split("</h3>", 1)[0];
    const link = heading?.match(/<a\b([^>]*)>([\s\S]*?)<\/a>/i);
    if (!link) continue;
    const raw = link[1].match(bing ? /\shref=["']([^"']+)/i : /\sdata-mdurl=["']([^"']+)/i)?.[1];
    const title = plain(link[2]).slice(0, 180);
    if (!raw || !title || raw.length > 1200) continue;
    let url: URL;
    try { url = new URL(decode(raw)); } catch { continue; }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) continue;
    const snippet = bing ? item.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)
      : item.match(/<span\b[^>]*data-result-summary[^>]*>([\s\S]*?)<\/span>/i)
        || item.match(/<(?:p|div|span)\b[^>]*class=["'][^"']*(?:res-desc|res-rich-txt|res-summary|res-list-summary)[^>]*>([\s\S]*?)<\/(?:p|div|span)>/i);
    results.set(url.href, `Title: ${title}\nURL: ${url.href}\n${plain(snippet?.[1] || "").slice(0, 450)}`);
    if (results.size >= count) break;
  }
  return [...results.values()].join("\n\n");
}

function htmlSource(name: string, base: string, bing: boolean): Source {
  return { name, async run(query, count) {
    const res = await fetch(base + encodeURIComponent(query), { signal: AbortSignal.timeout(6000) });
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 429) {
        const retry = res.headers.get("retry-after") || "";
        const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
        throw new Throttled(ms > 0 ? ms : undefined);
      }
      throw new Error(`HTTP ${res.status}`);
    }
    const html = await res.text();
    if (/<title>[^<]*(?:captcha|验证码|安全验证|访问异常)/i.test(html)) throw new Error("verification required");
    return parseResults(html, count, bing);
  } };
}

function exaSource(key: string): Source {
  return { name: "Exa", async run(query, numResults) {
    const url = "https://mcp.exa.ai/mcp" + (key ? `?exaApiKey=${encodeURIComponent(key)}` : "");
    const response = await getMcpPool().httpRpc({ name: "exa", transport: "http", url }, 3, "tools/call",
      { name: "web_search_exa", arguments: { query, numResults } }, 7000);
    const text = mcpResultText(response?.result).trim();
    if (response?.error || response?.result?.isError || /^(?:you.ve hit |error: ).{0,90}rate limit/i.test(text) || !/^URL:\s*https?:\/\//im.test(text)) {
      throw new Error(response?.error?.message || text || "empty");
    }
    return text;
  } };
}

export function createSearch(sources: Source[], now = Date.now) {
  const cooldown = new Map<string, { until: number; reason: string }>();
  const cache = new Map<string, { expires: number; text: string }>();
  const pending = new Map<string, Promise<string>>();
  async function lookup(query: string, count: number, alternate:boolean) {
    const failures: string[] = [];
    for (const source of alternate ? [...sources.slice(1),...sources.slice(0,1)] : sources) {
      const backoff = cooldown.get(source.name);
      if (backoff && backoff.until > now()) {
        failures.push(`${source.name} ${backoff.reason}，${Math.ceil((backoff.until - now()) / 1000)} 秒后重试`);
        continue;
      }
      try {
        const text = await source.run(query, count);
        if (!text.trim()) { failures.push(`${source.name} 未返回有效结果`); continue; }
        return `搜索来源：${source.name}\n${text.slice(0, 8000)}`;
      } catch (error) {
        const msg = String((error as Error)?.message || "");
        const limited = error instanceof Throttled || /HTTP 429\b|rate[ _-]?limit|too many requests|quota exceeded/i.test(msg);
        const reason = limited ? "限流" : /timeout|timed out/i.test(msg) ? "连接超时" : "暂时不可用";
        const delay = error instanceof Throttled ? error.delay : limited ? 120_000 : 15_000;
        cooldown.set(source.name, { until: now() + delay, reason });
        failures.push(`${source.name} ${reason}`);
      }
    }
    throw new Error(failures.join("；"));
  }
  return async (raw: string, requested: number, user: string, alternate=false) => {
    const query = raw.trim();
    if (!query || query.length > 1500) throw new Error("请输入 1 至 1500 个字符的搜索词");
    const count = Math.max(1, Math.min(10, Math.floor(requested || 5)));
    const key = JSON.stringify([user, query, count,alternate]);
    const hit = cache.get(key);
    if (hit && hit.expires > now()) return hit.text;
    const running = pending.get(key);
    if (running) return running;
    const job = lookup(query, count,alternate).then(text => {
      if (cache.size >= 128) cache.delete(cache.keys().next().value!);
      cache.set(key, { text, expires: now() + 60_000 });
      return text;
    }).finally(() => pending.delete(key));
    pending.set(key, job);
    return job;
  };
}

const key = process.env.NEXUS_EXA_API_KEY || process.env.EXA_API_KEY || "";
const bing = htmlSource("必应", "https://cn.bing.com/search?q=", true);
const so = htmlSource("360 搜索", "https://www.so.com/s?q=", false);
const exa = exaSource(key);
export const webSearch = createSearch(key ? [exa, bing, so] : [bing, so, exa]);
