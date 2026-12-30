import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api } from "./api";
import { blocksPlainText, blocksSpeechText, stopSpeech, toggleSpeech, useSpeechState } from "./media";
import RichText from "./RichText";
import FilePreview, { fmtFileSize } from "./FilePreview";
import CopyButton from "./CopyButton";
import CompactSelect from "./CompactSelect";
import { formatMessageTime } from "./time";
import RealtimeCall from "./RealtimeCall";

type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "file"; id: string; name: string; mime: string; size: number; path: string }
  | { type: "toolCall"; id: string; name: string; args: unknown; output?: string; isError?: boolean };
type GroupMessage = { id: string; groupId: string; senderType: string; senderId: string; senderName: string; content: Block[]; status: string; error?: string | null; agentId?: string | null; createdAt: string };
type GroupMember = { groupId: string; type: "agent" | "user" | "channel_contact"; id: string; displayName: string };
type Group = { id: string; ownerUserId: string; title: string; mode: "sequential" | "parallel"; shareContext: boolean; running?: boolean; memberCount?: number };
type Detail = { group: Group; members: GroupMember[]; messages: GroupMessage[]; running: boolean };
type Attachment = { id: string; name: string; mime: string; size: number; path: string };
type WorkspaceFile = { name: string; path: string; size: number; mtimeMs?: number };
type Live = Record<string, { messageId: string; agentId: string; agentName: string; text: string; thinking: string; tools: Array<{ id: string; name: string; args: unknown; output?: string; isError?: boolean }> }>;
type Suggest = { kind: "mention" | "file"; query: string; start: number; end: number; index: number };

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const s = String(r.result || ""); resolve(s.includes(",") ? s.slice(s.indexOf(",") + 1) : s); };
    r.onerror = () => reject(r.error || new Error("read failed"));
    r.readAsDataURL(file);
  });
}
function BlockView({ b, groupId }: { b: Block; groupId: string }) {
  if (b.type === "text") return <RichText text={b.text} />;
  if (b.type === "thinking") return <details className="thinking"><summary>思考过程</summary><div className="thinking-body">{b.thinking}</div></details>;
  if (b.type === "file") {
    const url = `/api/v1/groups/${groupId}/files/raw?path=${encodeURIComponent(b.path)}`;
    return <FilePreview block={b} url={url} />;
  }
  if (b.type === "toolCall") return <details className="tool-call"><summary>工具调用：{b.name}</summary><pre>{JSON.stringify(b.args, null, 2)}</pre>{b.output !== undefined && <pre>{b.output}</pre>}</details>;
  return null;
}

const GroupMessageRow = memo(function GroupMessageRow({
  msg, groupId, agentName, isOwner, speechKey, speechStatus, onSpeak, onFork, onRollback,
}: {
  msg: GroupMessage; groupId: string; agentName: string; isOwner: boolean;
  speechKey: string | null; speechStatus: string | null;
  onSpeak: (key: string, text: string) => void;
  onFork: (msg: GroupMessage) => void;
  onRollback: (msg: GroupMessage) => void;
}) {
  const mine = speechKey === msg.id;
  const paused = mine && speechStatus === "paused";
  const active = mine && (speechStatus === "playing" || speechStatus === "loading");
  return (
    <div className={`chat-msg ${msg.senderType === "user" ? "user" : "assistant"}`}>
      {msg.senderType !== "user" && <div className="chat-msg-head">{msg.senderType === "agent" ? "🤖" : "📨"} {agentName}{msg.status === "streaming" && <span className="badge">生成中…</span>}</div>}
      <div className={`chat-bubble ${msg.senderType === "user" ? "user-bubble" : "ai-bubble"}`}>
        {msg.content.map((b, i) => <BlockView key={i} b={b} groupId={groupId} />)}
        {msg.senderType === "user" && msg.status === "queued" && <div className="queued-tag">已追加（当前任务完成后继续执行）</div>}
        {!msg.content.length && msg.status === "streaming" && <div className="muted">等待智能体响应…</div>}
        {msg.error && <div className="chat-error">{msg.error}</div>}
        {msg.senderType === "agent" && (
          <div className="reply-actions">
            <button type="button" className={`act-btn${active ? " speaking" : ""}`} title={paused ? "继续朗读" : active ? "停止朗读" : "朗读回复"} onClick={() => onSpeak(msg.id, blocksSpeechText(msg.content))}>{paused ? "🔇" : "🔊"}</button>
            <CopyButton text={blocksPlainText(msg.content)} />
            <span className="msg-time" title={new Date(msg.createdAt).toLocaleString()}>{formatMessageTime(msg.createdAt)}</span>
          </div>
        )}
      </div>
      {msg.senderType === "user" && (
        <div className="reply-actions user-reply-actions">
          <CopyButton text={blocksPlainText(msg.content)} title="复制消息" />
          <button type="button" className="act-btn" title="从此消息创建新群聊会话" onClick={() => onFork(msg)}>⑂</button>
          {isOwner && <button type="button" className="act-btn" title="撤回该消息及之后内容并恢复文件版本" onClick={() => onRollback(msg)}>↩</button>}
          <span className="msg-time" title={new Date(msg.createdAt).toLocaleString()}>{formatMessageTime(msg.createdAt)}</span>
        </div>
      )}
    </div>
  );
});

const MEMBER_ICON: Record<string, string> = { agent: "🤖", user: "👤", channel_contact: "📨" };
const MEMBER_TYPE: Record<string, string> = { agent: "智能体", user: "好友用户", channel_contact: "渠道联系人" };

export default function GroupView({ agents, currentUserId, isAdmin }: { agents: any[]; currentUserId: string; isAdmin: boolean }) {
  const agentAlias = (id?: string | null) => { const a = agents.find((x) => x.id === id); return typeof a?.alias === "string" ? a.alias.trim() : ""; };
  const agentLabel = (id?: string | null, fallback = "") => agentAlias(id) || agents.find((x) => x.id === id)?.name || fallback;
  const memberLabel = (m: GroupMember) => m.type === "agent" ? (agentAlias(m.id) || m.displayName) : m.displayName;
  const [groups, setGroups] = useState<Group[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [activeCall, setActiveCall] = useState<any>(null);
  const [callPanel, setCallPanel] = useState<{ callId?: string; agentId?: string; agentName?: string } | null>(null);
  const callLocked = !!activeCall;
  const [detail, setDetail] = useState<Detail | null>(null);
  const [friends, setFriends] = useState<any[]>([]);
  const [contacts, setContacts] = useState<any[]>([]);
  const [live, setLive] = useState<Live>({});
  const [running, setRunning] = useState(false);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [contextFiles, setContextFiles] = useState<string[]>([]);
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFile[]>([]);
  const [suggest, setSuggest] = useState<Suggest | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newMode, setNewMode] = useState<"sequential" | "parallel">("sequential");
  const [pickAgents, setPickAgents] = useState<string[]>([]);
  const [pickUsers, setPickUsers] = useState<string[]>([]);
  const [pickContacts, setPickContacts] = useState<string[]>([]);
  const [rollbacks, setRollbacks] = useState<any[]>([]);
  const [showAddMember, setShowAddMember] = useState(false);
  const [addMember, setAddMember] = useState({ type: "agent", id: "" });
  const esRef = useRef<EventSource | null>(null);
  const selectedRef = useRef("");
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const actionsRef = useRef({
    speak: async (_key: string, _text: string) => {},
    forkFromMessage: async (_msg: GroupMessage) => {},
    rollback: async (_msg: GroupMessage) => {},
  });
  const onSpeakStable = useCallback((key: string, text: string) => { void actionsRef.current.speak(key, text); }, []);
  const onForkStable = useCallback((msg: GroupMessage) => { void actionsRef.current.forkFromMessage(msg); }, []);
  const onRollbackStable = useCallback((msg: GroupMessage) => { void actionsRef.current.rollback(msg); }, []);
  const speech = useSpeechState();

  useEffect(() => {
    if (msg !== "成员已添加") return;
    const timer = window.setTimeout(() => setMsg((cur) => (cur === "成员已添加" ? "" : cur)), 5000);
    return () => window.clearTimeout(timer);
  }, [msg]);

  const loadGroups = useCallback(async () => {
    try {
      const r = await api<{ groups: Group[] }>("/api/v1/groups");
      setGroups(r.groups);
      if (!selectedRef.current && r.groups.length) setSelectedId(r.groups[0].id);
    } catch (e) { setError(errMessage(e)); }
  }, []);
  const loadDetail = useCallback(async (gid: string) => {
    if (!gid) return;
    try {
      const d = await api<Detail>(`/api/v1/groups/${gid}`);
      if (selectedRef.current === gid) { setDetail(d); setRunning(d.running); }
      const rb = await api<{ rollbacks: any[] }>(`/api/v1/groups/${gid}/rollbacks`).catch(() => ({ rollbacks: [] }));
      if (selectedRef.current === gid) setRollbacks(rb.rollbacks);
    } catch (e) { setError(errMessage(e)); }
  }, []);
  const refreshGroupFiles = useCallback(async () => {
    const gid = selectedRef.current;
    if (!gid) { setWorkspaceFiles([]); return; }
    try {
      const r = await api<{ files: WorkspaceFile[] }>(`/api/v1/groups/${gid}/files`);
      if (selectedRef.current === gid) setWorkspaceFiles(r.files || []);
    } catch { /* picker stays empty */ }
  }, []);
  const loadSocial = useCallback(async () => {
    try {
      const [f, c] = await Promise.all([api<any>("/api/v1/friends"), api<any>("/api/v1/channel-contacts")]);
      setFriends(f.friends || []); setContacts(c.contacts || []);
    } catch { /* ignore */ }
  }, []);

  const reloadActiveCall = useCallback(async (gid?: string) => {
    const id = gid || selectedRef.current;
    if (!id) { setActiveCall(null); return; }
    try {
      const r = await api<{ call: any }>(`/api/v1/realtime/calls/active?scope=group&targetId=${encodeURIComponent(id)}`);
      if (selectedRef.current === id) setActiveCall(r.call || null);
    } catch {
      if (selectedRef.current === id) setActiveCall(null);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setActiveCall(null);
    if (!selectedId) return;
    api<{ call: any }>(`/api/v1/realtime/calls/active?scope=group&targetId=${encodeURIComponent(selectedId)}`)
      .then((r) => { if (!cancelled) setActiveCall(r.call || null); })
      .catch(() => {});
    const timer = window.setInterval(() => {
      if (cancelled) return;
      api<{ call: any }>(`/api/v1/realtime/calls/active?scope=group&targetId=${encodeURIComponent(selectedId)}`)
        .then((r) => { if (!cancelled) setActiveCall(r.call || null); })
        .catch(() => {});
    }, 4000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [selectedId]);

  useEffect(() => { void loadGroups(); void loadSocial(); }, [loadGroups, loadSocial]);
  useEffect(() => {
    selectedRef.current = selectedId;
    setDetail(null); setLive({}); setRunning(false); setAttachments([]); setContextFiles([]); setSuggest(null); setRollbacks([]); setWorkspaceFiles([]);
    if (esRef.current) { esRef.current.close(); esRef.current = null; }
    if (!selectedId) return;
    void loadDetail(selectedId);
    void refreshGroupFiles();
    let pending: Record<string, { messageId: string; text: string; thinking: string }> = {};
    let flushTimer: number | null = null;
    const flushLive = () => {
      if (flushTimer !== null) { window.clearTimeout(flushTimer); flushTimer = null; }
      const entries = Object.entries(pending);
      if (!entries.length) return;
      pending = {};
      setLive((cur) => {
        const next = { ...cur };
        for (const [agentId, p] of entries) {
          const l = next[agentId];
          if (!l || l.messageId !== p.messageId) continue;
          next[agentId] = { ...l, text: l.text + p.text, thinking: l.thinking + p.thinking };
        }
        return next;
      });
    };
    const scheduleLive = () => {
      if (flushTimer !== null) return;
      flushTimer = window.setTimeout(() => { flushTimer = null; flushLive(); }, 50);
    };
    const clearLiveBuffer = () => {
      if (flushTimer !== null) { window.clearTimeout(flushTimer); flushTimer = null; }
      pending = {};
    };
    let connectedOnce = false;
    const es = new EventSource(`/api/v1/groups/${selectedId}/events`);
    esRef.current = es;
    es.onmessage = (ev) => {
      if (selectedRef.current !== selectedId) return;
      let data: any;
      try { data = JSON.parse(ev.data); } catch { return; }
      if (data.groupId && data.groupId !== selectedId) return;
      const t = String(data.type || "");
      if (t === "hello") {
        if (typeof data.running === "boolean") setRunning(data.running);
        // Group SSE has no replay log; after an automatic reconnect reload the detail to catch up.
        if (connectedOnce) { void loadDetail(selectedId); void refreshGroupFiles(); }
        connectedOnce = true;
      }
      else if (t === "run_start") { clearLiveBuffer(); setRunning(true); }
      else if (t === "member_start") {
        delete pending[data.agentId];
        setLive((cur) => ({ ...cur, [data.agentId]: { messageId: data.messageId, agentId: data.agentId, agentName: data.agentName, text: "", thinking: "", tools: [] } }));
      } else if (t==='draft_reset') {
        delete pending[data.agentId];
        setLive(cur=>cur[data.agentId] ? {...cur,[data.agentId]:{...cur[data.agentId],text:data.text,thinking:''}} : cur);
      } else if (t === "thinking_delta") {
        const p = pending[data.agentId] || (pending[data.agentId] = { messageId: data.messageId, text: "", thinking: "" });
        p.messageId = data.messageId;
        p.thinking += String(data.delta || "");
        scheduleLive();
      } else if (t === "text_delta") {
        const p = pending[data.agentId] || (pending[data.agentId] = { messageId: data.messageId, text: "", thinking: "" });
        p.messageId = data.messageId;
        p.text += String(data.delta || "");
        scheduleLive();
      } else if (t === "tool_start" || t === "tool_end") {
        flushLive();
        setLive((cur) => {
          const l = cur[data.agentId]; if (!l) return cur;
          const tools = [...l.tools];
          if (t === "tool_start") tools.push({ id: data.id, name: data.name, args: data.args });
          else { const i = tools.findIndex((x) => x.id === data.id); if (i >= 0) tools[i] = { ...tools[i], output: data.output, isError: !!data.isError }; }
          return { ...cur, [data.agentId]: { ...l, tools } };
        });
      } else if (t === "message" && data.message) {
        delete pending[data.message.agentId || data.message.senderId];
        setDetail((cur) => {
          if (!cur) return cur;
          if (cur.messages.some((m) => m.id === data.message.id)) return { ...cur, messages: cur.messages.map((m) => m.id === data.message.id ? data.message : m) };
          return { ...cur, messages: [...cur.messages, data.message] };
        });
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
        if (data.message.senderType === "agent") {
          setLive((cur) => { const next = { ...cur }; delete next[data.message.agentId || data.message.senderId]; return next; });
        }
      } else if (t === "member_end") {
        delete pending[data.agentId];
        setLive((cur) => { const next = { ...cur }; delete next[data.agentId]; return next; });
      } else if (t === "error") {
        setError(String(data.error || "群聊执行失败"));
      } else if (t === "files_synced") {
        const files: string[] = Array.isArray(data.files) ? data.files.map(String) : [];
        if (files.length) setMsg(`文件已生成并同步到所有群成员工作区（已纳入版本管理）：${files.join("、")}`);
      } else if (t === "run_end") {
        clearLiveBuffer();
        setRunning(false); setLive({});
      }
    };
    return () => {
      clearLiveBuffer();
      es.close();
      if (esRef.current === es) esRef.current = null;
      stopSpeech();
    };
  }, [selectedId, loadDetail, refreshGroupFiles]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ block: "end" }); }, [detail?.messages, live]);
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [draft]);

  const isOwner = !!detail && (detail.group.ownerUserId === currentUserId || isAdmin);
  const memberKeys = new Set((detail?.members || []).map((m) => `${m.type}:${m.id}`));
  // Keep local agents first and federation-device agents grouped by device in group chat too.
  const groupedAgents = useMemo(() => {
    const local = agents.filter((a) => !a.deviceName);
    const remote = agents
      .filter((a) => !!a.deviceName)
      .map((a, index) => ({ a, index }))
      .sort((x, y) => String(x.a.deviceName || "").localeCompare(String(y.a.deviceName || "")) || x.index - y.index)
      .map(({ a }) => a);
    return [...local, ...remote];
  }, [agents]);
  const agentGroups = useMemo(() => {
    const groups: Array<{ group: string; items: any[] }> = [];
    for (const a of groupedAgents) {
      const group = a.deviceName ? `设备：${a.deviceName}` : "本机";
      const last = groups[groups.length - 1];
      if (last && last.group === group) last.items.push(a);
      else groups.push({ group, items: [a] });
    }
    return groups;
  }, [groupedAgents]);
  const addOptions = addMember.type === "agent"
    ? groupedAgents.filter((a) => !memberKeys.has(`agent:${a.id}`)).map((a) => ({ id: a.id, label: agentLabel(a.id, a.name), group: a.deviceName ? `设备：${a.deviceName}` : "本机" }))
    : addMember.type === "user"
      ? friends.filter((u) => !memberKeys.has(`user:${u.id}`)).map((u) => ({ id: u.id, label: `${u.displayName} (@${u.username})` }))
      : contacts.filter((c) => !memberKeys.has(`channel_contact:${c.id}`)).map((c) => ({ id: c.id, label: `${c.displayName} (${c.channel})` }));

  const suggestionItems = useMemo(() => {
    if (!suggest) return [];
    const q = suggest.query.trim().toLowerCase();
    if (suggest.kind === "mention") {
      return (detail?.members || []).filter((m) => !q || memberLabel(m).toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) || MEMBER_TYPE[m.type]?.includes(q)).slice(0, 20);
    }
    return workspaceFiles.filter((f) => !q || f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q)).slice(0, 20);
  }, [suggest, detail, workspaceFiles]);

  const detectSuggest = useCallback((value: string, caret: number) => {
    const before = value.slice(0, caret);
    const m = /(?:^|\s)([@#][^\s]*)$/.exec(before);
    if (!m) { setSuggest(null); return; }
    const token = m[1];
    const start = caret - token.length;
    const kind: "mention" | "file" = token[0] === "@" ? "mention" : "file";
    setSuggest({ kind, query: token.slice(1), start, end: caret, index: 0 });
    if (kind === "file") void refreshGroupFiles();
  }, [refreshGroupFiles]);

  function focusCaret(pos: number) {
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) { el.focus(); try { el.setSelectionRange(pos, pos); } catch { /* ignore */ } }
    });
  }

  function applySuggestion(item: any) {
    if (!suggest) return;
    const { start, end, kind } = suggest;
    if (kind === "file") {
      const path = String(item.path || "");
      if (!path) return;
      const insertion = `#${path} `;
      setDraft((cur) => cur.slice(0, start) + insertion + cur.slice(end));
      setContextFiles((cur) => cur.includes(path) ? cur : [...cur, path]);
      setSuggest(null);
      focusCaret(start + insertion.length);
    } else {
      const insertion = `@${String(item.type === "agent" ? (agentAlias(item.id) || item.displayName) : item.displayName || "").replace(/\s+/g, "")} `;
      setDraft((cur) => cur.slice(0, start) + insertion + cur.slice(end));
      setSuggest(null);
      focusCaret(start + insertion.length);
    }
  }

  async function createGroup(e: React.FormEvent) {
    e.preventDefault(); setError(""); setMsg("");
    try {
      const members: any[] = [];
      for (const id of pickAgents) members.push({ type: "agent", id });
      for (const id of pickUsers) members.push({ type: "user", id });
      for (const id of pickContacts) members.push({ type: "channel_contact", id });
      const res = await api<{ group: Detail }>("/api/v1/groups", { method: "POST", body: JSON.stringify({ title: newTitle || "新群聊", mode: newMode, shareContext: true, members }) });
      setShowCreate(false); setNewTitle(""); setPickAgents([]); setPickUsers([]); setPickContacts([]);
      await loadGroups();
      setSelectedId(res.group.group.id);
    } catch (e) { setError(errMessage(e)); }
  }

  async function deleteGroup(id: string) {
    if (!confirm("删除该群聊？")) return;
    try { await api(`/api/v1/groups/${id}`, { method: "DELETE" }); if (selectedId === id) setSelectedId(""); await loadGroups(); }
    catch (e) { setError(errMessage(e)); }
  }

  async function addMemberToGroup() {
    if (!detail || !addMember.id) return;
    try {
      await api(`/api/v1/groups/${detail.group.id}/members`, { method: "POST", body: JSON.stringify({ type: addMember.type, id: addMember.id }) });
      setAddMember({ type: addMember.type, id: "" }); setMsg("成员已添加"); await loadDetail(detail.group.id);
    } catch (e) { setError(errMessage(e)); }
  }
  async function removeMember(type: string, id: string) {
    if (!detail) return;
    try { await api(`/api/v1/groups/${detail.group.id}/members/${type}/${encodeURIComponent(id)}`, { method: "DELETE" }); await loadDetail(detail.group.id); }
    catch (e) { setError(errMessage(e)); }
  }

  async function onPickFiles(files: FileList | null) {
    if (!files || !selectedId || callLocked) return;
    setError("");
    try {
      for (const file of Array.from(files)) {
        const dataBase64 = await fileToBase64(file);
        const res = await api<{ attachment: Attachment }>(`/api/v1/groups/${selectedId}/attachments`, { method: "POST", body: JSON.stringify({ name: file.name, mime: file.type || "application/octet-stream", dataBase64 }) });
        setAttachments((cur) => [...cur, res.attachment]);
      }
      void refreshGroupFiles();
    } catch (e) { setError(errMessage(e)); }
  }

  async function send() {
    if (!selectedId || callLocked || (!draft.trim() && !attachments.length && !contextFiles.length)) return;
    setError("");
    try {
      const res = await api<{ message: GroupMessage; queued: boolean }>(`/api/v1/groups/${selectedId}/messages`, { method: "POST", body: JSON.stringify({ content: draft.trim(), attachmentIds: attachments.map((a) => a.id), contextFiles }) });
      setDraft(""); setAttachments([]); setContextFiles([]); setSuggest(null);
      setDetail((cur) => cur && !cur.messages.some((m) => m.id === res.message.id) ? { ...cur, messages: [...cur.messages, res.message] } : cur);
      if (!res.queued) setRunning(true);
    } catch (e) { setError(errMessage(e)); }
  }

  async function abort() {
    if (!selectedId) return;
    try { await api(`/api/v1/groups/${selectedId}/abort`, { method: "POST" }); } catch (e) { setError(errMessage(e)); }
  }

  async function changeMode(mode: "sequential" | "parallel") {
    if (!detail) return;
    const gid = detail.group.id;
    setError(""); setMsg("");
    setDetail((cur) => cur ? { ...cur, group: { ...cur.group, mode } } : cur);
    setGroups((cur) => cur.map((g) => g.id === gid ? { ...g, mode } : g));
    try {
      const res = await api<{ group: Detail }>(`/api/v1/groups/${gid}`, { method: "PATCH", body: JSON.stringify({ mode }) });
      setDetail(res.group);
      setRunning(res.group.running);
      setMsg(`发言方式已切换为：${mode === "parallel" ? "并行回答" : "顺序发言"}`);
      void loadGroups();
    } catch (e) {
      setError(errMessage(e));
      void loadDetail(gid);
    }
  }

  async function speak(key: string, text: string) {
    setError("");
    try { await toggleSpeech(key, text); } catch (e) { setError(errMessage(e)); }
  }

  async function forkFromMessage(msg: GroupMessage) {
    if (!selectedId) return;
    setError(""); setMsg("");
    try {
      const res = await api<{ group: Detail; messageCount: number }>(`/api/v1/groups/${selectedId}/fork`, { method: "POST", body: JSON.stringify({ messageId: msg.id }) });
      await loadGroups();
      setSelectedId(res.group.group.id);
      setMsg(`已从此消息创建新群聊（含 ${res.messageCount} 条历史消息）`);
    } catch (e) { setError(errMessage(e)); }
  }

  async function rollback(msg: GroupMessage) {
    if (!selectedId || !confirm("撤回该回复及其后的消息，并恢复工作区文件到该回复之前的版本？")) return;
    setError(""); setMsg("");
    try {
      await api(`/api/v1/groups/${selectedId}/messages/${msg.id}/rollback`, { method: "POST" });
      setMsg("已撤回到该节点（保留原分支）"); await loadDetail(selectedId); await loadGroups(); void refreshGroupFiles();
    } catch (e) { setError(errMessage(e)); }
  }

  async function restoreRollback(id: string) {
    if (!selectedId) return;
    setError(""); setMsg("");
    try {
      await api(`/api/v1/groups/${selectedId}/rollbacks/${id}/restore`, { method: "POST" });
      setMsg("已恢复撤回前的分支和文件版本"); await loadDetail(selectedId); void refreshGroupFiles();
    } catch (e) { setError(errMessage(e)); }
  }
  actionsRef.current = { speak, forkFromMessage, rollback };

  const latestRollback = rollbacks.find((r) => !r.revertedAt);

  return (
    <div className="chat-layout">
      <aside className="chat-sessions">
        <div className="chat-sessions-head">
          <button className="primary" type="button" onClick={() => setShowCreate((v) => !v)}>新建群聊</button>
        </div>
        <div className="chat-session-list">
          {groups.map((g) => (
            <div key={g.id} className={`chat-session-item ${g.id === selectedId ? "active" : ""}`}>
              <button className="chat-session-open" type="button" onClick={() => setSelectedId(g.id)}>
                <span className="title-row">
                  <span className="title">{g.title}</span>
                  {g.running && <span className="running-dot" title="运行中" aria-label="运行中" />}
                </span>
                <span className="muted small">{g.mode === "parallel" ? "并行" : "顺序"} · {g.memberCount ?? 0} 人</span>
              </button>
              {g.ownerUserId === currentUserId && <button className="chat-session-del" type="button" title="删除群聊" onClick={() => deleteGroup(g.id)}>×</button>}
            </div>
          ))}
          {!groups.length && <p className="muted small pad">暂无群聊。点击「新建群聊」添加智能体、好友或渠道联系人。</p>}
        </div>
      </aside>
      <section className="chat-main">
        {error && <div className="banner error">{error}<button className="small-btn" type="button" onClick={() => setError("")}>关闭</button></div>}
        {msg && <div className="banner ok">{msg}<button className="small-btn" type="button" onClick={() => setMsg("")}>关闭</button></div>}
        {showCreate && (
          <div className="pad">
            <form className="stack" onSubmit={createGroup}>
              <div className="inline-form wrap">
                <input value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder="群聊名称" />
                <select value={newMode} onChange={(e) => setNewMode(e.target.value as any)}><option value="sequential">顺序发言</option><option value="parallel">并行回答</option></select>
              </div>
              <div className="member-pick-grid">
                <div><b>智能体</b>{agentGroups.map((g) => <Fragment key={g.group}><div className="agent-pick-group">{g.group}</div>{g.items.map((a) => <label key={a.id} className="check-row"><input type="checkbox" checked={pickAgents.includes(a.id)} onChange={(e) => setPickAgents(e.target.checked ? [...pickAgents, a.id] : pickAgents.filter((x) => x !== a.id))} />{agentLabel(a.id, a.name)}</label>)}</Fragment>)}</div>
                <div><b>好友用户</b>{friends.map((u) => <label key={u.id} className="check-row"><input type="checkbox" checked={pickUsers.includes(u.id)} onChange={(e) => setPickUsers(e.target.checked ? [...pickUsers, u.id] : pickUsers.filter((x) => x !== u.id))} />{u.displayName} <span className="muted small">@{u.username}</span></label>)}{!friends.length && <span className="muted small">暂无好友</span>}</div>
                <div><b>渠道联系人</b>{contacts.map((c) => <label key={c.id} className="check-row"><input type="checkbox" checked={pickContacts.includes(c.id)} onChange={(e) => setPickContacts(e.target.checked ? [...pickContacts, c.id] : pickContacts.filter((x) => x !== c.id))} />{c.displayName} <span className="muted small">{c.channel}</span></label>)}{!contacts.length && <span className="muted small">暂无</span>}</div>
              </div>
              <div className="actions"><button className="primary" type="submit">创建群聊</button><button type="button" onClick={() => setShowCreate(false)}>取消</button></div>
            </form>
          </div>
        )}
        {!detail && !showCreate && <div className="chat-placeholder"><h2>群聊</h2><p className="muted">选择或创建一个群聊，与智能体、好友用户以及微信/QQ 等渠道联系人一起对话。输入 <code>@</code> 选择群成员，输入 <code>#</code> 选择工作区文件作为上下文。</p></div>}
        {detail && !showCreate && (
          <>
            <div className="group-head">
              <div className="group-title-row">
                <div className="group-title-text"><b>{detail.group.title}</b>{running && <span className="running-dot" title="运行中" aria-label="运行中" />} <span className="muted small">{detail.group.shareContext ? "共享上下文" : "独立上下文"}</span></div>
                <div className="group-head-actions">
                  <CompactSelect
                    className="group-mode-compact"
                    value={detail.group.mode}
                    options={[
                      { value: "sequential", label: "顺序发言" },
                      { value: "parallel", label: "并行回答" },
                    ]}
                    onChange={(value) => void changeMode(value as "sequential" | "parallel")}
                    ariaLabel="群聊发言方式"
                    title="切换群聊发言方式"
                  />
                  {isOwner && (
                    <button type="button" className={`small-btn group-admin-toggle${showAddMember ? " active" : ""}`} onClick={() => setShowAddMember((v) => !v)} title="管理群成员">
                      {showAddMember ? "收起" : "＋成员"}
                    </button>
                  )}
                </div>
              </div>
              <div className="group-members-row">
                {detail.members.map((m) => (
                  <span key={`${m.type}:${m.id}`} className={`member-chip ${m.type}`} title={`${m.type} · ${m.id}`}>
                    <span className="member-chip-label">{MEMBER_ICON[m.type] || "👤"} {memberLabel(m)}</span>
                    {isOwner && m.type !== "user" && <button type="button" className="chip-x member-chip-x" title="移出群聊" aria-label={`移出 ${memberLabel(m)}`} onClick={() => removeMember(m.type, m.id)}>×</button>}
                  </span>
                ))}
              </div>
              {isOwner && showAddMember && (
                <div className="inline-form wrap group-add-member">
                  <CompactSelect
                    value={addMember.type}
                    options={[
                      { value: "agent", label: "智能体" },
                      { value: "user", label: "好友用户" },
                      { value: "channel_contact", label: "渠道联系人" },
                    ]}
                    onChange={(value) => setAddMember({ type: value, id: "" })}
                    ariaLabel="成员类型"
                  />
                  <CompactSelect
                    value={addMember.id}
                    options={[{ value: "", label: "选择成员" }, ...addOptions.map((o: any) => ({ value: o.id, label: o.label, group: o.group }))]}
                    onChange={(value) => setAddMember({ ...addMember, id: value })}
                    ariaLabel="选择成员"
                    title="选择成员"
                  />
                  <button type="button" onClick={() => void addMemberToGroup()} disabled={!addMember.id}>添加成员</button>
                </div>
              )}
            </div>
            {latestRollback && (
              <div className="banner warn">已撤回到历史节点（原分支已保留）<button className="small-btn" type="button" onClick={() => restoreRollback(latestRollback.id)}>恢复撤回前分支</button></div>
            )}
            <div className="chat-thread">
              {detail.messages.map((m) => (
                <GroupMessageRow
                  key={m.id}
                  msg={m}
                  groupId={detail.group.id}
                  agentName={m.senderType === "agent" ? (agentAlias(m.agentId || m.senderId) || m.senderName) : m.senderName}
                  isOwner={isOwner}
                  speechKey={speech.key}
                  speechStatus={speech.status}
                  onSpeak={onSpeakStable}
                  onFork={onForkStable}
                  onRollback={onRollbackStable}
                />
              ))}
              {Object.values(live).map((l) => (
                <div key={l.messageId} className="chat-msg assistant">
                  <div className="chat-msg-head">🤖 {agentAlias(l.agentId) || l.agentName}{running && <span className="badge">生成中…</span>}</div>
                  <div className="chat-bubble ai-bubble">
                    {l.thinking && <details className="thinking" open><summary>思考过程</summary><div className="thinking-body">{l.thinking}</div></details>}
                    {l.tools.map((t) => <BlockView key={t.id} b={{ type: "toolCall", id: t.id, name: t.name, args: t.args, output: t.output, isError: t.isError }} groupId={detail.group.id} />)}
                    {l.text && <RichText text={l.text} />}
                    {!l.text && !l.thinking && !l.tools.length && <div className="muted">等待响应…</div>}
                  </div>
                </div>
              ))}
              <div ref={bottomRef} />
            </div>
            <div className="chat-composer">
              {suggest && suggestionItems.length > 0 && (
                <div className="suggest-menu" role="listbox">
                  <div className="suggest-title">{suggest.kind === "mention" ? "@ 选择本群对话对象" : "# 选择工作区文件（作为上下文）"}</div>
                  {suggestionItems.map((item: any, idx: number) => (
                    suggest.kind === "mention" ? (
                      <button key={`${item.type}:${item.id}`} type="button" className={`suggest-item${idx === suggest.index ? " active" : ""}`} onMouseDown={(e) => { e.preventDefault(); applySuggestion(item); }}>
                        <span className="suggest-label">{MEMBER_ICON[item.type] || "👤"} @{memberLabel(item)}</span>
                        <span className="muted small">{MEMBER_TYPE[item.type] || item.type} · {item.id}</span>
                      </button>
                    ) : (
                      <button key={item.path} type="button" className={`suggest-item${idx === suggest.index ? " active" : ""}`} onMouseDown={(e) => { e.preventDefault(); applySuggestion(item); }}>
                        <span className="suggest-label"># {item.path}</span>
                        <span className="muted small">{fmtFileSize(item.size)}</span>
                      </button>
                    )
                  ))}
                </div>
              )}
              {(attachments.length > 0 || contextFiles.length > 0) && (
                <div className="attachments-row">
                  {attachments.map((a) => (
                    <span key={a.id} className="file-chip">📎 {a.name}<button type="button" className="chip-x" onClick={() => setAttachments((cur) => cur.filter((x) => x.id !== a.id))}>×</button></span>
                  ))}
                  {contextFiles.map((p) => (
                    <span key={p} className="file-chip context-chip"># {p}<button type="button" className="chip-x" onClick={() => setContextFiles((cur) => cur.filter((x) => x !== p))}>×</button></span>
                  ))}
                </div>
              )}
              <div className="composer-row">
                <label className="attach-btn" title={callLocked ? "通话中不可上传" : "上传文件或图片"}>📎<input type="file" multiple hidden disabled={callLocked} onChange={(e) => { void onPickFiles(e.target.files); e.target.value = ""; }} /></label>
                <textarea
                  ref={textareaRef}
                  value={draft}
                  disabled={callLocked}
                  onChange={(e) => { setDraft(e.target.value); detectSuggest(e.target.value, e.target.selectionStart ?? e.target.value.length); }}
                  onClick={(e) => detectSuggest(draft, e.currentTarget.selectionStart ?? draft.length)}
                  onKeyUp={(e) => { if (!["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) detectSuggest(draft, e.currentTarget.selectionStart ?? draft.length); }}
                  rows={1}
                  placeholder={callLocked ? "当前群聊正在实时通话中，请先挂断" : "发送群消息（@ 智能体才会回复，# 文件）"}
                  title={callLocked ? "实时通话进行中，文字消息已锁定" : "发起人可单独 @li 补充正在执行的任务，其他请求排队"}
                  onKeyDown={(e) => {
                    if (suggest && suggestionItems.length > 0) {
                      if (e.key === "ArrowDown") { e.preventDefault(); setSuggest((s) => s ? { ...s, index: (s.index + 1) % suggestionItems.length } : s); return; }
                      if (e.key === "ArrowUp") { e.preventDefault(); setSuggest((s) => s ? { ...s, index: (s.index - 1 + suggestionItems.length) % suggestionItems.length } : s); return; }
                      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); applySuggestion(suggestionItems[Math.min(suggest.index, suggestionItems.length - 1)]); return; }
                      if (e.key === "Escape") { e.preventDefault(); setSuggest(null); return; }
                    }
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
                  }}
                />
                {running && <button className="danger" type="button" onClick={() => void abort()}>停止</button>}
                <button className="primary" type="button" onClick={() => void send()} disabled={callLocked || (!draft.trim() && !attachments.length && !contextFiles.length)}>发送</button>
                <button
                  type="button"
                  className={activeCall?.isOwner ? "primary" : ""}
                  disabled={!activeCall && !detail?.members.some((m) => m.type === "agent" || (m.type === "user" && m.id !== currentUserId))}
                  title={activeCall ? (activeCall.isOwner ? "进入通话" : "加入通话") : "发起实时通话"}
                  onClick={() => {
                    if (activeCall) setCallPanel({ callId: activeCall.id });
                    else setCallPanel({});
                  }}
                >通话</button>
              </div>
            </div>
          </>
        )}
      {callPanel && selectedId && detail && (
        <RealtimeCall
          scope="group"
          targetId={selectedId}
          agentId={callPanel.agentId || activeCall?.agentId}
          agentName={detail.group.title}
          currentUserId={currentUserId}
          initialCallId={callPanel.callId}
          onClose={() => { setCallPanel(null); void reloadActiveCall(); }}
          onEnded={() => { setActiveCall(null); void reloadActiveCall(); }}
        />
      )}
      </section>
    </div>
  );
}
