export interface ToolCallAcc {
  id: string;
  name: string;
  argsText: string;
}

export interface CompletionOutcome {
  retryMs?: number;
  ok: boolean;
  status: number;
  errorText: string;
  content: string;
  thinking: string;
  toolCalls: ToolCallAcc[];
  aborted: boolean;
}

/** Stream one chat completion, accumulating text/thinking/tool_calls. Deltas stream to callbacks. */
export async function streamCompletion(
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
    const retry = res.headers.get('retry-after');
    if (retry) out.retryMs = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    out.errorText = `HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 600)}`;
    return out;
  }
  const calls = new Map<number, ToolCallAcc>();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let finished = false;
  let doneEvent = false;
  const handleData = (data: string) => {
    let ev: any;
    try { ev = JSON.parse(data); } catch { throw new Error('模型响应数据不完整'); }
    if (ev.error) throw new Error(String(ev.error.message || '模型服务返回错误').slice(0, 400));
    for (const choice of (ev.choices || []).slice(0, 1)) {
      if (choice.finish_reason) {
        finished = true;
        if (!['stop','tool_calls','function_call'].includes(choice.finish_reason)) out.errorText = `模型输出未完成：${choice.finish_reason}`;
      }
      const part = choice.delta || choice.message || {};
      if (typeof part.content === 'string' && part.content) {
        const text=out.content.slice(-512)+part.content;
        if(text.length>=80 && /\b([a-zA-Z]{4,32})(?:[ \t]+\1\b){15}/i.test(text)){
          throw Error('模型回复连续重复同一个词，已停止本次生成');
        }
        out.content += part.content;
        onTextDelta(part.content);
      }
      const thinking = typeof part.reasoning_content === "string" ? part.reasoning_content : (typeof part.reasoning === "string" ? part.reasoning : "");
      if (thinking) { out.thinking += thinking; onThinkingDelta(thinking); }
      if (Array.isArray(part.tool_calls)) {
        for (const [position, tc] of part.tool_calls.entries()) {
          const idx = typeof tc.index === "number" ? tc.index : position;
          const acc = calls.get(idx) || { id: "", name: "", argsText: "" };
          if (tc.id) acc.id = String(tc.id);
          if (tc.function?.name) acc.name = String(tc.function.name);
          if (typeof tc.function?.arguments === "string") acc.argsText += tc.function.arguments;
          else if (tc.function?.arguments) acc.argsText = JSON.stringify(tc.function.arguments);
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
          if (data === "[DONE]") { doneEvent = true; break; }
          if (data) handleData(data);
        }
      }
      if (doneEvent) { buf = ''; break; }
    }
    const tail = buf.trim();
    if (tail.startsWith("data:")) {
      const data = tail.slice(5).trim();
      if (data === '[DONE]') doneEvent = true;
      else if (data) handleData(data);
    } else if (tail.startsWith("{")) {
      // Some endpoints ignore stream:true and return a plain JSON completion.
      handleData(tail);
      finished = true;
    }
  } catch (e) {
    if (signal?.aborted) { out.aborted = true; out.errorText = "已中止"; return out; }
    out.errorText = String((e as Error)?.message || e);
    return out;
  }
  finally { void reader.cancel().catch(() => {}); }
  if (out.errorText) return out;
  if (!finished && !doneEvent) { out.errorText = '模型响应提前中断'; return out; }
  out.toolCalls = Array.from(calls.values());
  if ((!out.toolCalls.length && !out.content.trim()) || out.toolCalls.some(c => !c.name)) {
    out.errorText = '模型返回空内容或不完整的工具调用'; return out;
  }
  out.ok = true;
  return out;
}
