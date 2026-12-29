// Agentic loop for the built-in general-purpose LLM agent: streaming chat completions
// with tool calls, in-process tool execution, history compression, image input with
// graceful degradation, and recursive delegation (RLM-style sub-tasks).
import { createHash } from "node:crypto";
import {
  BUILTIN_TOOLS,
  execMcpTool,
  loadMcpToolBindings,
  maybeOffload,
  type AgenticContext,
} from "./builtin-tools.js";

export interface LoopHistoryMessage { role: "user" | "assistant"; content: string }

export interface AgenticLoopOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  history: LoopHistoryMessage[];
  prompt: string;
  images?: string[];
  ctx: AgenticContext;
  maxIterations?: number;
  compressChars?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onTextDelta: (delta: string) => void;
  onThinkingDelta: (delta: string) => void;
  onToolStart: (id: string, name: string, args: unknown) => void;
  onToolEnd: (id: string, name: string, output: string, isError: boolean) => void;
}

export interface AgenticLoopResult {
  text: string;
  thinking: string;
  stopReason: "stop" | "error" | "aborted";
  error?: string;
}

const COMPRESS_CACHE_LIMIT = 60;
const compressCache = new Map<string, string>();

function cacheSet(key: string, value: string): void {
  compressCache.delete(key);
  compressCache.set(key, value);
  while (compressCache.size > COMPRESS_CACHE_LIMIT) {
    const first = compressCache.keys().next().value;
    if (first === undefined) break;
    compressCache.delete(first);
  }
}

function chatUrl(baseUrl: string): string {
  return baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
}

interface ToolCallAcc {
  id: string;
  name: string;
  argsText: string;
}

interface CompletionOutcome {
  ok: boolean;
  status: number;
  errorText: string;
  content: string;
  thinking: string;
  toolCalls: ToolCallAcc[];
  aborted: boolean;
}

/** Stream one chat completion, accumulating text/thinking/tool_calls. Deltas stream to callbacks. */
async function streamCompletion(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
  onTextDelta: (d: string) => void,
  onThinkingDelta: (d: string) => void,
): Promise<CompletionOutcome> {
  const out: CompletionOutcome = { ok: false, status: 0, errorText: "", content: "", thinking: "", toolCalls: [], aborted: false };
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ ...body, stream: true }),
      signal,
    });
  } catch (e) {
    out.errorText = String((e as Error)?.message || e);
    out.aborted = !!signal?.aborted;
    return out;
  }
  out.status = res.status;
  if (!res.ok || !res.body) {
    out.errorText = `HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 600)}`;
    return out;
  }
  const calls = new Map<number, ToolCallAcc>();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const handleData = (data: string) => {
    let ev: any;
    try { ev = JSON.parse(data); } catch { return; }
    for (const choice of ev.choices || []) {
      const part = choice.delta || choice.message || {};
      if (typeof part.content === "string" && part.content) { out.content += part.content; onTextDelta(part.content); }
      const thinking = typeof part.reasoning_content === "string" ? part.reasoning_content : (typeof part.reasoning === "string" ? part.reasoning : "");
      if (thinking) { out.thinking += thinking; onThinkingDelta(thinking); }
      if (Array.isArray(part.tool_calls)) {
        for (const tc of part.tool_calls) {
          const idx = typeof tc.index === "number" ? tc.index : 0;
          const acc = calls.get(idx) || { id: "", name: "", argsText: "" };
          if (tc.id) acc.id = String(tc.id);
          if (tc.function?.name) acc.name = String(tc.function.name);
          if (typeof tc.function?.arguments === "string") acc.argsText += tc.function.arguments;
          calls.set(idx, acc);
        }
      }
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.startsWith("data:")) {
          const data = line.slice(5).trim();
          if (data && data !== "[DONE]") handleData(data);
        }
      }
    }
    const tail = buf.trim();
    if (tail.startsWith("data:")) {
      const data = tail.slice(5).trim();
      if (data && data !== "[DONE]") handleData(data);
    } else if (tail.startsWith("{")) {
      // Some endpoints ignore stream:true and return a plain JSON completion.
      try {
        const ev = JSON.parse(tail);
        for (const choice of ev.choices || []) {
          const msg = choice.message || {};
          if (typeof msg.content === "string" && msg.content) { out.content += msg.content; onTextDelta(msg.content); }
          if (typeof msg.reasoning_content === "string" && msg.reasoning_content) { out.thinking += msg.reasoning_content; onThinkingDelta(msg.reasoning_content); }
          if (Array.isArray(msg.tool_calls)) {
            for (const tc of msg.tool_calls) {
              const idx2 = typeof tc.index === "number" ? tc.index : calls.size;
              calls.set(idx2, { id: String(tc.id || `call_${idx2}`), name: String(tc.function?.name || ""), argsText: typeof tc.function?.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function?.arguments || {}) });
            }
          }
        }
      } catch { /* ignore */ }
    }
  } catch (e) {
    if (signal?.aborted) { out.aborted = true; out.errorText = "已中止"; return out; }
    out.errorText = String((e as Error)?.message || e);
    return out;
  }
  out.toolCalls = Array.from(calls.values()).filter((c) => c.name);
  out.ok = true;
  return out;
}

/** Non-streaming simple completion used for compression and delegation. */
async function plainCompletion(url: string, apiKey: string, model: string, messages: Array<Record<string, unknown>>, maxTokens: number, timeoutMs: number): Promise<string> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({ model, messages, stream: false, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
  const j: any = await res.json();
  const msg = j?.choices?.[0]?.message || {};
  return String(msg.content || "").trim();
}

function compressKey(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

/** Compress older history into a summary, caching by content hash across runs. */
async function compressHistory(
  history: LoopHistoryMessage[],
  compressChars: number,
  url: string,
  apiKey: string,
  model: string,
): Promise<{ summary: string; recent: LoopHistoryMessage[] } | null> {
  const total = history.reduce((n, m) => n + m.content.length, 0);
  if (total <= compressChars || history.length < 6) return null;
  // Keep the newest third of the turns verbatim; compress everything older.
  const keepCount = Math.max(2, Math.floor(history.length / 3));
  const older = history.slice(0, history.length - keepCount);
  const recent = history.slice(history.length - keepCount);
  const material = older.map((m) => `${m.role === "user" ? "用户" : "助手"}: ${m.content}`).join("\n\n");
  const key = compressKey(model + material);
  const cached = compressCache.get(key);
  if (cached) return { summary: cached, recent };
  try {
    const summary = await plainCompletion(url, apiKey, model, [
      { role: "user", content: `以下是一段对话的早期部分。请用中文将其压缩为简明摘要（不超过 800 字），保留：用户的意图与偏好、关键事实与结论、重要的文件路径/命令/配置、未完成的任务。之后新的对话将基于你的摘要继续。\n\n${material.slice(0, 120000)}` },
    ], 1500, 60000);
    if (summary) {
      cacheSet(key, summary);
      return { summary, recent };
    }
  } catch { /* compression failure is non-fatal: fall back to truncation */ }
  // Fallback: hard-truncate the oldest material instead of summarizing.
  const truncated = `[早期对话已省略，仅保留尾部]\n\n` + material.slice(-Math.floor(compressChars / 2));
  return { summary: truncated, recent };
}

function looksLikeToolUnsupported(status: number, errorText: string): boolean {
  if (![400, 404, 422].includes(status)) return false;
  return /tool|function|unsupported|not supported|invalid/i.test(errorText);
}

function osLabel(): string {
  return process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux";
}

export function buildAgentSystemPrompt(workspace: string, unrestricted: boolean): string {
  return [
    `你是 Nexus 平台的通用智能体，可以通过工具完成真实任务，而不仅是聊天。`,
    `工作环境：${osLabel()}；工作目录（会话工作区）：${workspace}${unrestricted ? "（管理员已放宽：可访问工作区外路径）" : "（文件与命令默认限制在该目录内）"}。`,
    `今天是 ${new Date().toISOString().slice(0, 10)}。`,
    ``,
    `行为准则：`,
    `1. 优先用行动而非空谈：需要读写文件、执行命令、联网搜索时直接调用工具，不要描述你"可以"怎么做。`,
    `2. 分步推进：复杂任务先规划再逐步执行，每步根据工具结果调整；遇到困难先自行排查（读错误信息、换方法），不要轻易放弃或反问用户。`,
    `3. 越用越聪明：当用户纠正你、透露偏好/身份/环境信息，或你发现可复用经验时，用 memory_save 存入记忆；过时的记忆用 memory_update 修正。当一套多步操作流程被验证有效时，用 skill_save 沉淀为技能，未来用 skill_load 复用。`,
    `4. 保持小巧高效：大文件分段读，大输出落盘后引用路径；需要消化大段材料或独立推理时，用 delegate 委派子任务而不是塞进主上下文。`,
    `5. 搜索：需要最新资讯、文档、事实时用 web_search；不要编造 URL 或数据。`,
    `6. 回答用中文（除非用户用其他语言），完成工具操作后给出简明总结，不要复述全部工具输出。`,
  ].join("\n");
}

export async function runAgenticLoop(opts: AgenticLoopOptions): Promise<AgenticLoopResult> {
  const url = chatUrl(opts.baseUrl);
  const maxIterations = Math.max(4, opts.maxIterations || 40);
  const compressChars = Math.max(10000, opts.compressChars || 60000);
  const startedAt = Date.now();
  const result: AgenticLoopResult = { text: "", thinking: "", stopReason: "stop" };

  // -- Prepare history with compression --------------------------------------
  let history = opts.history;
  let summary = "";
  try {
    const compressed = await compressHistory(history, compressChars, url, opts.apiKey, opts.model);
    if (compressed) {
      summary = compressed.summary;
      history = compressed.recent;
    }
  } catch { /* never fail the run on compression */ }

  // -- Assemble base messages --------------------------------------------------
  const systemParts = [buildAgentSystemPrompt(opts.ctx.workspace, !!opts.ctx.unrestricted)];
  if (summary) systemParts.push(`[早期对话摘要]\n${summary}`);
  if (opts.systemPrompt) systemParts.push(opts.systemPrompt);

  // -- Load MCP tools (best-effort) --------------------------------------------
  let mcpBindings: Awaited<ReturnType<typeof loadMcpToolBindings>> = [];
  try {
    mcpBindings = await loadMcpToolBindings(opts.ctx.mcpServers || []);
  } catch { /* no MCP tools */ }

  const toolsAvailable: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> = [
    ...BUILTIN_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    ...mcpBindings.map((b) => b.def),
  ];
  const openAiTools = toolsAvailable.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));

  // -- Delegate implementation (RLM-style, text-only sub-agent) ----------------
  opts.ctx.delegate = async (task: string, context: string) => {
    const sub: Array<Record<string, unknown>> = [
      { role: "system", content: "你是一个子任务执行代理。根据任务描述和给定材料独立完成推理/分析/写作，输出最终结果本身（而非过程描述），中文回答。" },
      { role: "user", content: `${task}${context ? `\n\n[材料]\n${context.slice(0, 60000)}` : ""}` },
    ];
    const out = await plainCompletion(url, opts.apiKey, opts.model, sub, 4000, 120000);
    return out.slice(0, 16000);
  };

  // -- User message with optional images ----------------------------------------
  const imageNote = "\n\n[注：用户附带的图片无法传给当前模型（端点不支持视觉输入），只能看到其文件路径。]";
  const buildUserContent = (withImages: boolean): any => {
    if (withImages && opts.images && opts.images.length) {
      return [
        { type: "text", text: opts.prompt },
        ...opts.images.map((u) => ({ type: "image_url", image_url: { url: u } })),
      ];
    }
    return opts.prompt;
  };

  let useTools = openAiTools.length > 0;
  let useImages = !!(opts.images && opts.images.length);
  const messages: Array<Record<string, unknown>> = [{ role: "system", content: systemParts.join("\n\n") }];
  for (const m of history) messages.push({ role: m.role, content: m.content });
  messages.push({ role: "user", content: buildUserContent(useImages) });

  // -- Iteration loop -------------------------------------------------------------
  let iteration = 0;
  let consecutiveErrors = 0;
  for (;;) {
    if (opts.signal?.aborted) { result.stopReason = "aborted"; result.error = "已中止"; return result; }
    if (opts.timeoutMs && Date.now() - startedAt > opts.timeoutMs) {
      result.stopReason = "error";
      result.error = "执行超时";
      return result;
    }
    if (iteration >= maxIterations) {
      const note = "\n\n（已达工具调用次数上限，基于已有信息作答）";
      result.text += note;
      opts.onTextDelta(note);
      return result;
    }
    iteration++;

    const body: Record<string, unknown> = { model: opts.model, messages };
    if (useTools) {
      body.tools = openAiTools;
      body.tool_choice = "auto";
    }
    const outcome = await streamCompletion(url, opts.apiKey, body, opts.signal, opts.onTextDelta, opts.onThinkingDelta);

    if (!outcome.ok) {
      if (outcome.aborted) { result.stopReason = "aborted"; result.error = "已中止"; return result; }
      // First-iteration graceful degradation: drop tools and/or images once.
      if (iteration === 1) {
        if (useTools && looksLikeToolUnsupported(outcome.status, outcome.errorText)) {
          useTools = false;
          continue;
        }
        if (useImages && outcome.status >= 400 && outcome.status < 500) {
          useImages = false;
          messages[messages.length - 1] = { role: "user", content: buildUserContent(false) + imageNote };
          continue;
        }
        if (useTools && outcome.status >= 400 && outcome.status < 500) {
          useTools = false;
          if (useImages) {
            useImages = false;
            messages[messages.length - 1] = { role: "user", content: buildUserContent(false) + imageNote };
          }
          continue;
        }
      }
      consecutiveErrors++;
      if (consecutiveErrors >= 2 || iteration === 1) {
        result.stopReason = "error";
        result.error = outcome.errorText || "LLM 调用失败";
        return result;
      }
      // One retry for transient failures inside the loop.
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    consecutiveErrors = 0;
    result.text += outcome.content;
    result.thinking += outcome.thinking;

    // Append the assistant message with tool calls for the next round.
    if (outcome.toolCalls.length) {
      messages.push({
        role: "assistant",
        content: outcome.content || null,
        ...(outcome.thinking ? { reasoning_content: outcome.thinking } : {}),
        tool_calls: outcome.toolCalls.map((c) => ({ id: c.id || `call_${Math.random().toString(36).slice(2, 10)}`, type: "function", function: { name: c.name, arguments: c.argsText || "{}" } })),
      });
    } else {
      // No tool calls: the run is finished.
      return result;
    }

    // -- Execute tool calls ------------------------------------------------------
    for (const call of outcome.toolCalls) {
      if (opts.signal?.aborted) { result.stopReason = "aborted"; result.error = "已中止"; return result; }
      const callId = call.id || `call_${Math.random().toString(36).slice(2, 10)}`;
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(call.argsText || "{}"); } catch { args = {}; }
      opts.onToolStart(callId, call.name, args);
      let outputText = "";
      let isError = false;
      const builtin = BUILTIN_TOOLS.find((t) => t.name === call.name);
      try {
        if (builtin) {
          const r = await builtin.exec(opts.ctx, args);
          outputText = r.text;
          isError = r.isError;
        } else {
          const binding = mcpBindings.find((b) => b.def.name === call.name);
          if (binding) {
            const r = await execMcpTool(binding, args);
            outputText = r.text;
            isError = r.isError;
          } else {
            outputText = `未知工具：${call.name}`;
            isError = true;
          }
        }
      } catch (e) {
        outputText = `工具执行异常：${String((e as Error)?.message || e)}`;
        isError = true;
      }
      outputText = maybeOffload(opts.ctx, call.name.replace(/[^a-zA-Z0-9_]/g, "_"), outputText);
      if (outputText.length > 40000) outputText = outputText.slice(0, 40000) + "\n\n[结果已截断]";
      opts.onToolEnd(callId, call.name, outputText, isError);
      messages.push({ role: "tool", tool_call_id: callId, content: outputText });
    }
  }
}
