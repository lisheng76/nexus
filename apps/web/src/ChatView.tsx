import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, api } from "./api";
import { blocksPlainText, blocksSpeechText, stopSpeech, toggleSpeech, useSpeechState } from "./media";
import RichText from "./RichText";
import FilePreview, { fmtFileSize } from "./FilePreview";
import CopyButton from "./CopyButton";
import CompactSelect from "./CompactSelect";
import { copyText } from "./clipboard";
import { formatMessageTime } from "./time";
import RealtimeCall from "./RealtimeCall";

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
type ChatSession = { id: string; title: string; agentId: string; agentName?: string; pinned?: boolean; archived?: boolean; shared?: boolean; shareToken?: string; createdAt: string; updatedAt: string; running?: boolean };
type Agent = { id: string; name: string; alias?: string; description: string; kind: string; enabled: boolean; deviceId?: string; deviceName?: string; remoteAgentId?: string };
type Attachment = { id: string; name: string; mime: string; size: number; path: string };
type WorkspaceFile = { name: string; path: string; size: number; mtimeMs?: number };
type SlashItem = { id: string; kind: "agent" | "command"; label: string; hint: string; agentId?: string; command?: string };
type Suggest = { kind: "slash" | "file"; query: string; start: number; end: number; index: number };

type LiveState = { messageId: string; text: string; thinking: string; tools: Array<{ id: string; name: string; args: unknown; output?: string; isError?: boolean }> };

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

function agentLabelOf(a?: { alias?: string; name?: string } | null, fallback = ""): string {
  const alias = typeof a?.alias === "string" ? a.alias.trim() : "";
  return alias || a?.name || fallback;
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
  if (b.type === "text") return <RichText text={b.text} />;
  if (b.type === "thinking") return <details className="thinking"><summary>思考过程</summary><div className="thinking-body">{b.thinking}</div></details>;
  if (b.type === "file") {
    const url = `/api/v1/files/raw?path=${encodeURIComponent(b.path)}`;
    return <FilePreview block={b} url={url} />;
  }
  if (b.type === "toolCall") return (
    <details className="tool-call">
      <summary>工具调用：{b.name} <span className={b.isError ? "badge error" : "badge"}>{(b.isError ? "失败" : b.output !== undefined ? "完成" : "执行中")}</span></summary>
      <pre>{JSON.stringify(b.args, null, 2)}</pre>
      {b.output !== undefined && <pre>{b.output}</pre>}
    </details>
  );
  return null;
}

function LearnTask({msg}:{msg:ChatMessage}){
  const [lesson,setLesson]=useState('');
  const [state,setState]=useState(''),[busy,setBusy]=useState(false);
  async function submit(feedback:string){
    setBusy(true);
    try{
      const res=await api<{jobs:{id:string;result?:unknown}[]}>(`/api/v1/agents/learning/${encodeURIComponent(msg.agentId!)}`,{method:'PUT',body:JSON.stringify({messageId:msg.id,feedback,lesson})});
      setState(res.jobs.find(j=>j.id===msg.id)?.result?'已复盘，可在学习中心查看':'已提交到学习中心');
    }catch(e){setState(String(e));}finally{setBusy(false);}
  }
  return <details><summary style={{cursor:'pointer'}}>学习本次</summary>
    <input aria-label="个人纠正" maxLength={300} placeholder="可选，填写下次应怎样做" value={lesson} onChange={e=>setLesson(e.target.value)}/>
    <div className="actions"><button disabled={busy} type="button" onClick={()=>void submit('inspect')}>仅复盘</button>
      {msg.status==='done'&&<button disabled={busy} type="button" onClick={()=>void submit('pass')}>结果正确，学习方法</button>}
      <button disabled={busy} type="button" onClick={()=>void submit('fail')}>未达目标，学习纠错</button></div>
    <small role="status">{state}</small></details>;
}

const MessageRow = memo(function MessageRow({ msg, agentName, onSpeak, onUndo, onFork }: { msg: ChatMessage; agentName: string; onSpeak: (key: string, text: string) => void; onUndo: (msg: ChatMessage) => void; onFork: (msg: ChatMessage) => void }) {
  const speech = useSpeechState();
  if (msg.role === "user") {
    return (
      <div className="chat-msg user">
        <div className="chat-bubble user-bubble">
          {msg.content.map((b, i) => <BlockView key={i} b={b} />)}
          {msg.status === "queued" && <div className="queued-tag">已追加（当前任务完成后继续执行）</div>}
        </div>
        <div className="reply-actions user-reply-actions">
          <CopyButton text={blocksPlainText(msg.content)} title="复制消息" />
          <button type="button" className="act-btn" title="从此消息创建新会话" onClick={() => onFork(msg)}>⑂</button>
          <button type="button" className="act-btn" title="撤回该消息及之后内容并恢复文件版本" onClick={() => onUndo(msg)}>↩</button>
          <span className="msg-time" title={new Date(msg.createdAt).toLocaleString()}>{formatMessageTime(msg.createdAt)}</span>
        </div>
      </div>
    );
  }
  const mine = speech.key === msg.id;
  const paused = mine && speech.status === "paused";
  const active = mine && (speech.status === "playing" || speech.status === "loading");
  return (
    <div className="chat-msg assistant">
      <div className="chat-msg-head">{agentName}{msg.status === "streaming" && <span className="badge">生成中…</span>}</div>
      <div className="chat-bubble ai-bubble">
        {msg.content.map((b, i) => <BlockView key={i} b={b} />)}
        {!msg.content.length && msg.status === "streaming" && <div className="muted">等待智能体响应…</div>}
        {!msg.content.length && msg.status === "error" && <div className="muted">无回复内容</div>}
        {msg.error && <div className="chat-error">{msg.error}</div>}
        {(msg.status === "done" || msg.status === "error" || msg.status === "aborted") && (
          <div className="reply-actions">
            <button type="button" className={`act-btn${active ? " speaking" : ""}`} title={paused ? "继续朗读" : active ? "停止朗读" : "朗读整条回复"} onClick={() => onSpeak(msg.id, blocksSpeechText(msg.content))}>{paused ? "🔇" : "🔊"}</button>
            <CopyButton text={blocksPlainText(msg.content)} />
            {msg.agentId&&msg.role==='assistant'&&msg.status!=='aborted'&&<LearnTask msg={msg}/>}
            <span className="msg-time" title={new Date(msg.createdAt).toLocaleString()}>{formatMessageTime(msg.createdAt)}</span>
          </div>
        )}
      </div>
    </div>
  );
});

type ChatPreferences = { promptSuggestionsEnabled?: boolean; promptSuggestionsCount?: number };

export default function ChatView({ agents, preferences }: { agents: Agent[]; preferences: ChatPreferences }) {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [activeCall, setActiveCall] = useState<any>(null);
  const [callPanel, setCallPanel] = useState<{ callId?: string } | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [running, setRunning] = useState(false);
  const [live, setLive] = useState<LiveState | null>(null);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [contextFiles, setContextFiles] = useState<string[]>([]);
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFile[]>([]);
  const [suggest, setSuggest] = useState<Suggest | null>(null);
  const [promptSuggestions, setPromptSuggestions] = useState<string[]>([]);
  const [composerFocused, setComposerFocused] = useState(false);
  const [agentId, setAgentId] = useState<string>((agents.find((a) => a.id === "li") || agents[0])?.id || "echo");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [rollbacks, setRollbacks] = useState<any[]>([]);
  const [sessionMenu, setSessionMenu] = useState<{ session: ChatSession; left: number; top: number } | null>(null);
  const [renameTarget, setRenameTarget] = useState<ChatSession | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [shareInfo, setShareInfo] = useState<{ session: ChatSession; url: string; copied: boolean } | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const selectedRef = useRef("");
  const suggestionsKeyRef = useRef("");
  const suggestionsReqRef = useRef(0);
  const suppressEnterUntilRef = useRef(0);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const actionsRef = useRef({
    speak: async (_key: string, _text: string) => {},
    rollback: async (_msg: ChatMessage) => {},
    forkFromMessage: async (_msg: ChatMessage) => {},
  });
  const onSpeakStable = useCallback((key: string, text: string) => { void actionsRef.current.speak(key, text); }, []);
  const onUndoStable = useCallback((msg: ChatMessage) => { void actionsRef.current.rollback(msg); }, []);
  const onForkStable = useCallback((msg: ChatMessage) => { void actionsRef.current.forkFromMessage(msg); }, []);

  const refreshWorkspaceFiles = useCallback(async () => {
    try {
      const res = await api<{ files: WorkspaceFile[] }>("/api/v1/files/all");
      setWorkspaceFiles(res.files || []);
    } catch { /* picker will stay empty */ }
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const res = await api<{ sessions: ChatSession[] }>("/api/v1/chat/sessions");
      setSessions(res.sessions);
      if (!selectedRef.current && res.sessions.length) setSelectedId(res.sessions[0].id);
    } catch (e) {
      setError(errMessage(e));
    }
  }, []);

  const reloadActiveCall = useCallback(async (sid?: string) => {
    const id = sid || selectedRef.current;
    if (!id) { setActiveCall(null); return; }
    try {
      const r = await api<{ call: any }>(`/api/v1/realtime/calls/active?scope=chat&targetId=${encodeURIComponent(id)}`);
      if (selectedRef.current === id) setActiveCall(r.call || null);
    } catch {
      if (selectedRef.current === id) setActiveCall(null);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setActiveCall(null);
    if (!selectedId) return;
    const check = () => {
      api<{ call: any }>(`/api/v1/realtime/calls/active?scope=chat&targetId=${encodeURIComponent(selectedId)}`)
        .then((r) => { if (!cancelled) setActiveCall(r.call || null); })
        .catch(() => {});
    };
    check();
    const timer = window.setInterval(check, 4000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [selectedId]);

  useEffect(() => {
    selectedRef.current = selectedId;
    setLive(null);
    setMessages([]);
    setRunning(false);
    setAttachments([]);
    setContextFiles([]);
    setSuggest(null);
    setPromptSuggestions([]);
    setComposerFocused(false);
    suggestionsKeyRef.current = "";
    suggestionsReqRef.current++;
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
    if (!selectedId) return;
    let cancelled = false;
    let pendingText = "";
    let pendingThinking = "";
    let flushTimer: number | null = null;
    let gotFinalMessage = false;
    const flushLive = () => {
      if (flushTimer !== null) { window.clearTimeout(flushTimer); flushTimer = null; }
      if (!pendingText && !pendingThinking) return;
      const dText = pendingText;
      const dThinking = pendingThinking;
      pendingText = "";
      pendingThinking = "";
      setLive((cur) => cur ? { ...cur, text: cur.text + dText, thinking: cur.thinking + dThinking } : cur);
    };
    const scheduleLive = () => {
      if (flushTimer !== null) return;
      flushTimer = window.setTimeout(() => { flushTimer = null; flushLive(); }, 50);
    };
    const clearLiveBuffer = () => {
      if (flushTimer !== null) { window.clearTimeout(flushTimer); flushTimer = null; }
      pendingText = "";
      pendingThinking = "";
    };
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
        clearLiveBuffer();
        gotFinalMessage = false;
        setRunning(true);
        setLive({ messageId: data.assistantMessageId, text: "", thinking: "", tools: [] });
      } else if (t==='draft_reset') {
        clearLiveBuffer();
        setLive(cur=>cur ? {...cur,text:data.text,thinking:data.thinking} : cur);
      } else if (t === "thinking_delta") {
        pendingThinking += String(data.delta || "");
        scheduleLive();
      } else if (t === "text_delta") {
        pendingText += String(data.delta || "");
        scheduleLive();
      } else if (t === "tool_start" || t === "tool_end") {
        flushLive();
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
        clearLiveBuffer();
        gotFinalMessage = true;
        if (data.message) {
          setMessages((cur) => cur.some((m) => m.id === data.message.id) ? cur.map((m) => m.id === data.message.id ? data.message : m) : [...cur, data.message]);
          const files = Array.isArray(data.message.content)
            ? data.message.content.filter((b: any) => b && b.type === "file" && b.path).map((b: any) => ({ name: String(b.name || b.path), path: String(b.path), size: Number(b.size || 0), mtimeMs: Date.now() }))
            : [];
          if (files.length) {
            setWorkspaceFiles((cur) => {
              const map = new Map(cur.map((f) => [f.path, f]));
              for (const f of files) map.set(f.path, { ...map.get(f.path), ...f });
              return Array.from(map.values()).sort((a, b) => ((b.mtimeMs || 0) - (a.mtimeMs || 0)) || a.path.localeCompare(b.path));
            });
          }
        }
      } else if (t === "queued" && data.message) {
        setMessages((cur) => cur.some((m) => m.id === data.message.id) ? cur : [...cur, data.message]);
      } else if (t === "error") {
        setError(String(data.error || "智能体执行失败"));
      } else if (t === "run_end") {
        clearLiveBuffer();
        setRunning(false);
        setLive(null);
        setSessions((cur) => cur.map((s) => s.id === selectedId ? { ...s, updatedAt: new Date().toISOString(), running: false } : s));
        if (data.status === "error" && !gotFinalMessage) {
          api<{ messages: ChatMessage[]; running: boolean }>(`/api/v1/chat/sessions/${selectedId}`).then((r) => {
            if (selectedRef.current === selectedId) {
              setMessages(r.messages);
              setRunning(r.running);
            }
          }).catch(() => {});
        }
      }
    };
    es.onerror = () => {
      // EventSource reconnects automatically; nothing to do.
    };
    return () => {
      cancelled = true;
      clearLiveBuffer();
      es.close();
      stopSpeech();
      if (esRef.current === es) esRef.current = null;
    };
  }, [selectedId]);

  useEffect(() => { void refreshSessions(); void refreshWorkspaceFiles(); }, [refreshSessions, refreshWorkspaceFiles]);
  useEffect(() => {
    if (!agents.some((a) => a.id === agentId) && agents.length) setAgentId((agents.find((a) => a.id === "li") || agents[0]).id);
  }, [agents, agentId]);
  useEffect(() => { bottomRef.current?.scrollIntoView({ block: "end" }); }, [messages, live]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 10000);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [draft]);

  const activeSession = sessions.find((s) => s.id === selectedId);
  const activeAgentId = activeSession?.agentId || agentId;
  const callLocked = !!activeCall?.isOwner;
  const promptSuggestionsEnabled = preferences.promptSuggestionsEnabled !== false;
  const promptSuggestionsCount = Math.min(5, Math.max(1, Math.trunc(Number(preferences.promptSuggestionsCount) || 1)));
  const lastMessage = messages[messages.length - 1];
  const suggestionKey = promptSuggestionsEnabled && selectedId && !running && !sending
    ? `${selectedId}:${activeAgentId}:${messages.length}:${lastMessage?.id || ""}:${lastMessage?.status || ""}:${promptSuggestionsCount}`
    : "";
  useEffect(() => {
    if (!promptSuggestionsEnabled) {
      suggestionsKeyRef.current = "";
      suggestionsReqRef.current++;
      setPromptSuggestions([]);
      return;
    }
    if (!selectedId || !suggestionKey) return;
    if (suggestionsKeyRef.current === suggestionKey) return;
    suggestionsKeyRef.current = suggestionKey;
    const reqId = ++suggestionsReqRef.current;
    const timer = setTimeout(() => {
      api<{ suggestions: string[] }>(`/api/v1/chat/sessions/${selectedId}/suggestions`)
        .then((res) => {
          if (suggestionsReqRef.current !== reqId || selectedRef.current !== selectedId) return;
          setPromptSuggestions(Array.isArray(res.suggestions) ? res.suggestions.filter((x) => typeof x === "string" && x.trim()).slice(0, promptSuggestionsCount) : []);
        })
        .catch(() => { if (suggestionsReqRef.current === reqId) setPromptSuggestions([]); });
    }, 200);
    return () => clearTimeout(timer);
  }, [suggestionKey, selectedId, promptSuggestionsEnabled, promptSuggestionsCount]);

  const slashItems: SlashItem[] = useMemo(() => {
    const items: SlashItem[] = [];
    for (const a of agents) {
      items.push({
        id: `agent:${a.id}`, kind: "agent", agentId: a.id,
        label: `/agent ${agentLabelOf(a, a.id)}`,
        hint: `${a.id === activeAgentId ? "当前对话智能体" : "切换对话智能体"} · ${a.description || (a.kind === "local" ? "本地" : "远程")}`,
      });
    }
    items.push({ id: "cmd:new", kind: "command", command: "new", label: "/new", hint: "新建会话" });
    items.push({ id: "cmd:stop", kind: "command", command: "stop", label: "/stop", hint: "停止当前生成" });
    items.push({ id: "cmd:clear", kind: "command", command: "clear", label: "/clear", hint: "清空输入、附件和上下文文件" });
    items.push({ id: "cmd:help", kind: "command", command: "help", label: "/help", hint: "查看斜杠命令与智能体切换帮助" });
    return items;
  }, [agents, activeAgentId]);

  const suggestionItems = useMemo(() => {
    if (!suggest) return [];
    const q = suggest.query.trim().toLowerCase();
    if (suggest.kind === "slash") {
      return slashItems.filter((i) => !q || i.label.slice(1).toLowerCase().includes(q) || i.hint.toLowerCase().includes(q) || i.label.toLowerCase().includes(q)).slice(0, 20);
    }
    return workspaceFiles.filter((f) => !q || f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q)).slice(0, 20);
  }, [suggest, slashItems, workspaceFiles]);

  const detectSuggest = useCallback((value: string, caret: number) => {
    const before = value.slice(0, caret);
    const m = /(?:^|\s)([\/#][^\s]*)$/.exec(before);
    if (!m) { setSuggest(null); return; }
    const token = m[1];
    const start = caret - token.length;
    const kind: "slash" | "file" = token[0] === "/" ? "slash" : "file";
    setSuggest({ kind, query: token.slice(1), start, end: caret, index: 0 });
    if (kind === "file") void refreshWorkspaceFiles();
  }, [refreshWorkspaceFiles]);

  async function newSession() {
    setError("");
    if (!agentId) { setError("请先由管理员为您授权智能体"); return; }
    try {
      const res = await api<{ session: ChatSession }>("/api/v1/chat/sessions", { method: "POST", body: JSON.stringify({ agentId }) });
      await refreshSessions();
      setSelectedId(res.session.id);
    } catch (e) { setError(errMessage(e)); }
  }

  async function switchAgent(nextAgentId: string) {
    setError(""); setNotice("");
    const a = agents.find((x) => x.id === nextAgentId);
    if (!selectedId) {
      setAgentId(nextAgentId);
      setNotice(`已选择智能体：${agentLabelOf(a, nextAgentId)}`);
      return;
    }
    try {
      const res = await api<{ session: ChatSession }>(`/api/v1/chat/sessions/${selectedId}`, { method: "PATCH", body: JSON.stringify({ agentId: nextAgentId }) });
      setAgentId(nextAgentId);
      setRunning(false);
      setLive(null);
      setPromptSuggestions([]);
      suggestionsKeyRef.current = "";
      setSessions((cur) => cur.map((s) => s.id === selectedId ? { ...s, agentId: res.session.agentId, agentName: res.session.agentName || a?.name || nextAgentId } : s));
      setNotice(`当前对话已切换智能体：${agentLabelOf(a, nextAgentId)}，原有消息与上下文已保留，可直接继续聊天，此提示 10 秒后自动关闭`);
      await refreshSessions();
    } catch (e) { setError(errMessage(e)); }
  }

  async function deleteSession(id: string) {
    if (!confirm("删除该会话及其所有消息？")) return;
    try {
      await api(`/api/v1/chat/sessions/${id}`, { method: "DELETE" });
      if (selectedId === id) setSelectedId("");
      setNotice("会话已删除");
      await refreshSessions();
    } catch (e) { setError(errMessage(e)); }
  }

  async function patchSession(s: ChatSession, patch: Record<string, unknown>): Promise<boolean> {
    setError("");
    try {
      await api(`/api/v1/chat/sessions/${s.id}`, { method: "PATCH", body: JSON.stringify(patch) });
      if (patch.archived === true && selectedId === s.id) setSelectedId("");
      await refreshSessions();
      return true;
    } catch (e) {
      setError(errMessage(e));
      return false;
    }
  }

  function openSessionMenu(e: React.MouseEvent<HTMLButtonElement>, s: ChatSession) {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const width = 148;
    const height = 178;
    const left = Math.min(Math.max(8, rect.right - width), Math.max(8, window.innerWidth - width - 8));
    const top = rect.bottom + 4 + height > window.innerHeight - 8 ? Math.max(8, rect.top - height - 4) : rect.bottom + 4;
    setSessionMenu({ session: s, left, top });
  }

  async function togglePin(s: ChatSession) {
    setSessionMenu(null);
    if (await patchSession(s, { pinned: !s.pinned })) setNotice(s.pinned ? "已取消置顶" : "会话已置顶");
  }

  async function toggleArchive(s: ChatSession) {
    setSessionMenu(null);
    const next = !s.archived;
    if (await patchSession(s, { archived: next })) setNotice(next ? "会话已归档" : "已取消归档");
  }

  function openRename(s: ChatSession) {
    setSessionMenu(null);
    setRenameTarget(s);
    setRenameDraft(s.title || "");
  }

  async function submitRename(e: React.FormEvent) {
    e.preventDefault();
    if (!renameTarget) return;
    const title = renameDraft.trim();
    if (!title) return;
    setError("");
    try {
      await api(`/api/v1/chat/sessions/${renameTarget.id}`, { method: "PATCH", body: JSON.stringify({ title }) });
      setRenameTarget(null);
      await refreshSessions();
      setNotice("会话已改名");
    } catch (e) { setError(errMessage(e)); }
  }

  async function shareSession(s: ChatSession) {
    setSessionMenu(null);
    setError("");
    try {
      const res = await api<{ shareToken: string; shareUrl: string }>(`/api/v1/chat/sessions/${s.id}/share`, { method: "POST" });
      const url = `${window.location.origin}${res.shareUrl}`;
      const copied = await copyText(url);
      setShareInfo({ session: s, url, copied });
      if (copied) setNotice("分享链接已复制");
      await refreshSessions();
    } catch (e) { setError(errMessage(e)); }
  }

  async function unshareSession() {
    if (!shareInfo) return;
    setError("");
    try {
      await api(`/api/v1/chat/sessions/${shareInfo.session.id}/share`, { method: "DELETE" });
      setShareInfo(null);
      setNotice("已取消分享，链接已失效");
      await refreshSessions();
    } catch (e) { setError(errMessage(e)); }
  }

  useEffect(() => {
    if (!sessionMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.(".session-action-menu") || target?.closest?.(".chat-session-more")) return;
      setSessionMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") setSessionMenu(null); };
    const close = () => setSessionMenu(null);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [sessionMenu]);

  async function onPickFiles(files: FileList | null) {
    if (!files || !selectedId || callLocked) return;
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
      void refreshWorkspaceFiles();
    } catch (e) { setError(errMessage(e)); }
    finally { setUploading(false); }
  }

  async function send(overrideText?: string) {
    if (!selectedId || sending || callLocked) return;
    const text = (overrideText !== undefined ? overrideText : draft).trim();
    if (!text && !attachments.length && !contextFiles.length) return;
    setError("");
    setSending(true);
    try {
      const res = await api<{ message: ChatMessage; queued: boolean; runId?: string }>(`/api/v1/chat/sessions/${selectedId}/messages`, {
        method: "POST",
        body: JSON.stringify({ content: text, attachmentIds: attachments.map((a) => a.id), contextFiles }),
      });
      setDraft("");
      setAttachments([]);
      setContextFiles([]);
      setSuggest(null);
      setPromptSuggestions([]);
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

  async function speak(key: string, text: string) {
    setError("");
    try { await toggleSpeech(key, text); } catch (e) { setError(errMessage(e)); }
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
      void refreshWorkspaceFiles();
    } catch (e) { setError(errMessage(e)); }
  }

  async function forkFromMessage(msg: ChatMessage) {
    if (!selectedId) return;
    setError(""); setNotice("");
    try {
      const res = await api<{ session: ChatSession; messageCount: number }>(`/api/v1/chat/sessions/${selectedId}/fork`, { method: "POST", body: JSON.stringify({ messageId: msg.id }) });
      await refreshSessions();
      setSelectedId(res.session.id);
      setNotice(`已从此消息创建新会话（含 ${res.messageCount} 条历史消息）`);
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
      void refreshWorkspaceFiles();
    } catch (e) { setError(errMessage(e)); }
  }
  actionsRef.current = { speak, rollback, forkFromMessage };

  function focusCaret(pos: number) {
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) { el.focus(); try { el.setSelectionRange(pos, pos); } catch { /* ignore */ } }
    });
  }

  function applyPromptSuggestion(text: string) {
    // Fill the input only; never send automatically. Guard against a synthetic Enter
    // right after tapping the arrow (e.g. when the mobile keyboard opens).
    suppressEnterUntilRef.current = Date.now() + 600;
    setDraft(text);
    setSuggest(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      try { el.focus({ preventScroll: true }); } catch { el.focus(); }
      try { el.setSelectionRange(text.length, text.length); } catch { /* ignore */ }
    });
  }

  function applySuggestion(item: any) {
    if (!suggest) return;
    const { start, end } = suggest;
    const kind = suggest.kind;
    if (kind === "file") {
      const path = String(item.path || "");
      if (!path) return;
      const insertion = `#${path} `;
      setDraft((cur) => cur.slice(0, start) + insertion + cur.slice(end));
      setContextFiles((cur) => cur.includes(path) ? cur : [...cur, path]);
      setSuggest(null);
      focusCaret(start + insertion.length);
      return;
    }
    setDraft((cur) => cur.slice(0, start) + cur.slice(end));
    setSuggest(null);
    focusCaret(start);
    if (item.kind === "agent" && item.agentId) { void switchAgent(item.agentId); return; }
    if (item.command === "new") { void newSession(); return; }
    if (item.command === "stop") { void abort(); return; }
    if (item.command === "clear") { setDraft(""); setAttachments([]); setContextFiles([]); return; }
    if (item.command === "help") {
      setNotice("斜杠命令：/new 新建会话；/stop 停止生成；/clear 清空输入与上下文；/help 帮助。输入 / 后可在列表中选择智能体并切换当前对话。");
    }
  }

  const latestRollback = rollbacks.find((r) => !r.revertedAt);
  const visibleSessions = [...sessions].sort((a, b) => Number(!!a.archived) - Number(!!b.archived));

  return (
    <div className="chat-layout">
      <aside className="chat-sessions">
        <div className="chat-sessions-head">
          <CompactSelect
            value={selectedId ? (activeSession?.agentId || agentId) : agentId}
            options={
              agents.length
                ? agents.map((a) => ({ value: a.id, label: agentLabelOf(a, a.id), group: a.deviceName ? `设备：${a.deviceName}` : "本机" }))
                : [{ value: "", label: "无可用智能体" }]
            }
            onChange={(value) => { if (!value) return; if (selectedId) void switchAgent(value); else setAgentId(value); }}
            ariaLabel={selectedId ? "切换当前对话智能体" : "选择智能体"}
            title={selectedId ? "切换当前对话智能体（保留原上下文）" : "选择智能体"}
          />
          <button className="primary" type="button" onClick={newSession}>新会话</button>
        </div>
        <div className="chat-session-list">
          {visibleSessions.map((s) => (
            <div key={s.id} className={`chat-session-item${s.id === selectedId ? " active" : ""}${s.archived ? " archived" : ""}`}>
              <button type="button" className="chat-session-open" onClick={() => setSelectedId(s.id)}>
                <span className="title-row">
                  {s.pinned && <span className="session-pin" title="已置顶" aria-label="已置顶">📌</span>}
                  <span className="title">{s.title || "新会话"}</span>
                  {s.archived && <span className="tag session-archived-tag">已归档</span>}
                  {s.shared && <span className="session-shared-mark" title="已分享" aria-label="已分享">🔗</span>}
                </span>
                <span className="muted small session-agent-row">
                  {s.running && <span className="running-dot" title="运行中" aria-label="运行中" />}
                  {agentLabelOf(agents.find((a) => a.id === s.agentId), s.agentName || s.agentId)}
                </span>
              </button>
              <button type="button" className="chat-session-more" title="会话操作" aria-label="会话操作" onClick={(e) => openSessionMenu(e, s)}>⋯</button>
            </div>
          ))}
          {!visibleSessions.length && <p className="muted small pad">还没有会话。选择智能体后点击「新会话」。</p>}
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
            <p className="muted">选择智能体并创建新会话开始对话。输入 <code>/</code> 可选择智能体或命令，输入 <code>#</code> 可选择工作区文件作为上下文。</p>
          </div>
        )}
        {selectedId && (
          <>
            <div className="chat-thread">
              {messages.map((m) => <MessageRow key={m.id} msg={m} agentName={agentLabelOf(agents.find((a) => a.id === (m.agentId || "")), m.agentId || "智能体")} onSpeak={onSpeakStable} onUndo={onUndoStable} onFork={onForkStable} />)}
              {live && (
                <div className="chat-msg assistant">
                  <div className="chat-msg-head">{agentLabelOf(agents.find((a) => a.id === activeAgentId), "智能体")}{running && <span className="badge">生成中…</span>}</div>
                  <div className="chat-bubble ai-bubble">
                    {live.thinking && <details className="thinking" open><summary>思考过程</summary><div className="thinking-body">{live.thinking}</div></details>}
                    {live.tools.map((t) => <BlockView key={t.id} b={{ type: "toolCall", id: t.id, name: t.name, args: t.args, output: t.output, isError: t.isError }} />)}
                    {live.text && <RichText text={live.text} />}
                    {!live.text && !live.thinking && !live.tools.length && <div className="muted">等待智能体响应…</div>}
                  </div>
                </div>
              )}
              <div ref={bottomRef} />
            </div>
            <div className="chat-composer">
              {suggest && suggestionItems.length > 0 && (
                <div className="suggest-menu" role="listbox">
                  <div className="suggest-title">{suggest.kind === "slash" ? "智能体与命令" : "工作区文件（作为上下文）"}</div>
                  {suggestionItems.map((item: any, idx: number) => (
                    <button
                      key={item.id || item.path}
                      type="button"
                      className={`suggest-item${idx === suggest.index ? " active" : ""}`}
                      onMouseDown={(e) => { e.preventDefault(); applySuggestion(item); }}
                    >
                      <span className="suggest-label">{suggest.kind === "slash" ? item.label : `# ${item.path}`}</span>
                      <span className="muted small">{suggest.kind === "slash" ? item.hint : fmtFileSize(item.size)}</span>
                    </button>
                  ))}
                </div>
              )}
              {(attachments.length > 0 || contextFiles.length > 0) && (
                <div className="attachments-row">
                  {attachments.map((a) => (
                    <span className="file-chip" key={a.id}>📎 {a.name}<button type="button" className="chip-x" onClick={() => setAttachments((cur) => cur.filter((x) => x.id !== a.id))}>×</button></span>
                  ))}
                  {contextFiles.map((p) => (
                    <span className="file-chip context-chip" key={p}># {p}<button type="button" className="chip-x" onClick={() => setContextFiles((cur) => cur.filter((x) => x !== p))}>×</button></span>
                  ))}
                </div>
              )}
              {promptSuggestionsEnabled && composerFocused && !draft.trim() && !running && !sending && !callLocked && promptSuggestions.length > 0 && (
                <div className="prompt-suggestions" aria-label="可能的后续提问">
                  {promptSuggestions.map((text, idx) => (
                    <div className="prompt-suggestion" key={`${idx}:${text}`}>
                      <button
                        type="button"
                        className="prompt-suggestion-text"
                        title="填入输入框编辑"
                        aria-label={`填入输入框编辑：${text}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => applyPromptSuggestion(text)}
                      >{text}</button>
                      <button
                        type="button"
                        className="prompt-suggestion-arrow"
                        title="直接发送"
                        aria-label={`直接发送：${text}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => { e.preventDefault(); e.stopPropagation(); void send(text); }}
                      >→</button>
                    </div>
                  ))}
                </div>
              )}
              <div className="composer-row">
                <label className="attach-btn" title={callLocked ? "通话中不可上传" : "上传文件或图片"}>
                  📎<input type="file" multiple hidden onChange={(e) => { void onPickFiles(e.target.files); e.target.value = ""; }} disabled={uploading || callLocked} />
                </label>
                <textarea
                  ref={textareaRef}
                  value={draft}
                  disabled={callLocked}
                  onChange={(e) => { setDraft(e.target.value); detectSuggest(e.target.value, e.target.selectionStart ?? e.target.value.length); }}
                  onFocus={() => setComposerFocused(true)}
                  onBlur={(e) => {
                    const next = e.relatedTarget as Node | null;
                    const composer = e.currentTarget.closest(".chat-composer");
                    if (next && composer && composer.contains(next)) return;
                    setComposerFocused(false);
                  }}
                  onClick={(e) => detectSuggest(draft, e.currentTarget.selectionStart ?? draft.length)}
                  onKeyUp={(e) => { if (!["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) detectSuggest(draft, e.currentTarget.selectionStart ?? draft.length); }}
                  placeholder={callLocked ? "当前会话正在实时通话中，请先挂断" : "输入消息…（/ 命令，# 文件）"}
                  title={callLocked ? "实时通话进行中，文字消息已锁定" : activeAgentId==='li' ? '立即补充当前任务，保留已执行的步骤' : '当前任务结束后执行'}
                  rows={1}
                  onKeyDown={(e) => {
                    if (suggest && suggestionItems.length > 0) {
                      if (e.key === "ArrowDown") { e.preventDefault(); setSuggest((s) => s ? { ...s, index: (s.index + 1) % suggestionItems.length } : s); return; }
                      if (e.key === "ArrowUp") { e.preventDefault(); setSuggest((s) => s ? { ...s, index: (s.index - 1 + suggestionItems.length) % suggestionItems.length } : s); return; }
                      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); applySuggestion(suggestionItems[Math.min(suggest.index, suggestionItems.length - 1)]); return; }
                      if (e.key === "Escape") { e.preventDefault(); setSuggest(null); return; }
                    }
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      if (Date.now() < suppressEnterUntilRef.current) return;
                      void send();
                    }
                  }}
                />
                {running ? <button className="danger" type="button" onClick={abort}>停止</button> : null}
                <button className="primary" type="button" onClick={() => void send()} disabled={callLocked || sending || uploading || (!draft.trim() && !attachments.length && !contextFiles.length)}>{sending || uploading ? "发送中…" : "发送"}</button>
                <button
                  type="button"
                  className={activeCall?.isOwner ? "primary" : ""}
                  disabled={!!activeCall && !activeCall.isOwner}
                  title={activeCall?.isOwner ? "进入通话" : "发起实时通话"}
                  onClick={() => setCallPanel(activeCall?.isOwner ? { callId: activeCall.id } : {})}
                >通话</button>
              </div>
            </div>
          </>
        )}
      </section>
      {callPanel && selectedId && (
        <RealtimeCall
          scope="chat"
          targetId={selectedId}
          agentName={agentLabelOf(agents.find((a) => a.id === activeAgentId), activeAgentId || "智能体")}
          initialCallId={callPanel.callId}
          onClose={() => { setCallPanel(null); void reloadActiveCall(); }}
          onEnded={() => { setActiveCall(null); void refreshSessions(); void refreshWorkspaceFiles(); }}
        />
      )}
      {sessionMenu && createPortal(
        <div className="session-action-menu" role="menu" style={{ left: sessionMenu.left, top: sessionMenu.top }}>
          <button type="button" role="menuitem" onClick={() => void togglePin(sessionMenu.session)}>{sessionMenu.session.pinned ? "取消置顶" : "置顶"}</button>
          <button type="button" role="menuitem" onClick={() => void shareSession(sessionMenu.session)}>分享</button>
          <button type="button" role="menuitem" onClick={() => openRename(sessionMenu.session)}>改名</button>
          <button type="button" role="menuitem" onClick={() => void toggleArchive(sessionMenu.session)}>{sessionMenu.session.archived ? "取消归档" : "归档"}</button>
          <button type="button" role="menuitem" className="danger" onClick={() => { const target = sessionMenu.session; setSessionMenu(null); void deleteSession(target.id); }}>删除</button>
        </div>,
        document.body,
      )}
      {renameTarget && (
        <div className="modal-backdrop" onClick={() => setRenameTarget(null)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={submitRename}>
            <h3>会话改名</h3>
            <label className="form-label">会话名称
              <input autoFocus maxLength={120} value={renameDraft} onChange={(e) => setRenameDraft(e.target.value)} placeholder="输入会话名称" required />
            </label>
            <div className="modal-actions">
              <button type="button" onClick={() => setRenameTarget(null)}>取消</button>
              <button className="primary" type="submit" disabled={!renameDraft.trim()}>保存</button>
            </div>
          </form>
        </div>
      )}
      {shareInfo && (
        <div className="modal-backdrop" onClick={() => setShareInfo(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>分享会话</h3>
            <p className="muted small">任何拿到链接的人都可以匿名只读查看此会话，无需登录。</p>
            <input className="share-url-input" readOnly value={shareInfo.url} onFocus={(e) => e.currentTarget.select()} />
            <div className="modal-actions">
              <button type="button" onClick={() => { void (async () => { const ok = await copyText(shareInfo.url); setShareInfo((cur) => cur ? { ...cur, copied: ok } : cur); if (ok) setNotice("分享链接已复制"); })(); }}>{shareInfo.copied ? "已复制" : "复制链接"}</button>
              <a className="button-link" href={shareInfo.url} target="_blank" rel="noreferrer">打开链接</a>
              <button className="danger" type="button" onClick={() => void unshareSession()}>取消分享</button>
              <button type="button" onClick={() => setShareInfo(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
