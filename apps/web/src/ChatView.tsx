import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "./api";
import { blocksPlainText, speakText } from "./media";

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "file"; id: string; name: string; mime: string; size: number; path: string }
  | { type: "toolCall"; id: string; name: string; args: unknown; output?: string; isError?: boolean };

type ChatMessage = {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: ContentBlock[];
  status: string;
  error?: string | null;
  agentId?: string | null;
  createdAt: string;
};
type ChatSession = { id: string; title: string; agentId: string; agentName?: string; createdAt: string; updatedAt: string; running?: boolean };
type Agent = { id: string; name: string; description: string; kind: string; enabled: boolean };
type Attachment = { id: string; name: string; mime: string; size: number; path: string };

type LiveState = { messageId: string; text: string; thinking: string; tools: Array<{ id: string; name: string; args: unknown; output?: string; isError?: boolean }> };

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || "");
      resolve(s.includes(",") ? s.slice(s.indexOf(",") + 1) : s);
    };
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsDataURL(file);
  });
}

function BlockView({ b }: { b: ContentBlock }) {
  if (b.type === "text") return <div className="chat-text">{b.text}</div>;
  if (b.type === "thinking") return <details className="thinking"><summary>思考过程</summary><div className="thinking-body">{b.thinking}</div></details>;
  if (b.type === "file") return <div className="file-chip">📎 {b.name} <span className="muted small">{b.mime} · {b.size} B</span></div>;
  if (b.type === "toolCall") return (
    <details className="tool-call">
      <summary>工具调用：{b.name} <span className={b.isError ? "badge error" : "badge"}>{(b.isError ? "失败" : b.output !== undefined ? "完成" : "执行中")}</span></summary>
      <pre>{JSON.stringify(b.args, null, 2)}</pre>
      {b.output !== undefined && <pre>{b.output}</pre>}
    </details>
  );
  return null;
}

function MessageRow({ msg, agentName, onSpeak, onUndo }: { msg: ChatMessage; agentName: (id: string) => string; onSpeak: (text: string) => void; onUndo: (msg: ChatMessage) => void }) {
  if (msg.role === "user") {
    return (
      <div className="chat-msg user">
        <div className="chat-bubble user-bubble">
          {msg.content.map((b, i) => <BlockView key={i} b={b} />)}
          {msg.status === "queued" && <div className="queued-tag">排队中（当前回复完成后自动发送）</div>}
        </div>
      </div>
    );
  }
  return (
    <div className="chat-msg assistant">
      <div className="chat-msg-head">{agentName(msg.agentId || "")}{msg.status === "streaming" && <span className="badge">生成中…</span>}</div>
      <div className="chat-bubble ai-bubble">
        {msg.content.map((b, i) => <BlockView key={i} b={b} />)}
        {!msg.content.length && msg.status === "streaming" && <div className="muted">等待智能体响应…</div>}
        {!msg.content.length && msg.status === "error" && <div className="muted">无回复内容</div>}
        {msg.error && <div className="chat-error">{msg.error}</div>}
        {(msg.status === "done" || msg.status === "error" || msg.status === "aborted") && (
          <div className="reply-actions">
            <button type="button" className="act-btn" title="朗读整条回复" onClick={() => onSpeak(blocksPlainText(msg.content))}>🔊</button>
            <button type="button" className="act-btn" title="撤回该回复并恢复文件版本" onClick={() => onUndo(msg)}>↩</button>
          </div>
        )}
      </div>
    </div>
  );
}

export default function ChatView({ agents }: { agents: Agent[] }) {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [running, setRunning] = useState(false);
  const [live, setLive] = useState<LiveState | null>(null);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [agentId, setAgentId] = useState<string>(agents[0]?.id || "echo");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [rollbacks, setRollbacks] = useState<any[]>([]);
  const esRef = useRef<EventSource | null>(null);
  const selectedRef = useRef("");
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    selectedRef.current = selectedId;
    setLive(null);
    setMessages([]);
    setRunning(false);
    setAttachments([]);
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
    if (!selectedId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await api<{ session: ChatSession; messages: ChatMessage[]; running: boolean }>(`/api/v1/chat/sessions/${selectedId}`);
        if (cancelled) return;
        setMessages(res.messages);
        setRunning(res.running);
        const rb = await api<{ rollbacks: any[] }>(`/api/v1/chat/sessions/${selectedId}/rollbacks`).catch(() => ({ rollbacks: [] }));
        if (!cancelled) setRollbacks(rb.rollbacks);
      } catch (e) {
        setError(errMessage(e));
      }
    })();
    const es = new EventSource(`/api/v1/chat/sessions/${selectedId}/events`);
    esRef.current = es;
    es.onmessage = (ev) => {
      if (selectedRef.current !== selectedId) return;
      let data: any;
      try { data = JSON.parse(ev.data); } catch { return; }
      const t = String(data.type || "");
      if (t === "hello") {
        if (typeof data.running === "boolean") setRunning(data.running);
      } else if (t === "run_start") {
        setRunning(true);
        setLive({ messageId: data.assistantMessageId, text: "", thinking: "", tools: [] });
      } else if (t === "thinking_delta") {
        setLive((cur) => cur && cur.messageId === data.messageId ? { ...cur, thinking: cur.thinking + data.delta } : cur);
      } else if (t === "text_delta") {
        setLive((cur) => cur && cur.messageId === data.messageId ? { ...cur, text: cur.text + data.delta } : cur);
      } else if (t === "tool_start" || t === "tool_end") {
        setLive((cur) => {
          if (!cur) return cur;
          const tools = [...cur.tools];
          if (t === "tool_start") tools.push({ id: data.id, name: data.name, args: data.args });
          else {
            const idx = tools.findIndex((x) => x.id === data.id);
            if (idx >= 0) tools[idx] = { ...tools[idx], output: data.output, isError: !!data.isError };
            else tools.push({ id: data.id, name: data.name || "tool", args: {}, output: data.output, isError: !!data.isError });
          }
          return { ...cur, tools };
        });
      } else if (t === "message") {
        if (data.message) setMessages((cur) => cur.some((m) => m.id === data.message.id) ? cur.map((m) => m.id === data.message.id ? data.message : m) : [...cur, data.message]);
      } else if (t === "queued" && data.message) {
        setMessages((cur) => cur.some((m) => m.id === data.message.id) ? cur : [...cur, data.message]);
      } else if (t === "error") {
        setError(String(data.error || "智能体执行失败"));
      } else if (t === "run_end") {
        setRunning(false);
        setLive(null);
        refreshSessions();
        api<{ messages: ChatMessage[]; running: boolean }>(`/api/v1/chat/sessions/${selectedId}`).then((r) => {
          if (selectedRef.current === selectedId) {
            setMessages(r.messages);
            setRunning(r.running);
          }
        }).catch(() => {});
        api<{ rollbacks: any[] }>(`/api/v1/chat/sessions/${selectedId}/rollbacks`).then((r) => { if (selectedRef.current === selectedId) setRollbacks(r.rollbacks); }).catch(() => {});
      }
    };
    es.onerror = () => {
      // EventSource reconnects automatically; nothing to do.
    };
    return () => {
      cancelled = true;
      es.close();
      if (esRef.current === es) esRef.current = null;
    };
  }, [selectedId]);

  const refreshSessions = useCallback(async () => {
    try {
      const res = await api<{ sessions: ChatSession[] }>("/api/v1/chat/sessions");
      setSessions(res.sessions);
      if (!selectedRef.current && res.sessions.length) setSelectedId(res.sessions[0].id);
    } catch (e) {
      setError(errMessage(e));
    }
  }, []);
  useEffect(() => { void refreshSessions(); }, [refreshSessions]);
  useEffect(() => {
    if (!agents.some((a) => a.id === agentId) && agents.length) setAgentId(agents[0].id);
  }, [agents, agentId]);
  useEffect(() => { bottomRef.current?.scrollIntoView({ block: "end" }); }, [messages, live]);

  async function newSession() {
    setError("");
    if (!agentId) { setError("请先由管理员为您授权智能体"); return; }
    try {
      const res = await api<{ session: ChatSession }>("/api/v1/chat/sessions", { method: "POST", body: JSON.stringify({ agentId }) });
      await refreshSessions();
      setSelectedId(res.session.id);
    } catch (e) { setError(errMessage(e)); }
  }

  async function deleteSession(id: string) {
    if (!confirm("删除该会话及其所有消息？")) return;
    try {
      await api(`/api/v1/chat/sessions/${id}`, { method: "DELETE" });
      if (selectedId === id) setSelectedId("");
      await refreshSessions();
    } catch (e) { setError(errMessage(e)); }
  }

  async function onPickFiles(files: FileList | null) {
    if (!files || !selectedId) return;
    setError("");
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        const dataBase64 = await fileToBase64(file);
        const res = await api<{ attachment: Attachment }>(`/api/v1/chat/sessions/${selectedId}/attachments`, {
          method: "POST",
          body: JSON.stringify({ name: file.name, mime: file.type || "application/octet-stream", dataBase64 }),
        });
        setAttachments((cur) => [...cur, res.attachment]);
      }
    } catch (e) { setError(errMessage(e)); }
    finally { setUploading(false); }
  }

  async function send() {
    if (!selectedId || sending) return;
    const text = draft.trim();
    if (!text && !attachments.length) return;
    setError("");
    setSending(true);
    try {
      const res = await api<{ message: ChatMessage; queued: boolean; runId?: string }>(`/api/v1/chat/sessions/${selectedId}/messages`, {
        method: "POST",
        body: JSON.stringify({ content: text, attachmentIds: attachments.map((a) => a.id) }),
      });
      setDraft("");
      setAttachments([]);
      setMessages((cur) => cur.some((m) => m.id === res.message.id) ? cur : [...cur, res.message]);
      if (res.queued) {
        // remains queued; live run will pick it up after current run finishes
      } else {
        setRunning(true);
        if (!live) setLive({ messageId: "", text: "", thinking: "", tools: [] });
      }
      void refreshSessions();
    } catch (e) { setError(errMessage(e)); }
    finally { setSending(false); }
  }

  async function abort() {
    if (!selectedId) return;
    try { await api(`/api/v1/chat/sessions/${selectedId}/abort`, { method: "POST" }); } catch (e) { setError(errMessage(e)); }
  }

  async function speak(text: string) {
    setError("");
    try { await speakText(text); } catch (e) { setError(errMessage(e)); }
  }

  async function rollback(msg: ChatMessage) {
    if (!selectedId || !confirm("撤回该回复及其后的消息，并恢复工作区文件到该回复之前的版本？")) return;
    setError(""); setNotice("");
    try {
      await api(`/api/v1/chat/sessions/${selectedId}/messages/${msg.id}/rollback`, { method: "POST" });
      setNotice("已撤回到该节点（原分支已保留）");
      const res = await api<{ messages: ChatMessage[]; running: boolean }>(`/api/v1/chat/sessions/${selectedId}`);
      setMessages(res.messages); setRunning(res.running);
      const rb = await api<{ rollbacks: any[] }>(`/api/v1/chat/sessions/${selectedId}/rollbacks`).catch(() => ({ rollbacks: [] }));
      setRollbacks(rb.rollbacks);
    } catch (e) { setError(errMessage(e)); }
  }

  async function restoreRollback(id: string) {
    if (!selectedId) return;
    setError(""); setNotice("");
    try {
      await api(`/api/v1/chat/sessions/${selectedId}/rollbacks/${id}/restore`, { method: "POST" });
      setNotice("已恢复撤回前的分支和文件版本");
      const res = await api<{ messages: ChatMessage[]; running: boolean }>(`/api/v1/chat/sessions/${selectedId}`);
      setMessages(res.messages); setRunning(res.running);
      const rb = await api<{ rollbacks: any[] }>(`/api/v1/chat/sessions/${selectedId}/rollbacks`).catch(() => ({ rollbacks: [] }));
      setRollbacks(rb.rollbacks);
    } catch (e) { setError(errMessage(e)); }
  }

  const latestRollback = rollbacks.find((r) => !r.revertedAt);

  return (
    <div className="chat-layout">
      <aside className="chat-sessions">
        <div className="chat-sessions-head">
          <select value={agentId} onChange={(e) => setAgentId(e.target.value)} aria-label="选择智能体">
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            {!agents.length && <option value="">无可用智能体</option>}
          </select>
          <button className="primary" type="button" onClick={newSession}>新会话</button>
        </div>
        <div className="chat-session-list">
          {sessions.map((s) => (
            <div key={s.id} className={`chat-session-item ${s.id === selectedId ? "active" : ""}`}>
              <button type="button" className="chat-session-open" onClick={() => setSelectedId(s.id)}>
                <span className="title">{s.title || "新会话"}</span>
                <span className="muted small">{s.agentName || s.agentId}{s.running ? " · 运行中" : ""}</span>
              </button>
              <button type="button" className="chat-session-del" title="删除会话" onClick={() => deleteSession(s.id)}>×</button>
            </div>
          ))}
          {!sessions.length && <p className="muted small pad">还没有会话。选择智能体后点击「新会话」。</p>}
        </div>
      </aside>
      <section className="chat-main">
        {error && <div className="banner error">{error}<button className="small-btn" type="button" onClick={() => setError("")}>关闭</button></div>}
        {notice && <div className="banner ok">{notice}<button className="small-btn" type="button" onClick={() => setNotice("")}>关闭</button></div>}
        {latestRollback && (
          <div className="banner warn">已撤回到历史节点（原分支已保留）<button className="small-btn" type="button" onClick={() => void restoreRollback(latestRollback.id)}>恢复撤回前分支</button></div>
        )}
        {!selectedId && (
          <div className="chat-placeholder">
            <h2>聊天</h2>
            <p className="muted">选择智能体并创建新会话开始对话。智能体只会出现在管理员授权给您的列表中。</p>
          </div>
        )}
        {selectedId && (
          <>
            <div className="chat-thread">
              {messages.map((m) => <MessageRow key={m.id} msg={m} agentName={(id) => agents.find((a) => a.id === id)?.name || id || "智能体"} onSpeak={(t) => void speak(t)} onUndo={(msg) => void rollback(msg)} />)}
              {live && (
                <div className="chat-msg assistant">
                  <div className="chat-msg-head">{agents.find((a) => a.id === sessions.find((s) => s.id === selectedId)?.agentId)?.name || "智能体"}{running && <span className="badge">生成中…</span>}</div>
                  <div className="chat-bubble ai-bubble">
                    {live.thinking && <details className="thinking" open><summary>思考过程</summary><div className="thinking-body">{live.thinking}</div></details>}
                    {live.tools.map((t) => <BlockView key={t.id} b={{ type: "toolCall", id: t.id, name: t.name, args: t.args, output: t.output, isError: t.isError }} />)}
                    {live.text && <div className="chat-text">{live.text}</div>}
                    {!live.text && !live.thinking && !live.tools.length && <div className="muted">等待智能体响应…</div>}
                  </div>
                </div>
              )}
              <div ref={bottomRef} />
            </div>
            <div className="chat-composer">
              {attachments.length > 0 && (
                <div className="attachments-row">
                  {attachments.map((a) => (
                    <span className="file-chip" key={a.id}>📎 {a.name}<button type="button" className="chip-x" onClick={() => setAttachments((cur) => cur.filter((x) => x.id !== a.id))}>×</button></span>
                  ))}
                </div>
              )}
              <div className="composer-row">
                <label className="attach-btn" title="上传文件或图片">
                  📎<input type="file" multiple hidden onChange={(e) => { void onPickFiles(e.target.files); e.target.value = ""; }} disabled={uploading} />
                </label>
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="输入消息…"
                  title="运行中继续发送将进入队列，回复完成后自动发送"
                  rows={1}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                />
                {running ? <button className="danger" type="button" onClick={abort}>停止</button> : null}
                <button className="primary" type="button" onClick={() => void send()} disabled={sending || uploading || (!draft.trim() && !attachments.length)}>{sending || uploading ? "发送中…" : "发送"}</button>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
