// In-process MCP client pool for the built-in general-purpose LLM agent.
// Supports streamable-http transport (stateless per call) and persistent stdio sessions.
// HTTP(S) requests support CONNECT proxy tunneling and gzip/deflate/br decoding because
// undici is not a direct dependency and Node's global fetch cannot use HTTP proxies.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { gunzipSync, brotliDecompressSync, inflateSync } from "node:zlib";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export interface HttpPostResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function decodeBody(buf: Buffer, encoding: string): string {
  try {
    if (encoding.includes("gzip")) return gunzipSync(buf).toString("utf8");
    if (encoding.includes("br")) return brotliDecompressSync(buf).toString("utf8");
    if (encoding.includes("deflate")) return inflateSync(buf).toString("utf8");
  } catch { /* fall back to raw */ }
  return buf.toString("utf8");
}

function readHttpResponse(socket: TLSSocket | import("node:net").Socket, timeoutMs: number): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const fail = (e: Error) => { if (!settled) { settled = true; try { socket.destroy(); } catch { /* ignore */ } reject(e); } };
    const timer = setTimeout(() => fail(new Error("HTTP response timeout")), timeoutMs);
    timer.unref?.();
    socket.on("error", fail);
    socket.on("data", (d: Buffer) => chunks.push(d));
    socket.on("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks);
      const idx = raw.indexOf("\r\n\r\n");
      if (idx < 0) return reject(new Error("malformed HTTP response"));
      const head = raw.slice(0, idx).toString("latin1");
      const lines = head.split("\r\n");
      const status = Number((lines[0].match(/\s(\d{3})\s/) || [])[1] || 0);
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const ci = line.indexOf(":");
        if (ci > 0) headers[line.slice(0, ci).trim().toLowerCase()] = line.slice(ci + 1).trim();
      }
      let body = raw.slice(idx + 4);
      if (String(headers["transfer-encoding"] || "").includes("chunked")) {
        const out: Buffer[] = [];
        let rest = body;
        for (;;) {
          const le = rest.indexOf("\r\n");
          if (le < 0) break;
          const size = parseInt(rest.slice(0, le).toString("latin1").split(";")[0], 16);
          if (!Number.isFinite(size) || size < 0) break;
          if (size === 0) break;
          if (rest.length < le + 2 + size) break;
          out.push(rest.slice(le + 2, le + 2 + size));
          rest = rest.slice(le + 2 + size + 2);
        }
        body = Buffer.concat(out);
      } else {
        const len = Number(headers["content-length"] || 0);
        if (len > 0 && body.length > len) body = body.slice(0, len);
      }
      resolve({ status, headers, body });
    });
  });
}

/** Low-level HTTP(S) request with optional CONNECT proxy tunneling. */
async function rawHttpRequest(urlStr: string, payload: string|null, headers: Record<string, string>, timeoutMs = 60000, proxyUrl = ""): Promise<HttpPostResult> {
  const url = new URL(urlStr);
  const isTls = url.protocol === "https:";
  const port = Number(url.port || (isTls ? 443 : 80));
  const host = url.hostname;
  const bodyBuf = payload===null?null:Buffer.from(payload, "utf8");
  const proxy = proxyUrl ? new URL(proxyUrl) : null;
  return await new Promise((resolve, reject) => {
    const targetHost = proxy ? proxy.hostname : host;
    const targetPort = proxy ? Number(proxy.port || 7897) : port;
    const sock = netConnect({ host: targetHost, port: targetPort, timeout: Math.min(timeoutMs, 15000) });
    let tlsSock: TLSSocket | null = null;
    const fail = (e: Error) => { try { (tlsSock || sock).destroy(); } catch { /* ignore */ } reject(e); };
    // Bound the whole connection, including proxy CONNECT, TLS and streaming.
    const deadline=setTimeout(()=>fail(new Error('HTTP request timeout')),timeoutMs);
    deadline.unref();
    sock.once('close',()=>clearTimeout(deadline));
    const sendAndRead = async (s: TLSSocket | typeof sock) => {
      const path = url.pathname + (url.search || "");
      const headLines = [
        `${bodyBuf===null?'GET':'POST'} ${path} HTTP/1.1`,
        `Host: ${host}${(isTls && port !== 443) || (!isTls && port !== 80) ? `:${port}` : ""}`,
        ...(bodyBuf===null?[
          `accept: text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8`,
          `accept-language: zh-CN,zh;q=0.9,en;q=0.7`,
        ]:[
          `content-type: application/json`,
          `accept: application/json, text/event-stream`,
          `content-length: ${bodyBuf.length}`,
        ]),
        `accept-encoding: gzip, deflate, br`,
        `user-agent: ${Object.entries(headers).find(([k])=>k.toLowerCase()==='user-agent')?.[1]||BROWSER_UA}`,
        `connection: close`,
        ...Object.entries(headers).filter(([k])=>k.toLowerCase()!=='user-agent').map(([k, v]) => `${k}: ${v}`),
      ];
      s.write(headLines.join("\r\n") + "\r\n\r\n");
      if(bodyBuf!==null)s.write(bodyBuf);
      try {
        const res = await readHttpResponse(s, timeoutMs);
        resolve({ status: res.status, headers: res.headers, body: decodeBody(res.body, String(res.headers["content-encoding"] || "")) });
      } catch (e) { reject(e); }
    };
    sock.once("error", fail);
    sock.once("connect", () => {
      if (proxy) {
        // CONNECT tunnel
        const connectLines = [`CONNECT ${host}:${port} HTTP/1.1`, `Host: ${host}:${port}`, `user-agent: ${BROWSER_UA}`];
        if (proxy.username) {
          const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64");
          connectLines.push(`proxy-authorization: Basic ${auth}`);
        }
        sock.write(connectLines.join("\r\n") + "\r\n\r\n");
        const onData = (d: Buffer) => {
          const head = d.toString("latin1");
          if (!head.includes("\r\n\r\n")) {
            sock.once("data", (more) => onData(Buffer.concat([d, more])));
            return;
          }
          sock.removeListener("data", onData);
          if (!/^HTTP\/1\.[01] 200/.test(head)) return fail(new Error(`proxy CONNECT failed: ${head.split("\r\n")[0]}`));
          if (isTls) {
            tlsSock = tlsConnect({ socket: sock, servername: host, rejectUnauthorized: true }, () => void sendAndRead(tlsSock!));
            tlsSock.once("error", fail);
          } else void sendAndRead(sock);
        };
        sock.once("data", onData);
      } else if (isTls) {
        tlsSock = tlsConnect({ socket: sock, servername: host, rejectUnauthorized: true }, () => void sendAndRead(tlsSock!));
        tlsSock.once("error", fail);
      } else void sendAndRead(sock);
    });
    sock.setTimeout(Math.min(timeoutMs, 30000), () => fail(new Error("connect timeout")));
  });
}

/** Low-level HTTP(S) POST with optional CONNECT proxy tunneling. `proxyUrl` like http://127.0.0.1:7897 */
export async function rawHttpPost(urlStr: string, payload: string, headers: Record<string, string>, timeoutMs = 60000, proxyUrl = ""): Promise<HttpPostResult> {
  return rawHttpRequest(urlStr,payload,headers,timeoutMs,proxyUrl);
}

/** Low-level HTTP(S) GET using the same proxy and response decoder as MCP calls. */
export async function rawHttpGet(urlStr: string, headers: Record<string, string>, timeoutMs = 10000, proxyUrl = ""): Promise<HttpPostResult> {
  return rawHttpRequest(urlStr,null,headers,timeoutMs,proxyUrl);
}

/** Extract the JSON-RPC response object for `id` from an SSE or plain JSON body. */
export function extractRpcResult(text: string, id: number): any {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try { return JSON.parse(trimmed); } catch { /* fall through to SSE scan */ }
  }
  let last: any = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^data:\s*(.*)$/.exec(line.trim());
    if (!m || !m[1] || m[1] === "[DONE]") continue;
    try {
      const obj = JSON.parse(m[1]);
      if (obj && obj.id === id) return obj;
      last = obj;
    } catch { /* ignore partial */ }
  }
  if (last) return last;
  throw new Error(`no JSON-RPC response in body: ${text.slice(0, 200)}`);
}

/** MCP content[] blocks to plain text. */
export function mcpResultText(result: any): string {
  if (!result) return "";
  if (typeof result === "string") return result;
  const content = result.content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block) continue;
      if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
      else if (block.type === "resource" && block.resource?.text) parts.push(String(block.resource.text));
    }
    if (parts.join('').trim()) return parts.join("\n");
    if (!content.length && result.structuredContent==null) return '';
  }
  const text=JSON.stringify(result.structuredContent ?? result);
  return text.length>8000 ? text.slice(0,8000)+'\n[结构化输出已截断]' : text;
}

function checkedResult(response:any) {
  if (response?.error) throw new Error(String(response.error.message || 'MCP call failed'));
  const result=response?.result;
  if (!result || (!Array.isArray(result.content) && result.structuredContent==null && typeof result!=='string'))
    throw new Error('MCP 未返回有效工具结果，操作状态未知，请先核实，勿重复提交');
  const data=result.structuredContent;
  if (result.isError || data?.success===false || data?.ok===false)
    throw new Error(data?.message || mcpResultText(result) || 'MCP tool failed');
  return mcpResultText(result);
}

export interface McpServerSpec {
  principal?:string; resource?:string; revision?:string;
  name: string;
  transport: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

interface StdioSession {
  child: ChildProcess;
  buffer: string;
  pending: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>;
  nextId: number;
  tools: any[];
  lastUsed: number;
  dead: boolean;
}

const IDLE_KILL_MS = 10 * 60 * 1000;

export class McpPool {
  private sessions = new Map<string, StdioSession>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private proxy: string;
  private proxyResolver: (() => Promise<string>) | null = null;

  constructor(proxy = "") {
    this.proxy = proxy;
  }

  /** Lazy async proxy resolution (e.g. probe a local proxy port once, then cache). */
  setProxyResolver(fn: () => Promise<string>): void {
    this.proxyResolver = fn;
  }

  private async proxyFor(url: string): Promise<string> {
    let base = this.proxy;
    if (!base && this.proxyResolver) {
      try { base = await this.proxyResolver(); } catch { base = ""; }
    }
    if (!base) return "";
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "";
      if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
        if (host.startsWith("10.") || host.startsWith("192.168.") || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return "";
      }
    } catch { /* fall through */ }
    return base;
  }

  /** stateless HTTP MCP call: initialize + tools/call in two POSTs (or tools/list). */
  async httpRpc(spec: McpServerSpec, idBase: number, method: string, params: unknown, timeoutMs = 60000): Promise<any> {
    const url = String(spec.url || "");
    const headers: Record<string, string> = { ...(spec.headers || {}) };
    const search = method === 'tools/call' && new URL(url).hostname === 'mcp.exa.ai' && (params as any)?.name === 'web_search_exa';
    const until=Date.now()+timeoutMs;
    const effectiveProxy = await this.proxyFor(url);
    const rpcOnce = async (proxy: string) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: idBase, method, params });
      const remaining=search?until-Date.now():timeoutMs;
      if(remaining<=0)throw Error('HTTP request timeout');
      const res = await rawHttpPost(url, body, headers, remaining, proxy);
      if (res.status < 200 || res.status >= 300) throw Object.assign(new Error(`HTTP ${res.status}: ${res.body.slice(0, 200)}`),{retryAfter:res.headers['retry-after']});
      return extractRpcResult(res.body, idBase);
    };
    try {
      return await rpcOnce(effectiveProxy);
    } catch (e) {
      // Never replay a potentially mutating call after an ambiguous transport failure.
      if (!effectiveProxy || /^HTTP \d{3}:/.test(String((e as Error).message)) || (method === 'tools/call' && !search)) throw e;
      // Retry direct in case the local proxy is down.
      return await rpcOnce("");
    }
  }

  /** GET through the same resolved egress proxy as Exa, falling back direct on transport errors. */
  async httpGet(url: string, headers: Record<string, string> = {}, timeoutMs = 6000): Promise<HttpPostResult> {
    const effectiveProxy = await this.proxyFor(url);
    const once = (proxy: string) => rawHttpGet(url, headers, timeoutMs, proxy);
    try {
      return await once(effectiveProxy);
    } catch (e) {
      if (!effectiveProxy) throw e;
      return once("");
    }
  }

  async listTools(spec: McpServerSpec): Promise<any[]> {
    if (spec.transport === "http") {
      const init = await this.httpRpc(spec, 1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "nexus", version: "1.0.0" } }, 20000);
      if (init?.error) throw new Error(String(init.error.message || "initialize failed"));
      const list = await this.httpRpc(spec, 2, "tools/list", {}, 20000);
      if (list?.error) throw new Error(String(list.error.message || "tools/list failed"));
      return Array.isArray(list?.result?.tools) ? list.result.tools : [];
    }
    const session = await this.ensureStdio(spec);
    return session.tools;
  }

  async callTool(spec: McpServerSpec, toolName: string, args: Record<string, unknown>, timeoutMs = 60000): Promise<string> {
    if (spec.transport === "http") {
      const out = await this.httpRpc(spec, 3, "tools/call", { name: toolName, arguments: args }, timeoutMs);
      return checkedResult(out);
    }
    const session = await this.ensureStdio(spec);
    const result = await this.stdioRpc(spec, session, "tools/call", { name: toolName, arguments: args }, timeoutMs);
    return checkedResult(result);
  }

  private key(spec: McpServerSpec): string {
    return createHash('sha256').update(JSON.stringify([spec.principal,spec.resource,spec.revision,spec.name, spec.command, spec.args, spec.env])).digest('hex');
  }

  private async ensureStdio(spec: McpServerSpec): Promise<StdioSession> {
    const key = this.key(spec);
    const existing = this.sessions.get(key);
    if (existing && !existing.dead) { existing.lastUsed = Date.now(); return existing; }
    if (existing) this.sessions.delete(key);
    const session = await this.spawnStdio(spec);
    this.sessions.set(key, session);
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => this.sweep(), 60000);
      this.sweepTimer.unref?.();
    }
    return session;
  }

  private sweep(): void {
    const now = Date.now();
    for (const [key, s] of this.sessions) {
      if (s.dead || now - s.lastUsed > IDLE_KILL_MS) {
        try { s.child.kill(); } catch { /* ignore */ }
        this.sessions.delete(key);
      }
    }
  }

  private spawnStdio(spec: McpServerSpec): Promise<StdioSession> {
    const command = String(spec.command || "");
    const session: StdioSession = {
      child: null as any, buffer: "", pending: new Map(), nextId: 10, tools: [], lastUsed: Date.now(), dead: false,
    };
    return new Promise((resolve, reject) => {
      let settled = false;
      const child = spawn(command, spec.args || [], {
        env: { ...Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|pathext|systemroot|comspec|temp|tmp|tmpdir|lang|prefix|ld_library_path)$/i.test(k))), ...(spec.env || {}) },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      session.child = child;
      let stderr = "";
      const failAll = (e: Error) => {
        session.dead = true;
        for (const [, p] of session.pending) { clearTimeout(p.timer); p.reject(e); }
        session.pending.clear();
      };
      const send = (obj: unknown) => { try { child.stdin.write(JSON.stringify(obj) + "\n"); } catch { /* ignore */ } };
      const handleMessage = (obj: any) => {
        if (!obj || typeof obj !== "object" || typeof obj.id === "undefined") return;
        const p = session.pending.get(Number(obj.id));
        if (!p) return;
        session.pending.delete(Number(obj.id));
        clearTimeout(p.timer);
        p.resolve(obj);
      };
      child.stdout.on("data", (d) => {
        session.buffer += d.toString("utf8");
        for (;;) {
          const idx = session.buffer.indexOf("\n");
          if (idx < 0) break;
          const line = session.buffer.slice(0, idx).trim();
          session.buffer = session.buffer.slice(idx + 1);
          if (!line.startsWith("{")) continue;
          try { handleMessage(JSON.parse(line)); } catch { /* ignore */ }
        }
      });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); if (stderr.length > 4000) stderr = stderr.slice(-4000); });
      child.on("error", (e) => {
        if (!settled) { settled = true; reject(new Error(`spawn failed: ${e.message}`)); }
        failAll(e);
      });
      child.on("exit", () => {
        if (!settled) { settled = true; reject(new Error(`MCP server exited early: ${stderr.trim().slice(-200)}`)); }
        failAll(new Error("MCP server exited"));
      });
      // initialize + tools/list handshake
      const initP = new Promise<any>((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`MCP initialize timeout: ${stderr.trim().slice(-200)}`)), 20000);
        timer.unref?.();
        session.pending.set(1, { resolve: res, reject: rej, timer });
      });
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "nexus", version: "1.0.0" } } });
      initP.then((init) => {
        if (init.error) throw new Error(String(init.error.message || "initialize failed"));
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        return new Promise<any>((res, rej) => {
          const timer = setTimeout(() => rej(new Error("tools/list timeout")), 20000);
          timer.unref?.();
          session.pending.set(2, { resolve: res, reject: rej, timer });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        });
      }).then((list) => {
        session.tools = Array.isArray(list?.result?.tools) ? list.result.tools : [];
        if (!settled) { settled = true; resolve(session); }
      }).catch((e) => {
        try { child.kill(); } catch { /* ignore */ }
        if (!settled) { settled = true; reject(e); }
      });
    });
  }

  private stdioRpc(spec: McpServerSpec, session: StdioSession, method: string, params: unknown, timeoutMs: number): Promise<any> {
    return new Promise((resolve, reject) => {
      if (session.dead) return reject(new Error("MCP session is dead"));
      const id = session.nextId++;
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`MCP ${method} timeout`));
      }, timeoutMs);
      timer.unref?.();
      session.pending.set(id, { resolve, reject, timer });
      session.lastUsed = Date.now();
      try {
        if (!session.child.stdin?.writable) throw new Error("MCP stdin closed");
        session.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (e) {
        session.pending.delete(id);
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  disposeAll(): void {
    for (const [, s] of this.sessions) { try { s.child.kill(); } catch { /* ignore */ } }
    this.sessions.clear();
  }
}

/** Probe a local Clash-style proxy port once; useful on hosts where direct egress is blocked. */
function probeTcp(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: boolean) => { if (!settled) { settled = true; try { sock.destroy(); } catch { /* ignore */ } resolve(v); } };
    const sock = netConnect({ host, port, timeout: timeoutMs });
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.once("timeout", () => done(false));
  });
}

/** Shared pool keyed by proxy env at creation. */
let sharedPool: McpPool | null = null;
export function getMcpPool(): McpPool {
  if (!sharedPool) {
    const envProxy = process.env.NEXUS_EXA_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || "";
    // When no explicit proxy is configured, lazily probe the common local Clash port once.
    // Failure to reach it costs at most one fast TCP probe and we fall back to direct.
    let probePromise: Promise<boolean> | null = null;
    sharedPool = new McpPool(envProxy);
    if (!envProxy) {
      const pool = sharedPool;
      pool.setProxyResolver(async () => {
        probePromise = probePromise || probeTcp("127.0.0.1", 7897);
        return (await probePromise) ? "http://127.0.0.1:7897" : "";
      });
    }
  }
  return sharedPool;
}
