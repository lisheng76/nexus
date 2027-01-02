import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import type { AgentDefinition } from "@nexus/contracts";

export type AgentStreamEvent =
  | { type: "session"; nativeSessionId: string }
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "text"; text: string }
  | { type: "tool_start"; id: string; name: string; args: unknown }
  | { type: "tool_end"; id: string; name: string; output: string; isError: boolean };

export interface AgentHistoryMessage {
  turnFiles?:import('./agentic/follow-up.js').TurnFiles;
  role: "user" | "assistant";
  content: string;
}

export type FollowUp = { text:string; images?:string[] };
// Only cancel the current model request. In-flight tools keep the run signal.
export class LiveInput {
  resetDraft?: (text:string,thinking:string)=>void;
  private queue: Array<() => Promise<FollowUp>> = [];
  private wake = new AbortController();
  private closed = false;
  constructor(readonly owner:string) {}
  get signal() { return this.wake.signal; }
  get pending() { return this.queue.length>0; }
  offer(user:string, load:()=>Promise<FollowUp>) {
    if (user!==this.owner || this.closed) return false;
    this.queue.push(load);
    this.wake.abort();
    return true;
  }
  async drain() {
    const result:FollowUp[]=[];
    while (this.queue.length) result.push(await this.queue.shift()!());
    this.wake=new AbortController();
    return result;
  }
  close() { this.closed=true; this.resetDraft=undefined; }
}

export interface AgentRunInput {
  reviewMessageId?:string;
  triggerText?:string;
  live?:LiveInput;
  audience?: 'direct'|'group'|'peer';
  prompt: string;
  cwd: string;
  userId?: string;
  nativeSessionId?: string | null;
  history?: AgentHistoryMessage[];
  /** Optional workspace-relative files referenced by the trigger message to sync to remote agents. */
  syncFiles?: string[];
  /** Stable key used by remote agents to isolate their workspace per chat session/group. */
  workspaceId?: string;
  /** Data-URL images attached to the triggering message (vision-capable agents). */
  images?: string[];
  signal?: AbortSignal;
  onEvent: (event: AgentStreamEvent) => void;
}

export interface AgentRunResult {
  nativeSessionId: string | null;
  text: string;
  thinking: string;
  stopReason: "stop" | "error" | "aborted";
  error?: string;
}

const IS_WINDOWS = process.platform === "win32";
const WIN_EXTS = [".exe", ".cmd", ".bat", ".com"];

/** Additional common install directories (npm/pnpm global, uv/pipx, bun, pi, winget, etc.). */
function commonBinDirs(): string[] {
  const home = homedir();
  const dirs: string[] = [];
  const add = (p: string | undefined | null) => {
    if (!p) return;
    const clean = String(p);
    if (clean && !dirs.includes(clean)) dirs.push(clean);
  };
  add(join(home, ".local", "bin"));
  add(join(home, ".pi", "agent", "bin"));
  add(join(home, ".bun", "bin"));
  add(join(home, ".cargo", "bin"));
  add(join(home, ".deno", "bin"));
  add(join(home, ".npm-global", "bin"));
  add(join(home, ".yarn", "bin"));
  add(join(home, "scoop", "shims"));
  add(join(home, "AppData", "Roaming", "npm"));
  add(join(home, "AppData", "Local", "pipx", "bin"));
  add(join(home, "AppData", "Local", "Microsoft", "WinGet", "Links"));
  add(join(home, "AppData", "Local", "Programs", "Python", "Scripts"));
  if (process.env.APPDATA) add(join(process.env.APPDATA, "npm"));
  if (process.env.LOCALAPPDATA) {
    add(join(process.env.LOCALAPPDATA, "pipx", "bin"));
    add(join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"));
  }
  // Python versioned Scripts directories (pip --user / uv tool installs).
  const pythonRoots = [
    join(home, "AppData", "Roaming", "Python"),
    join(home, "AppData", "Local", "Programs", "Python"),
  ];
  for (const root of pythonRoots) {
    try {
      for (const ent of readdirSync(root, { withFileTypes: true })) {
        if (ent.isDirectory()) add(join(root, ent.name, "Scripts"));
      }
    } catch { /* ignore missing dirs */ }
  }
  return dirs;
}

export function resolveBin(command: string): string | null {
  const raw = String(command || "").trim();
  if (!raw) return null;
  const tryFile = (p: string): string | null => {
    try {
      return statSync(p).isFile() ? p : null;
    } catch {
      return null;
    }
  };
  if (isAbsolute(raw) || raw.includes("/") || raw.includes("\\")) {
    if (existsSync(raw) && tryFile(raw)) return raw;
    if (IS_WINDOWS && !extname(raw)) {
      for (const ext of WIN_EXTS) {
        const hit = tryFile(raw + ext);
        if (hit) return hit;
      }
    }
    return null;
  }
  const pathDirs = String(process.env.PATH || "").split(delimiter).filter(Boolean);
  const dirs = Array.from(new Set([...pathDirs, ...commonBinDirs()]));
  for (const dir of dirs) {
    if (IS_WINDOWS) {
      if (extname(raw)) {
        const hit = tryFile(join(dir, raw));
        if (hit) return hit;
      } else {
        for (const ext of WIN_EXTS) {
          const hit = tryFile(join(dir, raw + ext));
          if (hit) return hit;
        }
      }
    } else {
      const hit = tryFile(join(dir, raw));
      if (hit) return hit;
    }
  }
  return null;
}

const usedSubstDrives = new Set<string>();

/** Map a workspace directory to a temporary drive root so Git/aider cannot discover a parent .git repo. */
function mapWorkspaceDrive(cwd: string): { drive: string; cwd: string } | null {
  if (!IS_WINDOWS) return null;
  for (const letter of "ZYXWVUTSRQPONMLKJIHG") {
    const drive = `${letter}:`;
    if (usedSubstDrives.has(drive) || existsSync(`${drive}\\`)) continue;
    usedSubstDrives.add(drive);
    try {
      const res = spawnSync("subst", [drive, cwd], { windowsHide: true, encoding: "utf8" });
      if (res.status === 0 && existsSync(`${drive}\\`)) return { drive, cwd: `${drive}\\` };
    } catch { /* try next letter */ }
    usedSubstDrives.delete(drive);
  }
  return null;
}

function unmapWorkspaceDrive(drive: string): void {
  try { spawnSync("subst", [drive, "/D"], { windowsHide: true, encoding: "utf8" }); } catch { /* ignore */ }
  usedSubstDrives.delete(drive);
}

function quoteCmdArg(value: string): string {
  const s = String(value).replace(/\r?\n/g, " ");
  if (s === "") return '""';
  if (/^[A-Za-z0-9_./:\\-]+$/.test(s)) return s;
  return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"';
}

function spawnProcess(bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcess {
  const ext = extname(bin).toLowerCase();
  if (IS_WINDOWS && (ext === ".cmd" || ext === ".bat")) {
    const line = [bin, ...args].map(quoteCmdArg).join(" ");
    const comspec = process.env.ComSpec || "cmd.exe";
    return spawn(comspec, ["/d", "/s", "/c", '"' + line + '"'], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

function killTree(proc: ChildProcess): void {
  if (!proc || !proc.pid) return;
  if (IS_WINDOWS) {
    try {
      const killer = spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.on("error", () => { try { proc.kill("SIGKILL"); } catch { /* ignore */ } });
    } catch {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
    }
  } else {
    try { proc.kill("SIGTERM"); } catch { /* ignore */ }
    setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* ignore */ } }, 1500).unref();
  }
}

function stripAnsi(text: string): string {
  return String(text || "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "");
}

function extractText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractText).filter(Boolean).join("");
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.text === "string") return o.text;
    if (typeof o.content === "string") return o.content;
    if (Array.isArray(o.content)) return extractText(o.content);
    if (typeof o.output === "string") return o.output;
    if (typeof o.result === "string") return o.result;
  }
  return "";
}

function parseJsonLine(line: string): any | null {
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

export function adapterSupportsSteer(agent: AgentDefinition): boolean {
  const cfg = (agent.config || {}) as Record<string, unknown>;
  if (typeof cfg.steer === "boolean") return cfg.steer;
  const adapter = adapterFor(agent);
  // Stateless/restartable adapters can be steered by aborting the current run and
  // immediately restarting with the same context plus the new message.
  return adapter === "echo" || adapter === "openai" || adapter === "generic";
}

export function adapterFor(agent: AgentDefinition): string {
  const cfg = (agent.config || {}) as Record<string, unknown>;
  if (typeof cfg.adapter === "string" && cfg.adapter.trim()) return cfg.adapter.trim().toLowerCase();
  const command = String(cfg.command || "").toLowerCase();
  if (agent.id === "echo" || command === "echo") return "echo";
  if (agent.id.includes("prime") || command.includes("prime-agent")) return "prime-agent";
  if (agent.id === "pi" || command === "pi" || command === "pi.cmd" || command === "pi.exe") return "pi";
  if (agent.id.includes("aider") || command.includes("aider")) return "aider";
  if (agent.id === "dsh" || command === "dsh") return "dsh";
  if (agent.id.includes("opencode") || command.includes("opencode")) return "opencode";
  if (agent.id.includes("gemini") || command.includes("gemini")) return "gemini";
  if (agent.id.includes("workbuddy") || command.includes("codebuddy")) return "workbuddy";
  if (agent.id.includes("claude") || command === "claude") return "claude";
  if (agent.id.includes("codex") || command === "codex") return "codex";
  if (typeof cfg.url === "string" || typeof cfg.baseUrl === "string") return "openai";
  return "generic";
}

interface ProcCollector {
  text: string;
  thinking: string;
  sessionId: string | null;
  toolSeq: number;
}

function makeCollector(input: AgentRunInput): ProcCollector {
  return { text: "", thinking: "", sessionId: input.nativeSessionId || null, toolSeq: 0 };
}

function emitText(input: AgentRunInput, col: ProcCollector, delta: string): void {
  if (!delta) return;
  col.text += delta;
  input.onEvent({ type: "text_delta", delta });
}

function emitThinking(input: AgentRunInput, col: ProcCollector, delta: string): void {
  if (!delta) return;
  col.thinking += delta;
  input.onEvent({ type: "thinking_delta", delta });
}

function setSession(input: AgentRunInput, col: ProcCollector, sid: string): void {
  if (!sid || col.sessionId === sid) return;
  col.sessionId = sid;
  input.onEvent({ type: "session", nativeSessionId: sid });
}

function agentTimeoutMs(cfg: Record<string, unknown>): number {
  const raw = cfg.timeoutSeconds;
  if (raw === undefined || raw === null || raw === "") return 0;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

function llmEnv(cfg: Record<string, unknown>): Record<string, string> {
  const llm = (cfg as any)._llm;
  if (!llm || typeof llm !== "object") return {};
  const out: Record<string, string> = {};
  if (llm.providerId) out.NEXUS_LLM_PROVIDER_ID = String(llm.providerId);
  if (llm.baseUrl) out.NEXUS_LLM_BASE_URL = String(llm.baseUrl);
  if (llm.apiKey) out.NEXUS_LLM_API_KEY = String(llm.apiKey);
  if (llm.model) out.NEXUS_LLM_MODEL = String(llm.model);
  // Common OpenAI-compatible CLI conventions; only set when a provider was explicitly selected for the agent.
  if (llm.baseUrl) out.OPENAI_BASE_URL = String(llm.baseUrl);
  if (llm.baseUrl) out.OPENAI_API_BASE = String(llm.baseUrl);
  if (llm.apiKey) out.OPENAI_API_KEY = String(llm.apiKey);
  const primeDir = (cfg as any).primeAgentDir;
  if (typeof primeDir === "string" && primeDir) out.PRIME_AGENT_CODING_AGENT_DIR = primeDir;
  const mcpServers = (cfg as any)._mcpServers;
  if (Array.isArray(mcpServers) && mcpServers.length) out.NEXUS_MCP_SERVERS = JSON.stringify(mcpServers);
  return out;
}

async function runStreamingProcess(
  input: AgentRunInput,
  col: ProcCollector,
  opts: {
    command: string;
    args: string[];
    promptVia: "stdin" | "arg";
    parseLine?: (line: string, ev: (e: AgentStreamEvent) => void) => void;
    parseTextLine?: (line: string, ev: (e: AgentStreamEvent) => void) => void;
    textMode?: boolean;
    timeoutMs?: number;
    extraEnv?: Record<string, string>;
    cwdOverride?: string;
    stopOnLine?: (line: string) => string | null;
  },
): Promise<AgentRunResult> {
  const bin = resolveBin(opts.command);
  if (!bin) {
    return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "error", error: `找不到可执行文件: ${opts.command}` };
  }
  const args = [...opts.args];
  if (opts.promptVia === "arg") args.push(input.prompt);
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1", ...(opts.extraEnv || {}) };
  const proc = spawnProcess(bin, args, { cwd: opts.cwdOverride || input.cwd, env });
  let stderr = "";
  let finished = false;
  let forcedError: string | null = null;
  let abortListener: (() => void) | null = null;
  const timeoutMs = opts.timeoutMs ?? 0;
  let timer: NodeJS.Timeout | null = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      if (finished) return;
      stderr += "\n[nexus] timeout";
      killTree(proc);
    }, timeoutMs);
    if (timer.unref) timer.unref();
  }

  if (input.signal) {
    abortListener = () => killTree(proc);
    if (input.signal.aborted) abortListener();
    else input.signal.addEventListener("abort", abortListener, { once: true });
  }
  proc.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
    if (stderr.length > 20000) stderr = stderr.slice(-20000);
  });
  const onLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim()) return;
    if (opts.stopOnLine && !forcedError) {
      const stop = opts.stopOnLine(line);
      if (stop) {
        forcedError = stop;
        killTree(proc);
        return;
      }
    }
    if (opts.textMode) {
      const clean = stripAnsi(line);
      if (opts.parseTextLine) opts.parseTextLine(clean, (e) => input.onEvent(e));
      else if (clean) emitText(input, col, clean + "\n");
      return;
    }
    const ev = parseJsonLine(line);
    if (ev && opts.parseLine) opts.parseLine(line, (e) => input.onEvent(e));
    else if (!line.trimStart().startsWith("{")) {
      const clean = stripAnsi(line);
      if (clean.trim()) emitText(input, col, clean + "\n");
    }
  };
  if (proc.stdout) {
    let buf = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        onLine(line);
      }
    });
    proc.stdout.on("end", () => {
      if (buf.trim()) onLine(buf);
      buf = "";
    });
  }

  if (proc.stdin) {
    proc.stdin.on("error", () => {});
    try {
      if (opts.promptVia === "stdin") {
        proc.stdin.write(input.prompt);
        proc.stdin.end();
      } else {
        proc.stdin.end();
      }
    } catch {
      /* ignore */
    }
  }

  const code = await new Promise<number | null>((resolveExit) => {
    proc.once("error", (err) => {
      stderr += `\n${err.message}`;
      resolveExit(-1);
    });
    proc.once("close", (c) => resolveExit(c));
  });
  finished = true;
  if (timer) clearTimeout(timer);
  if (abortListener && input.signal) input.signal.removeEventListener("abort", abortListener);
  if (input.signal?.aborted) {
    return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "aborted", error: "已中止" };
  }
  if (forcedError) {
    return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "error", error: forcedError };
  }
  if (code !== 0) {
    const msg = (stderr || "").trim().slice(-800) || `进程退出码 ${code}`;
    return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "error", error: msg };
  }
  return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "stop" };
}

function handleEvent(input: AgentRunInput, col: ProcCollector, event: AgentStreamEvent): void {
  if (event.type === "text_delta") emitText(input, col, event.delta);
  else if (event.type === "thinking_delta") emitThinking(input, col, event.delta);
  else if (event.type === "session") setSession(input, col, event.nativeSessionId);
  else input.onEvent(event);
}

function makeGenericEventParser(emit: (e: AgentStreamEvent) => void) {
  let toolSeq = 0;
  let sawText = false;
  let sawThinking = false;
  return (line: string) => {
    const ev = parseJsonLine(line);
    if (!ev) {
      const clean = stripAnsi(line);
      if (clean.trim()) { sawText = true; emit({ type: "text_delta", delta: clean + "\n" }); }
      return;
    }
    // Prime Agent / Pi style
    if (ev.type === "session") {
      const sid = typeof ev.sessionId === "string" ? ev.sessionId : (typeof ev.id === "string" && ev.id && ev.version != null ? ev.id : "");
      if (sid) emit({ type: "session", nativeSessionId: sid });
      return;
    }
    if (ev.type === "message_update" && ev.assistantMessageEvent) {
      const ae = ev.assistantMessageEvent;
      if (ae.type === "text_delta" && typeof ae.delta === "string") { sawText = true; emit({ type: "text_delta", delta: ae.delta }); }
      else if (ae.type === "thinking_delta" && typeof ae.delta === "string") { sawThinking = true; emit({ type: "thinking_delta", delta: ae.delta }); }
      return;
    }
    if (ev.type === "message_end" && ev.message && ev.message.role === "assistant" && Array.isArray(ev.message.content)) {
      for (const b of ev.message.content) {
        if (b && b.type === "text" && typeof b.text === "string" && !sawText) { sawText = true; emit({ type: "text_delta", delta: b.text }); }
        else if (b && b.type === "thinking" && typeof b.thinking === "string" && !sawThinking) { sawThinking = true; emit({ type: "thinking_delta", delta: b.thinking }); }
      }
      return;
    }
    // DSH style
    if (ev.type === "thinking" && typeof ev.text === "string") { sawThinking = true; emit({ type: "thinking_delta", delta: ev.text }); return; }
    if (ev.type === "text" && typeof ev.text === "string") { sawText = true; emit({ type: "text_delta", delta: ev.text }); return; }
    if (ev.type === "tool_call") {
      const id = ev.callId || ev.toolCallId || `tool-${++toolSeq}`;
      emit({ type: "tool_start", id, name: ev.tool || ev.name || "tool", args: ev.input ?? ev.arguments ?? {} });
      return;
    }
    if (ev.type === "tool_result" || ev.type === "tool_execution_end") {
      const id = ev.callId || ev.toolCallId || "";
      const out = extractText(ev.result ?? ev.output ?? ev.content ?? "");
      const isError = ev.status === "error" || !!ev.isError || !!ev.is_error || !!ev.error;
      emit({ type: "tool_end", id, name: ev.toolName || ev.tool || "", output: out, isError });
      return;
    }
    if (ev.type === "tool_execution_start") {
      emit({ type: "tool_start", id: ev.toolCallId || `tool-${++toolSeq}`, name: ev.toolName || "tool", args: ev.args ?? {} });
      return;
    }
    // OpenAI / generic delta
    if (Array.isArray(ev.choices)) {
      for (const choice of ev.choices) {
        const part = choice?.delta || choice?.message || {};
        if (typeof part.content === "string" && part.content) emit({ type: "text_delta", delta: part.content });
        if (typeof part.reasoning_content === "string" && part.reasoning_content) emit({ type: "thinking_delta", delta: part.reasoning_content });
      }
      return;
    }
    if (ev.type === "error") {
      const msg = extractText(ev.error ?? ev.message ?? ev.content) || "智能体执行失败";
      emit({ type: "tool_end", id: "", name: "", output: msg, isError: true });
    }
  };
}

async function runEcho(input: AgentRunInput, col: ProcCollector): Promise<AgentRunResult> {
  const sid = col.sessionId || `echo-${randomUUID()}`;
  setSession(input, col, sid);
  const output = `Echo: ${input.prompt}`;
  for (let i = 0; i < output.length; i += 12) {
    const chunk = output.slice(i, i + 12);
    emitText(input, col, chunk);
    await new Promise((r) => setTimeout(r, 1));
  }
  return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "stop" };
}

async function runPrimeAgent(input: AgentRunInput, col: ProcCollector, cfg: Record<string, unknown>): Promise<AgentRunResult> {
  const command = String(cfg.command || "prime-agent");
  const args = ["--mode", "json", "--offline"];
  if (col.sessionId) args.push("--resume", col.sessionId);
  if (typeof cfg.provider === "string" && cfg.provider) args.push("--provider", cfg.provider);
  if (typeof cfg.model === "string" && cfg.model) args.push("--model", cfg.model);
  const parser = makeGenericEventParser((e) => handleEvent(input, col, e));
  // Prime Agent stays alive after a failed overflow recovery; stop it and let the caller retry with a fresh session.
  const stopOnLine = (line: string): string | null => {
    try {
      const ev = JSON.parse(line);
      if (ev?.type === "compaction_outcome") {
        const outcome = String(ev.outcome || ev.details?.outcome || "");
        const content = String(ev.content || "");
        if (outcome === "failed" || /context overflow recovery failed/i.test(content)) {
          return "context overflow: Prime Agent compaction failed";
        }
      }
    } catch { /* ignore non-JSON lines */ }
    return null;
  };
  return await runStreamingProcess(input, col, {
    command,
    args,
    promptVia: "stdin",
    parseLine: (line) => parser(line),
    timeoutMs: agentTimeoutMs(cfg),
    extraEnv: llmEnv(cfg),
    stopOnLine,
  });
}

async function runPi(input: AgentRunInput, col: ProcCollector, cfg: Record<string, unknown>): Promise<AgentRunResult> {
  const command = String(cfg.command || "pi");
  const args = ["--mode", "json", "--offline", "--print"];
  if (typeof cfg.piAgentDir === "string" && cfg.piAgentDir) args.push("--agent-dir", cfg.piAgentDir);
  if (col.sessionId) args.push("--session-id", col.sessionId);
  if (typeof cfg.provider === "string" && cfg.provider) args.push("--provider", cfg.provider);
  if (typeof cfg.model === "string" && cfg.model) args.push("--model", cfg.model);
  const parser = makeGenericEventParser((e) => handleEvent(input, col, e));
  return await runStreamingProcess(input, col, {
    command,
    args,
    promptVia: "stdin",
    parseLine: (line) => parser(line),
    timeoutMs: agentTimeoutMs(cfg),
    extraEnv: llmEnv(cfg),
  });
}

async function runAider(input: AgentRunInput, col: ProcCollector, cfg: Record<string, unknown>): Promise<AgentRunResult> {
  const command = String(cfg.command || "aider");
  const args = ["--no-pretty", "--no-stream", "--no-git", "--no-auto-commits", "--no-check-update", "--no-show-model-warnings", "--yes-always"];
  if (typeof cfg.model === "string" && cfg.model && cfg.model !== "default") args.push("--model", cfg.model);
  args.push("--message");
  const ignored = /^(Detected dumb terminal|Note: in-chat filenames|Cur working dir:|Git working dir:|^-{3,}|Git repository created|Added \.aider|Warning:|Repo-map|Aider v|Model:|Main model:|Weak model:|Editor model:|Git repo:|Using git|Aider is|Creating empty|Adding .*to the repo|Open file|Tokens:|Cost:|Cache|Total|Sent |Applied edit|Commit |You can skip this|Use \/help|^$)/i;
  const collected: string[] = [];
  const historyBase = join(tmpdir(), `nexus-aider-${randomUUID()}`);
  const inputHistoryFile = `${historyBase}.input.history`;
  const chatHistoryFile = `${historyBase}.chat.history.md`;
  const historyArgs = ["--input-history-file", inputHistoryFile, "--chat-history-file", chatHistoryFile];
  // Insert history args before --message (which must be immediately followed by the prompt).
  const messageIdx = args.indexOf("--message");
  args.splice(messageIdx, 0, ...historyArgs);
  const mapped = mapWorkspaceDrive(input.cwd);
  try {
    const res = await runStreamingProcess(input, col, {
      command,
      args,
      promptVia: "arg",
      textMode: true,
      parseTextLine: (line) => {
        const clean = String(line || "").replace(/\s+$/, "");
        if (clean) collected.push(clean);
      },
      timeoutMs: agentTimeoutMs(cfg),
      cwdOverride: mapped?.cwd,
      extraEnv: {
        ...llmEnv(cfg),
        // Aider uses Python/Rich; force UTF-8 stdio so characters like "►" do not crash with GBK errors.
        PYTHONIOENCODING: "utf-8",
        PYTHONUTF8: "1",
        TERM: "xterm-256color",
        COLUMNS: "120",
        GIT_CEILING_DIRECTORIES: dirname(input.cwd),
        AIDER_GIT: "false",
      },
    });
    if (res.stopReason === "stop") {
      const bullet = /^[\s\u25A0-\u25FF\u2190-\u21FF\u2B00-\u2BFF]+/;
      const cleaned = collected
        .map((line) => line.replace(bullet, ""))
        .filter((line) => line.trim() && !ignored.test(line.trim()));
      const answerIdx = cleaned.findIndex((line) => /^\*{0,2}\s*ANSWER\s*\*{0,2}\s*$/i.test(line.trim()));
      const answerLines = answerIdx >= 0 ? cleaned.slice(answerIdx + 1) : cleaned;
      const outLines = answerLines.length ? answerLines : cleaned;
      const text = outLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
      if (text) {
        const delta = `${text}\n`;
        col.text += delta;
        input.onEvent({ type: "text_delta", delta });
        res.text = col.text;
      }
    }
    return res;
  } finally {
    if (mapped) unmapWorkspaceDrive(mapped.drive);
    try { rmSync(inputHistoryFile, { force: true }); } catch { /* ignore */ }
    try { rmSync(chatHistoryFile, { force: true }); } catch { /* ignore */ }
  }
}

async function runDsh(input: AgentRunInput, col: ProcCollector, cfg: Record<string, unknown>): Promise<AgentRunResult> {
  const command = String(cfg.command || "dsh");
  const args = ["--profile", String(cfg.profile || "headless"), "--permission-mode", String(cfg.permissionMode || "danger-full-access"), "--json"];
  if (col.sessionId) args.push("--session-id", col.sessionId);
  const parser = makeGenericEventParser((e) => handleEvent(input, col, e));
  return await runStreamingProcess(input, col, {
    command,
    args,
    promptVia: "stdin",
    parseLine: (line) => parser(line),
    timeoutMs: agentTimeoutMs(cfg),
    extraEnv: llmEnv(cfg),
  });
}

async function runClaudeLike(input: AgentRunInput, col: ProcCollector, cfg: Record<string, unknown>, defaultCommand: string, skipPermissions: boolean): Promise<AgentRunResult> {
  const command = String(cfg.command || defaultCommand);
  const sessionId = col.sessionId || randomUUID();
  setSession(input, col, sessionId);
  const proxy = cfg._claudeProxy && typeof cfg._claudeProxy === "object" ? cfg._claudeProxy as { token?: string; url?: string } : null;
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  if (skipPermissions) args.push("--dangerously-skip-permissions");
  if (col.sessionId) {
    const isNew = !input.nativeSessionId;
    args.push(isNew ? "--session-id" : "--resume", sessionId);
  }
  if (!proxy?.token && typeof cfg.model === "string" && cfg.model) args.push("--model", cfg.model);
  let toolSeq = 0;
  let claudeError = "";
  const parseLine = (line: string) => {
    const ev = parseJsonLine(line);
    if (!ev) {
      const clean = stripAnsi(line);
      if (clean.trim()) emitText(input, col, clean + "\n");
      return;
    }
    if (ev.type === "system" && ev.session_id) setSession(input, col, String(ev.session_id));
    if (ev.type === "assistant" && ev.message && Array.isArray(ev.message.content)) {
      for (const b of ev.message.content) {
        if (!b) continue;
        if (b.type === "text" && b.text) emitText(input, col, String(b.text));
        else if (b.type === "thinking" && (b.thinking || b.text)) emitThinking(input, col, String(b.thinking || b.text));
        else if (b.type === "tool_use") {
          const id = String(b.id || `tool-${++toolSeq}`);
          input.onEvent({ type: "tool_start", id, name: String(b.name || "tool"), args: b.input ?? {} });
        }
      }
    }
    if (ev.type === "user" && ev.message && Array.isArray(ev.message.content)) {
      for (const b of ev.message.content) {
        if (b && b.type === "tool_result") {
          input.onEvent({ type: "tool_end", id: String(b.tool_use_id || ""), name: "", output: extractText(b.content), isError: !!b.is_error });
        }
      }
    }
    if (ev.type === "result") {
      if (ev.session_id) setSession(input, col, String(ev.session_id));
      if (!col.text && typeof ev.result === "string") emitText(input, col, ev.result);
      if (ev.is_error) {
        const msg = typeof ev.result === "string" ? ev.result : "执行失败";
        claudeError = msg;
        input.onEvent({ type: "tool_end", id: "", name: "", output: msg, isError: true });
      }
    }
  };
  const claudeEnv = llmEnv(cfg);
  if (proxy?.token && proxy?.url) {
    claudeEnv.ANTHROPIC_BASE_URL = proxy.url;
    claudeEnv.ANTHROPIC_AUTH_TOKEN = proxy.token;
    claudeEnv.ANTHROPIC_API_KEY = proxy.token;
    claudeEnv.ANTHROPIC_MODEL = "nexus";
    claudeEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  }
  // WorkBuddy / CodeBuddy only accepts models declared in models.json; inject the selected Nexus
  // provider as a project-local custom OpenAI-compatible model so it works with any provider/model.
  const isWorkbuddy = String(cfg.adapter || "") === "workbuddy" || /codebuddy/i.test(command);
  const llmForWorkbuddy = cfg._llm && typeof cfg._llm === "object" ? cfg._llm as Record<string, unknown> : null;
  if (isWorkbuddy && !proxy?.token && llmForWorkbuddy && typeof llmForWorkbuddy.baseUrl === "string" && llmForWorkbuddy.baseUrl) {
    const model = String(cfg.model || llmForWorkbuddy.model || "").trim();
    if (model) {
      try {
        const baseUrl = String(llmForWorkbuddy.baseUrl).replace(/\/+$/, "");
        const url = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
        const cbDir = join(input.cwd, ".codebuddy");
        mkdirSync(cbDir, { recursive: true });
        writeFileSync(join(cbDir, "models.json"), JSON.stringify({
          models: [{
            id: model,
            name: model,
            vendor: String(llmForWorkbuddy.providerName || "Nexus"),
            apiKey: "${NEXUS_LLM_API_KEY}",
            maxInputTokens: 131072,
            maxOutputTokens: 16384,
            url,
            supportsToolCall: true,
            supportsImages: false,
          }],
          availableModels: [model],
        }, null, 2), "utf8");
        claudeEnv.CODEBUDDY_MODEL = model;
      } catch { /* ignore custom model config errors */ }
    }
  }
  const res = await runStreamingProcess(input, col, {
    command,
    args,
    promptVia: "stdin",
    parseLine,
    timeoutMs: agentTimeoutMs(cfg),
    extraEnv: claudeEnv,
  });
  if (proxy?.token && !col.text.trim() && res.stopReason !== "aborted") {
    const llm = cfg._llm && typeof cfg._llm === "object" ? cfg._llm as Record<string, unknown> : null;
    if (llm && typeof llm.baseUrl === "string" && llm.baseUrl && typeof llm.model === "string" && llm.model) {
      const fallback = await runOpenAiCompatible(input, col, cfg);
      if (fallback.text.trim() || fallback.stopReason === "error") return fallback;
    }
  }
  if (claudeError) return { ...res, stopReason: "error", error: claudeError };
  return res;
}

async function runGemini(input: AgentRunInput, col: ProcCollector, cfg: Record<string, unknown>): Promise<AgentRunResult> {
  const command = String(cfg.command || "gemini");
  const sessionId = col.sessionId || randomUUID();
  setSession(input, col, sessionId);
  const args = input.nativeSessionId ? ["--resume", sessionId, "-p", ""] : ["--session-id", sessionId, "-p", ""];
  if (typeof cfg.model === "string" && cfg.model && cfg.model !== "default") args.push("--model", cfg.model);
  return await runStreamingProcess(input, col, {
    command,
    args,
    promptVia: "stdin",
    textMode: true,
    timeoutMs: agentTimeoutMs(cfg),
    extraEnv: llmEnv(cfg),
  });
}

async function runOpenCode(input: AgentRunInput, col: ProcCollector, cfg: Record<string, unknown>): Promise<AgentRunResult> {
  const command = String(cfg.command || "opencode");
  // --thinking keeps model reasoning in separate `reasoning` events instead of leaking into spoken text.
  const args = ["run", "--format", "json", "--thinking"];
  if (col.sessionId) args.push("--session", col.sessionId);
  const llm = cfg._llm && typeof cfg._llm === "object" ? cfg._llm as Record<string, unknown> : null;
  const extraEnv = llmEnv(cfg);
  let configDir = "";
  if (llm && typeof llm.baseUrl === "string" && llm.baseUrl && typeof llm.model === "string" && llm.model) {
    const model = llm.model;
    const provider: Record<string, unknown> = {
      name: "Nexus LLM",
      package: "@ai-sdk/openai-compatible",
      settings: { baseURL: llm.baseUrl, ...(typeof llm.apiKey === "string" && llm.apiKey ? { apiKey: llm.apiKey } : {}) },
      models: { [model]: { name: model } },
    };
    const content = {
      $schema: "https://opencode.ai/v2/config.json",
      model: `nexus/${model}`,
      providers: { nexus: provider },
    };
    // A private standalone server plus an empty config directory guarantees OPENCODE_CONFIG_CONTENT
    // is applied (the shared background service ignores per-run environment overrides).
    configDir = mkdtempSync(join(tmpdir(), "nexus-opencode-"));
    extraEnv.OPENCODE_CONFIG_DIR = configDir;
    extraEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify(content);
    extraEnv.OPENCODE_DISABLE_AUTOUPDATE = "1";
    extraEnv.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
    args.unshift("--standalone");
    args.push("--model", `nexus/${model}`);
  } else if (typeof cfg.model === "string" && cfg.model && cfg.model !== "default") args.push("--model", cfg.model);
  let toolSeq = 0;
  let runtimeError = "";
  const parseLine = (line: string) => {
    const ev = parseJsonLine(line);
    if (!ev) return;
    if (typeof ev.sessionID === "string" && ev.sessionID) setSession(input, col, ev.sessionID);
    if (ev.type === "error") {
      const err = ev.error ?? ev.message ?? ev;
      runtimeError = extractText(typeof err === "string" ? err : err?.message ?? err?.data?.message ?? err) || "OpenCode 执行失败";
      return;
    }
    if (ev.type === "text" && ev.part && typeof ev.part.text === "string") emitText(input, col, ev.part.text);
    else if (ev.type === "reasoning" && ev.part && typeof ev.part.text === "string") emitThinking(input, col, ev.part.text);
    else if (ev.type === "tool_use" && ev.part) {
      const id = String(ev.part.callID || ev.part.id || `tool-${++toolSeq}`);
      input.onEvent({ type: "tool_start", id, name: String(ev.part.tool || ev.part.name || "tool"), args: ev.part.state?.input ?? ev.part.input ?? {} });
    } else if (ev.type === "tool_result" && ev.part) {
      input.onEvent({ type: "tool_end", id: String(ev.part.callID || ev.part.id || ""), name: String(ev.part.tool || ""), output: extractText(ev.part.state?.output ?? ev.part.output ?? ""), isError: !!ev.part.isError });
    }
  };
  let res: AgentRunResult;
  try {
    res = await runStreamingProcess(input, col, {
      command,
      args,
      promptVia: "stdin",
      parseLine,
      timeoutMs: agentTimeoutMs(cfg),
      extraEnv,
    });
  } finally {
    if (configDir) {
      try { rmSync(configDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  if (runtimeError && (res.stopReason === "error" || !res.text.trim())) {
    return { ...res, stopReason: "error", error: runtimeError };
  }
  return res;
}

async function runCodex(input: AgentRunInput, col: ProcCollector, cfg: Record<string, unknown>): Promise<AgentRunResult> {
  const command = String(cfg.command || "codex");
  const base = ["--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"];
  if (typeof cfg.model === "string" && cfg.model && cfg.model !== "default") base.push("--model", cfg.model);
  const args = col.sessionId
    ? ["exec", "resume", ...base, col.sessionId, "-"]
    : ["exec", ...base, "-"];
  let toolSeq = 0;
  const parseLine = (line: string) => {
    const ev = parseJsonLine(line);
    if (!ev) return;
    if (ev.type === "thread.started" && ev.thread_id) setSession(input, col, String(ev.thread_id));
    if (ev.type === "item.completed" && ev.item) {
      const item = ev.item;
      if (item.type === "agent_message" && typeof item.text === "string") emitText(input, col, item.text);
      else if (item.type === "reasoning" && typeof item.text === "string") emitThinking(input, col, item.text);
      else if (item.type === "command_execution") {
        const id = String(item.id || `tool-${++toolSeq}`);
        input.onEvent({ type: "tool_start", id, name: "command", args: { command: item.command || "" } });
        input.onEvent({ type: "tool_end", id, name: "command", output: extractText(item.aggregated_output ?? item.output ?? ""), isError: item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0) });
      }
    }
    if (ev.type === "error") {
      input.onEvent({ type: "tool_end", id: "", name: "", output: extractText(ev.message ?? ev.error) || "Codex error", isError: true });
    }
  };
  const extraEnv = { ...llmEnv(cfg) };
  if (typeof cfg.codexHome === "string" && cfg.codexHome) extraEnv.CODEX_HOME = cfg.codexHome;
  return await runStreamingProcess(input, col, {
    command,
    args,
    promptVia: "stdin",
    parseLine,
    timeoutMs: agentTimeoutMs(cfg),
    extraEnv,
  });
}

async function runOpenAiCompatible(input: AgentRunInput, col: ProcCollector, cfg: Record<string, unknown>): Promise<AgentRunResult> {
  const llm = (cfg._llm && typeof cfg._llm === "object") ? cfg._llm as Record<string, unknown> : null;
  const baseUrl = String(cfg.baseUrl || cfg.url || llm?.baseUrl || "").replace(/\/+$/, "");
  const model = String(cfg.model || llm?.model || "");
  const apiKey = String(cfg.apiKey ?? llm?.apiKey ?? "");
  if (!baseUrl || !model) {
    return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "error", error: "缺少 LLM 配置：请在智能体列表中为该 Agent 选择默认大模型（或提供 config.baseUrl 与 config.model）" };
  }

  // Agentic path: tools, file/command execution, MCP, memory, skills, delegation,
  // image input, and automatic history compression — all in-process.
  const agentic = (cfg as any)._agentic;
  if (agentic && typeof agentic === "object") {
    const { runAgenticLoop } = await import("./agentic/loop.js");
    const ctx = {
      workspace: input.cwd,
      userId: agentic.shared ? undefined : input.userId,
      shared: agentic.shared,
      userRole: String((agentic as any).userRole || "user"),
      canRunCommands: !!(agentic as any).canRunCommands,
      db: (agentic as any).db,
      memoryRoot: agentic.memoryRoot,
      reviews:agentic.reviews,agentId:agentic.agentId,
      reviewMessageId:input.reviewMessageId,
      originalRequest: agentic.originalRequest,
      resourceCounts: agentic.resourceCounts,
      unrestricted: !!agentic.unrestricted,
      mcpServers: Array.isArray((agentic as any).mcpServers) ? (agentic as any).mcpServers : [],
      mcpRemote: typeof (agentic as any).mcpRemote === "function" ? (agentic as any).mcpRemote : undefined,
      toolPriority: Array.isArray((agentic as any).toolPriority) ? (agentic as any).toolPriority : undefined,
      webSearchEnabled: (agentic as any).webSearchEnabled !== false,
    };
    const out = await runAgenticLoop({
      live: input.live,
      baseUrl,
      apiKey,
      model,
      systemPrompt: typeof cfg.systemPrompt === "string" ? cfg.systemPrompt : "",
      history: input.history || [],
      prompt: input.prompt,
      images: Array.isArray((input as any).images) ? (input as any).images : [],
      ctx,
      maxIterations: Number((cfg as any).maxIterations) || undefined,
      compressChars: Number((cfg as any).compressChars) || 60000,
      timeoutMs: agentTimeoutMs(cfg) || 0,
      signal: input.signal,
      onTextDelta: (delta) => emitText(input, col, delta),
      onThinkingDelta: (delta) => emitThinking(input, col, delta),
      onToolStart: (id, name, args) => input.onEvent({ type: "tool_start", id, name, args }),
      onToolEnd: (id, name, output, isError) => input.onEvent({ type: "tool_end", id, name, output, isError }),
    });
    return { nativeSessionId: col.sessionId, text: out.text, thinking: out.thinking, stopReason: out.stopReason, error: out.error };
  }

  const messages: Array<{ role: string; content: string }> = [];
  if (typeof cfg.systemPrompt === "string" && cfg.systemPrompt) messages.push({ role: "system", content: cfg.systemPrompt });
  for (const h of input.history || []) messages.push({ role: h.role, content: h.content });
  messages.push({ role: "user", content: input.prompt });
  const url = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, messages, stream: true }),
      signal: input.signal,
    });
  } catch (e) {
    return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "error", error: String((e as Error)?.message || e) };
  }
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "error", error: `HTTP ${res.status}: ${text.slice(0, 500)}` };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const parseLine = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    const ev = parseJsonLine(data);
    if (!ev) return;
    for (const choice of ev.choices || []) {
      const part = choice.delta || choice.message || {};
      if (typeof part.content === "string" && part.content) emitText(input, col, part.content);
      if (typeof part.reasoning_content === "string" && part.reasoning_content) emitThinking(input, col, part.reasoning_content);
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        parseLine(line);
      }
    }
    if (buf.trim()) parseLine(buf);
  } catch (e) {
    if (input.signal?.aborted) return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "aborted", error: "已中止" };
    return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "error", error: String((e as Error)?.message || e) };
  }
  return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "stop" };
}

async function runGeneric(input: AgentRunInput, col: ProcCollector, cfg: Record<string, unknown>): Promise<AgentRunResult> {
  const command = String(cfg.command || "");
  if (!command) return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "error", error: "缺少 config.command" };
  const rawArgs = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
  const rawContinue = Array.isArray(cfg.continueArgs) ? cfg.continueArgs.map(String) : rawArgs;
  const template = col.sessionId && Array.isArray(cfg.continueArgs) ? rawContinue : rawArgs;
  const model = typeof cfg.model === "string" ? cfg.model : "";
  const args = template.map((a) => a
    .replace(/\{\{\s*session_id\s*\}\}/g, () => col.sessionId || "")
    .replace(/\{\{\s*model\s*\}\}/g, () => model));
  const promptVia = cfg.promptVia === "arg" ? "arg" : "stdin";
  const inputFormat = String(cfg.inputFormat || cfg.format || "text").toLowerCase();
  const textMode = !(inputFormat === "stream-json" || inputFormat === "jsonl" || inputFormat === "ndjson");
  const parser = makeGenericEventParser((e) => handleEvent(input, col, e));
  return await runStreamingProcess(input, col, {
    command,
    args,
    promptVia,
    textMode,
    parseLine: (line) => parser(line),
    timeoutMs: agentTimeoutMs(cfg),
    extraEnv: llmEnv(cfg),
  });
}

function historyContext(history: AgentHistoryMessage[]): string {
  const lines: string[] = [];
  let budget = 16000;
  for (let i = history.length - 1; i >= 0 && lines.length < 24; i--) {
    const h = history[i];
    const text = String(h?.content || "").trim();
    if (!text) continue;
    const snippet = text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
    if (lines.length && budget - snippet.length < 0) break;
    budget -= snippet.length;
    lines.unshift(`${h.role === "user" ? "用户" : "助手"}：${snippet}`);
  }
  return lines.join("\n\n");
}

export async function runAgentAdapter(agent: AgentDefinition, input: AgentRunInput): Promise<AgentRunResult> {
  const cfg = (agent.config || {}) as Record<string, unknown>;
  const adapter = adapterFor(agent);
  const col = makeCollector(input);
  // Stateful CLI adapters rely on native session resume. When there is no native session yet
  // (new session, or the conversation switched to another agent), carry the prior turns in
  // the prompt so the new agent continues from the existing context.
  const history = Array.isArray(input.history) ? input.history : [];
  let effectiveInput = input;
  if (!input.nativeSessionId && history.length && adapter !== "openai") {
    const context = historyContext(history);
    if (context) {
      effectiveInput = { ...input, prompt: `${input.prompt}\n\n[此前的对话上下文]\n${context}` };
    }
  }
  try {
    if (adapter === "echo") return await runEcho(effectiveInput, col);
    if (adapter === "prime-agent") return await runPrimeAgent(effectiveInput, col, cfg);
    if (adapter === "pi") return await runPi(effectiveInput, col, cfg);
    if (adapter === "aider") return await runAider(effectiveInput, col, cfg);
    if (adapter === "dsh") return await runDsh(effectiveInput, col, cfg);
    if (adapter === "claude") return await runClaudeLike(effectiveInput, col, cfg, "claude", true);
    if (adapter === "workbuddy") return await runClaudeLike(effectiveInput, col, cfg, "codebuddy", Boolean(cfg.skipPermissions !== false));
    if (adapter === "gemini") return await runGemini(effectiveInput, col, cfg);
    if (adapter === "opencode") return await runOpenCode(effectiveInput, col, cfg);
    if (adapter === "codex") return await runCodex(effectiveInput, col, cfg);
    if (adapter === "openai") return await runOpenAiCompatible(effectiveInput, col, cfg);
    return await runGeneric(effectiveInput, col, cfg);
  } catch (e) {
    return { nativeSessionId: col.sessionId, text: col.text, thinking: col.thinking, stopReason: "error", error: String((e as Error)?.message || e) };
  }
}
