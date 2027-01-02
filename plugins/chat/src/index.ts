import { LiveInput } from "@nexus/plugin-agents/adapters";
import { createReadStream } from "node:fs";
import { createHash } from 'node:crypto';
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { Context, Service } from "@deepseek-ai/cordis";
import type { AgentDefinition, UserPublic } from "@nexus/contracts";
import {
  HttpError,
  asString,
  isRecord,
  newId,
  nowIso,
  randomToken,
  type HttpServer,
  type RouteContext,
} from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";
import type { FilesService } from "@nexus/plugin-files";
import { mimeFor, normalizeRelPath } from "@nexus/plugin-files";
import type { AgentsService } from "@nexus/plugin-agents";
import type { AgentHistoryMessage, AgentStreamEvent } from "@nexus/plugin-agents/adapters";

declare module "@deepseek-ai/cordis" {
  interface Context {
    chat: ChatService;
  }
}

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
}
interface RbacLike {
  canUseAgent(user: UserPublic, agentId: string): boolean;
}
interface ProvidersLike {
  getProviderById(id: string): { id: string; scope: string; ownerUserId: string | null; enabled: boolean } | null;
  resolveRunConfig(providerId: string, modelOverride?: string): { providerId: string; providerName: string; baseUrl: string; apiKey: string; model: string } | null;
}

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "file"; id: string; name: string; mime: string; size: number; path: string }
  | { type: "toolCall"; id: string; name: string; args: unknown; output?: string; isError?: boolean };

interface ActiveRun {
  runId: string;
  live?: LiveInput;
  controller: AbortController;
  messageId: string;
  agentId: string;
  seq: number;
}

const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

function parseBlocks(s: string | null | undefined): ContentBlock[] {
  try {
    const v = JSON.parse(s || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function messageText(content: ContentBlock[]): string {
  return content
    .map((b) => {
      if (!b) return "";
      if (b.type === "text") return b.text || "";
      if (b.type === "thinking") return b.thinking || "";
      if (b.type === "file") return String(b.id || "").startsWith("ws:") ? `[工作区文件: ${b.path}]` : `[附件: ${b.name} (${b.path})]`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function rowToMessage(r: any) {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    role: String(r.role),
    content: parseBlocks(r.content_json),
    status: String(r.status || "done"),
    error: r.error ?? null,
    agentId: r.agent_id ?? null,
    nativeSessionId: r.native_session_id ?? null,
    snapshotId: r.snapshot_id ?? null,
    runId: r.run_id ?? null,
    createdAt: String(r.created_at),
  };
}

function extractChatContent(text: string): string {
  const trimmed = String(text || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{")) {
    try {
      const j: any = JSON.parse(trimmed);
      const content = j?.choices?.[0]?.message?.content ?? j?.choices?.[0]?.text ?? j?.content;
      if (typeof content === "string") return content;
    } catch { /* fall through to SSE parsing */ }
  }
  let out = "";
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const j: any = JSON.parse(payload);
      const piece = j?.choices?.[0]?.delta?.content ?? j?.choices?.[0]?.message?.content ?? j?.choices?.[0]?.text ?? "";
      if (typeof piece === "string") out += piece;
    } catch { /* ignore malformed chunk */ }
  }
  return out;
}

function parseSuggestionList(raw: string): string[] {
  const text = String(raw || "").trim();
  if (!text) return [];
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const tryParse = (s: string): unknown => { try { return JSON.parse(s); } catch { return null; } };
  let parsed = tryParse(cleaned);
  if (!parsed) {
    const start = cleaned.indexOf("[");
    const end = cleaned.lastIndexOf("]");
    if (start >= 0 && end > start) parsed = tryParse(cleaned.slice(start, end + 1));
  }
  let candidates: unknown[] = [];
  if (Array.isArray(parsed)) candidates = parsed;
  else if (parsed && typeof parsed === "object") {
    const obj = parsed as any;
    const list = obj.suggestions || obj.questions || obj.items;
    if (Array.isArray(list)) candidates = list;
  }
  let fromLines = false;
  if (!candidates.length) {
    const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return [];
    candidates = lines;
    fromLines = true;
  }
  const out: string[] = [];
  for (const c of candidates) {
    let s = typeof c === "string" ? c : (c && typeof c === "object" && typeof (c as any).question === "string" ? String((c as any).question) : "");
    s = s.trim().replace(/^[-*•]\s*/, "").replace(/^\d+[.)、]\s*/, "").replace(/^["'“”]+|["'“”]+$/g, "").trim();
    if (!s || s.length > 120) continue;
    if (fromLines && !/[?？]/.test(s) && out.length < 2) { /* numbered/plain lines still accepted below */ }
    if (!out.includes(s)) out.push(s);
    if (out.length >= 5) break;
  }
  return out;
}

function rowToSession(r: any) {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    title: String(r.title || "新会话"),
    agentId: String(r.agent_id),
    pinned: Number(r.pinned) !== 0,
    archived: Number(r.archived) !== 0,
    shared: !!String(r.share_token || ""),
    shareToken: String(r.share_token || ""),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function realtimeCallActive(db: any, scope: string, targetId: string): boolean {
  try {
    return !!db.get("SELECT id FROM realtime_calls WHERE scope = ? AND target_id = ? AND status = 'active' LIMIT 1", scope, targetId);
  } catch {
    return false;
  }
}

export class ChatService extends Service {
  static inject = ["db", "http", "auth", "rbac", "agents", "files", "providers"] as string[];
  private activeRuns = new Map<string, ActiveRun>();
  private subscribers = new Map<string, Set<any>>();
  private eventListeners = new Set<(sessionId: string, runId: string, type: string, payload: Record<string, unknown>) => void>();
  private promptOverrides = new Map<string, string>();

  constructor(ctx: Context) {
    super(ctx, "chat");
    const http = ctx.http as HttpServer;
    try {
      this.db.run("UPDATE chat_messages SET status = 'error', error = COALESCE(error, '服务重启，执行已中断') WHERE status = 'streaming'");
    } catch { /* ignore */ }

    http.get("/api/v1/chat/sessions", async (rc) => {
      const user = await this.requireUser(rc);
      const rows = this.db.all<any>(
        "SELECT s.*, a.name AS agent_name FROM chat_sessions s LEFT JOIN agents a ON a.id = s.agent_id WHERE s.user_id = ? ORDER BY s.archived ASC, s.pinned DESC, s.updated_at DESC",
        user.id,
      );
      rc.sendJson(200, {
        sessions: rows.map((r) => ({ ...rowToSession(r), agentName: r.agent_name || r.agent_id, running: this.activeRuns.has(String(r.id)) })),
      });
    });

    http.post("/api/v1/chat/sessions", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const agentId = asString(body.agentId, "agentId", { min: 1, max: 100 });
      const agent = this.agents.getAgent(agentId);
      if (!agent || !agent.enabled) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found or disabled");
      if (!this.rbac.canUseAgent(user, agentId)) throw new HttpError(403, "AGENT_FORBIDDEN", "You are not authorized to use this agent");
      const title = body.title === undefined || body.title === "" ? "新会话" : asString(body.title, "title", { max: 120 });
      const id = newId("cht");
      const now = nowIso();
      this.db.run("INSERT INTO chat_sessions (id, user_id, title, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", id, user.id, title, agentId, now, now);
      rc.sendJson(201, { session: this.getSessionForUser(id, user.id) });
    });

    http.get("/api/v1/chat/sessions/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      const messages = this.listMessages(rc.params.id, user.id);
      rc.sendJson(200, { session, messages, running: this.activeRuns.has(session.id) });
    });

    http.patch("/api/v1/chat/sessions/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      if (body.title !== undefined) {
        const title = asString(body.title, "title", { min: 1, max: 120 });
        this.db.run("UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?", title, nowIso(), session.id, user.id);
      }
      if (body.pinned !== undefined) {
        if (typeof body.pinned !== "boolean") throw new HttpError(400, "VALIDATION_ERROR", "pinned must be boolean");
        this.db.run("UPDATE chat_sessions SET pinned = ? WHERE id = ? AND user_id = ?", body.pinned ? 1 : 0, session.id, user.id);
      }
      if (body.archived !== undefined) {
        if (typeof body.archived !== "boolean") throw new HttpError(400, "VALIDATION_ERROR", "archived must be boolean");
        this.db.run("UPDATE chat_sessions SET archived = ? WHERE id = ? AND user_id = ?", body.archived ? 1 : 0, session.id, user.id);
      }
      if (body.agentId !== undefined) {
        const agentId = asString(body.agentId, "agentId", { min: 1, max: 100 });
        const agent = this.agents.getAgent(agentId);
        if (!agent || !agent.enabled) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found or disabled");
        if (!this.rbac.canUseAgent(user, agentId)) throw new HttpError(403, "AGENT_FORBIDDEN", "You are not authorized to use this agent");
        if (agentId !== session.agentId) {
          // Abort any active run and free the session immediately so the next message starts
          // fresh with the new agent while keeping the stored conversation history.
          const active = this.activeRuns.get(session.id);
          if (active) {
            try { active.controller.abort(); } catch { /* ignore */ }
            this.activeRuns.delete(session.id);
          }
          this.db.run("UPDATE chat_sessions SET agent_id = ?, updated_at = ? WHERE id = ? AND user_id = ?", agentId, nowIso(), session.id, user.id);
          this.db.run("DELETE FROM chat_agent_state WHERE session_id = ?", session.id);
        }
      }
      rc.sendJson(200, { session: this.getSessionForUser(session.id, user.id) });
    });

    http.post("/api/v1/chat/sessions/:id/fork", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      const body = await rc.readJson();
      if (!isRecord(body) || typeof body.messageId !== "string" || !body.messageId.trim()) {
        throw new HttpError(400, "VALIDATION_ERROR", "messageId is required");
      }
      const target = this.db.get<any>("SELECT rowid AS _rid, * FROM chat_messages WHERE id = ? AND session_id = ? AND active = 1", body.messageId.trim(), session.id);
      if (!target) throw new HttpError(404, "MESSAGE_NOT_FOUND", "Message not found");
      const rows = this.db.all<any>("SELECT * FROM chat_messages WHERE session_id = ? AND active = 1 AND rowid <= ? ORDER BY created_at ASC, rowid ASC", session.id, target._rid);
      const newSessionId = newId("cht");
      const now = nowIso();
      const title = `${String(session.title || "新会话").slice(0, 100)}（分叉）`;
      this.db.transaction(() => {
        this.db.run("INSERT INTO chat_sessions (id, user_id, title, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", newSessionId, user.id, title, session.agentId, now, now);
        for (const r of rows) {
          const status = r.status === "streaming" || r.status === "queued" ? "done" : r.status;
          this.db.run(
            "INSERT INTO chat_messages (id, session_id, user_id, role, content_json, status, error, agent_id, native_session_id, snapshot_id, run_id, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 1, ?)",
            newId("msg"), newSessionId, user.id, r.role, r.content_json, status, r.error ?? null, r.agent_id ?? null, r.created_at,
          );
        }
      });
      this.audit?.log(user, "chat.fork", "chat_session", newSessionId, { sourceSessionId: session.id, messageId: target.id, messageCount: rows.length });
      rc.sendJson(201, { session: this.getSessionForUser(newSessionId, user.id), messageCount: rows.length });
    });

    http.delete("/api/v1/chat/sessions/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      this.abortRun(session.id);
      this.db.run("DELETE FROM chat_sessions WHERE id = ? AND user_id = ?", session.id, user.id);
      void this.files.removeSessionWorkspace(user.id, session.id).catch(() => {});
      rc.sendNoContent();
    });

    http.post("/api/v1/chat/sessions/:id/share", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      let token = String(session.shareToken || "");
      if (!token) {
        token = randomToken(18);
        this.db.run("UPDATE chat_sessions SET share_token = ? WHERE id = ? AND user_id = ?", token, session.id, user.id);
      }
      this.audit?.log(user, "chat.share", "chat_session", session.id, { shared: true });
      rc.sendJson(200, { shareToken: token, shareUrl: `/share/chat/${token}` });
    });

    http.delete("/api/v1/chat/sessions/:id/share", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      this.db.run("UPDATE chat_sessions SET share_token = '' WHERE id = ? AND user_id = ?", session.id, user.id);
      this.audit?.log(user, "chat.share", "chat_session", session.id, { shared: false });
      rc.sendNoContent();
    });

    // Anonymous read-only view of a shared direct-chat session.
    http.get("/api/v1/share/chat/:token", (rc) => {
      const token = String(rc.params.token || "").trim();
      const session = token
        ? this.db.get<any>(
            "SELECT s.*, a.name AS agent_name FROM chat_sessions s LEFT JOIN agents a ON a.id = s.agent_id WHERE s.share_token = ? AND s.share_token != '' LIMIT 1",
            token,
          )
        : null;
      if (!session) throw new HttpError(404, "SHARE_NOT_FOUND", "Shared conversation not found");
      const rows = this.db.all<any>(
        "SELECT id, role, content_json, created_at FROM chat_messages WHERE session_id = ? AND active = 1 AND role IN ('user','assistant') ORDER BY created_at ASC, rowid ASC",
        session.id,
      );
      const messages = rows.map((r) => {
        const content: Array<Record<string, unknown>> = [];
        for (const b of parseBlocks(r.content_json)) {
          if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
            content.push({ type: "text", text: b.text });
          } else if (b.type === "file") {
            content.push({
              type: "file",
              id: String(b.id || ""),
              name: String(b.name || ""),
              mime: String(b.mime || "application/octet-stream"),
              size: Number(b.size || 0),
              path: String(b.path || ""),
            });
          }
        }
        return {
          id: String(r.id),
          role: String(r.role),
          createdAt: String(r.created_at),
          content,
        };
      }).filter((m) => m.content.length > 0);
      rc.sendJson(200, {
        title: String(session.title || "新会话"),
        agentName: String(session.agent_name || session.agent_id),
        createdAt: String(session.created_at),
        updatedAt: String(session.updated_at),
        messages,
      });
    });

    // Serve a workspace/attachment file referenced by the shared session (read-only, anonymous).
    http.get("/api/v1/share/chat/:token/file", async (rc) => {
      const token = String(rc.params.token || "").trim();
      const session = token
        ? this.db.get<any>(
            "SELECT s.* FROM chat_sessions s WHERE s.share_token = ? AND s.share_token != '' LIMIT 1",
            token,
          )
        : null;
      if (!session) throw new HttpError(404, "SHARE_NOT_FOUND", "Shared conversation not found");
      const rel = normalizeRelPath(rc.query.get("path") || "", { allowEmpty: false });
      const rows = this.db.all<any>(
        "SELECT content_json FROM chat_messages WHERE session_id = ? AND active = 1",
        session.id,
      );
      const allowed = rows.some((row) =>
        parseBlocks(row.content_json).some((b) => b.type === "file" && normalizeRelPath(b.path || "", { allowEmpty: true }) === rel),
      );
      if (!allowed) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
      const abs = await this.files.resolveSafe(String(session.user_id), rel);
      const st = await stat(abs).catch(() => null);
      if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
      const download = rc.query.get("download") === "1";
      rc.res.writeHead(200, {
        "content-type": mimeFor(rel),
        "content-length": st.size,
        "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(basename(rel))}`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      createReadStream(abs).pipe(rc.res);
    });

    http.get("/api/v1/chat/sessions/:id/messages", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      rc.sendJson(200, { messages: this.listMessages(session.id, user.id), running: this.activeRuns.has(session.id) });
    });

    http.get("/api/v1/chat/sessions/:id/suggestions", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      rc.sendJson(200, await this.generateSuggestions(user, session));
    });

    http.post("/api/v1/chat/sessions/:id/abort", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      const aborted = this.abortRun(session.id);
      rc.sendJson(200, { ok: true, aborted });
    });

    http.post("/api/v1/chat/sessions/:id/attachments", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const originalName = asString(body.name, "name", { min: 1, max: 200 });
      const safeName = originalName.replace(/\\/g, "/").split("/").pop()!.replace(/[\0<>:"|?*]/g, "_") || "file.bin";
      const mime = typeof body.mime === "string" && body.mime ? body.mime.slice(0, 120) : "application/octet-stream";
      if (typeof body.dataBase64 !== "string") throw new HttpError(400, "VALIDATION_ERROR", "dataBase64 is required");
      const rawB64 = body.dataBase64.replace(/^data:[^,]*,/, "");
      const buf = Buffer.from(rawB64, "base64");
      if (buf.length > MAX_ATTACHMENT_BYTES) throw new HttpError(413, "FILE_TOO_LARGE", "Attachment exceeds 32MB limit");
      const relPath = `uploads/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`;
      await this.files.saveUpload(user.id, relPath, buf);
      const id = newId("att");
      const now = nowIso();
      this.db.run(
        "INSERT INTO chat_attachments (id, user_id, session_id, message_id, name, mime, size, path, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)",
        id, user.id, session.id, originalName, mime, buf.length, relPath, now,
      );
      rc.sendJson(201, { attachment: { id, name: originalName, mime, size: buf.length, path: relPath, createdAt: now } });
    });

    http.post("/api/v1/chat/sessions/:id/messages", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      if (realtimeCallActive(this.db, "chat", session.id)) {
        throw new HttpError(409, "REALTIME_CALL_ACTIVE", "当前会话正在实时通话中，请先挂断后再发送文字");
      }
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const text = typeof body.content === "string" ? body.content : "";
      const attachmentIds: string[] = Array.isArray(body.attachmentIds) ? body.attachmentIds.filter((x: unknown): x is string => typeof x === "string") : [];
      const blocks: ContentBlock[] = [];
      if (text.trim()) blocks.push({ type: "text", text });
      for (const attId of attachmentIds) {
        const att = this.db.get<any>("SELECT * FROM chat_attachments WHERE id = ? AND session_id = ? AND user_id = ?", attId, session.id, user.id);
        if (!att) throw new HttpError(400, "UNKNOWN_ATTACHMENT", `Attachment not found: ${attId}`);
        if (!blocks.some((b) => b.type === "file" && b.id === attId)) {
          blocks.push({ type: "file", id: String(att.id), name: String(att.name), mime: String(att.mime), size: Number(att.size), path: String(att.path) });
        }
      }
      const contextFiles: string[] = Array.isArray(body.contextFiles)
        ? body.contextFiles.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 30)
        : [];
      for (const rel of contextFiles) {
        let info: { path: string; name: string; mime: string; size: number };
        try {
          info = await this.files.workspaceFileInfo(user.id, rel);
        } catch {
          throw new HttpError(400, "INVALID_CONTEXT_FILE", `工作区文件不存在或不可用：${rel}`);
        }
        const id = `ws:${info.path}`;
        if (!blocks.some((b) => b.type === "file" && b.id === id)) {
          blocks.push({ type: "file", id, name: info.name, mime: info.mime, size: info.size, path: info.path });
        }
      }
      if (!blocks.length) throw new HttpError(400, "VALIDATION_ERROR", "content, attachmentIds or contextFiles is required");
      const agent = this.agents.getAgent(session.agentId);
      if (!agent || !agent.enabled) throw new HttpError(404, "AGENT_NOT_FOUND", "Session agent not found or disabled");
      if (!this.rbac.canUseAgent(user, session.agentId)) throw new HttpError(403, "AGENT_FORBIDDEN", "You are not authorized to use this agent");

      const msgId = newId("msg");
      const now = nowIso();
      const activeRun = this.activeRuns.get(session.id) || null;
      const queued = !!activeRun;
      this.db.transaction(() => {
        this.db.run(
          "INSERT INTO chat_messages (id, session_id, user_id, role, content_json, status, agent_id, created_at) VALUES (?, ?, ?, 'user', ?, ?, ?, ?)",
          msgId, session.id, user.id, JSON.stringify(blocks), queued ? "queued" : "sent", session.agentId, now,
        );
        for (const b of blocks) {
          if (b.type === "file") this.db.run("UPDATE chat_attachments SET message_id = ? WHERE id = ?", msgId, b.id);
        }
        const existing = this.db.get<any>("SELECT COUNT(*) AS c FROM chat_messages WHERE session_id = ? AND role = 'user'", session.id);
        const titleRow = this.db.get<any>("SELECT title FROM chat_sessions WHERE id = ?", session.id);
        if (Number(existing?.c || 0) <= 1 && (!titleRow?.title || titleRow.title === "新会话")) {
          const t = text.trim().replace(/\s+/g, " ").slice(0, 40) || "新会话";
          this.db.run("UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?", t, now, session.id);
        } else {
          this.db.run("UPDATE chat_sessions SET updated_at = ? WHERE id = ?", now, session.id);
        }
      });
      const message = rowToMessage(this.db.get<any>("SELECT * FROM chat_messages WHERE id = ?", msgId));
      if (activeRun?.live && !activeRun.controller.signal.aborted && activeRun.agentId===session.agentId && activeRun.live.offer(user.id,async()=>{
        for (const b of blocks) if (b.type==='file') await this.files.stageLiveFile(user.id,session.id,b.path);
        const [prompt,images]=await Promise.all([this.buildPrompt(user.id,blocks),this.collectImages(user.id,blocks).catch(()=>[])]);
        this.db.run("UPDATE chat_messages SET status='sent',run_id=? WHERE id=?",activeRun.runId,msgId);
        return {text:prompt,images};
      })) {
        const sent={...message,status:'sent',runId:activeRun.runId};
        this.emitEvent(session.id,activeRun.runId,'queued',{message:sent,steered:true});
        rc.sendJson(202,{message:sent,queued:false,steered:true,runId:activeRun.runId});
        return;
      }
      if (queued) {
        // Append to the running task: let the current task finish (previous reply is kept), then
        // immediately run the appended message with the completed conversation as context.
        this.emitEvent(session.id, activeRun?.runId || "queue", "queued", { message });
        rc.sendJson(202, { message, queued: true, steered: false });
        return;
      }
      const runId = newId("run");
      const controller = new AbortController();
      this.activeRuns.set(session.id, { runId, controller, messageId: "", agentId: session.agentId, seq: 0 });
      void this.executeRun(session.id, user, session.agentId, msgId, runId, controller);
      rc.sendJson(201, { message, queued: false, runId });
    });

    http.get("/api/v1/chat/sessions/:id/events", async (rc) => {
      const user = await this.requireUser(rc);
      const session = this.getSessionForUser(rc.params.id, user.id);
      const res = rc.res;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.write("retry: 2000\n\n");
      const sinceRaw = Number(rc.query.get("since") || rc.req.headers["last-event-id"] || 0);
      const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
      if (since > 0) {
        const past = this.db.all<any>("SELECT id, type, payload_json FROM chat_events WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT 2000", session.id, since);
        for (const row of past) {
          try {
            res.write(`id: ${row.id}\ndata: ${JSON.stringify({ type: row.type, ...JSON.parse(row.payload_json) })}\n\n`);
          } catch {
            /* ignore */
          }
        }
      }
      res.write(`data: ${JSON.stringify({ type: "hello", sessionId: session.id, running: this.activeRuns.has(session.id) })}\n\n`);
      let set = this.subscribers.get(session.id);
      if (!set) {
        set = new Set();
        this.subscribers.set(session.id, set);
      }
      set.add(res);
      const heartbeat = setInterval(() => {
        try {
          res.write(`: ping ${Date.now()}\n\n`);
        } catch {
          /* ignore */
        }
      }, 15000);
      if (heartbeat.unref) heartbeat.unref();
      const cleanup = () => {
        clearInterval(heartbeat);
        const s = this.subscribers.get(session.id);
        if (s) {
          s.delete(res);
          if (!s.size) this.subscribers.delete(session.id);
        }
      };
      rc.req.on("close", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);
    });
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private get files(): FilesService {
    return (this.ctx as any).files as FilesService;
  }
  private get agents(): AgentsService {
    return (this.ctx as any).agents as AgentsService;
  }
  private get rbac(): RbacLike {
    return (this.ctx as any).rbac as RbacLike;
  }
  private get providers(): ProvidersLike | null {
    const p = (this.ctx as any).providers;
    return p ? p as ProvidersLike : null;
  }
  private resolveSuggestionLlm(user: UserPublic, agent: AgentDefinition | null): { baseUrl: string; apiKey: string; model: string } | null {
    const providers = this.providers;
    if (!providers) return null;
    const cfg = (agent?.config || {}) as Record<string, unknown>;
    let providerId = typeof cfg.llmProviderId === "string" ? cfg.llmProviderId.trim() : "";
    let model = typeof cfg.llmModel === "string" ? cfg.llmModel.trim() : "";
    const settings = agent && typeof (this.agents as any).getUserAgentSettings === "function"
      ? (this.agents as any).getUserAgentSettings(user.id, agent.id)
      : null;
    if (settings?.llmProviderId && settings?.llmModel) {
      providerId = String(settings.llmProviderId).trim();
      model = String(settings.llmModel).trim();
    }
    const accessible = (p: { scope: string; ownerUserId: string | null; enabled: boolean } | null) =>
      !!p && p.enabled !== false && (user.role === "superadmin" || p.scope === "system" || p.scope === "admin" || p.ownerUserId === user.id);
    const tryProvider = (id: string, override: string) => {
      if (!id) return null;
      const provider = providers.getProviderById(id);
      if (!accessible(provider)) return null;
      const resolved = providers.resolveRunConfig(id, override);
      if (!resolved || !resolved.baseUrl || !resolved.model || (override&&resolved.model!==override)) return null;
      return { baseUrl: resolved.baseUrl, apiKey: resolved.apiKey, model: resolved.model };
    };
    const preferred = tryProvider(providerId, model);
    if (providerId) return preferred;
    const inlineBase = typeof cfg.baseUrl === "string" ? cfg.baseUrl.trim() : "";
    const inlineModel = typeof cfg.model === "string" ? cfg.model.trim() : "";
    if (inlineBase && inlineModel) {
      return { baseUrl: inlineBase, apiKey: typeof cfg.apiKey === "string" ? cfg.apiKey : "", model: inlineModel };
    }
    return null;
  }

  private async askLlmForSuggestions(user: UserPublic, agent: AgentDefinition | null, contextText: string): Promise<string[] | null> {
    const llm = this.resolveSuggestionLlm(user, agent);
    if (!llm) return null;
    const url = llm.baseUrl.endsWith("/chat/completions") ? llm.baseUrl : `${llm.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const systemPrompt = "你是对话助手。根据下面的对话上下文，用对话所使用的语言，提出 5 条用户接下来最可能输入的简短问题或指令（每条不超过 40 字），不要编号。只返回 JSON 字符串数组，例如 [\"...\", \"...\", \"...\"]。";
    const userPrompt = contextText
      ? `对话上下文：\n${contextText}\n\n请输出 5 条可能的后续提问的 JSON 数组。`
      : `当前还没有对话。智能体名称：${agent?.name || "智能体"}；简介：${agent?.description || "无"}。请提出 5 条用户可以先问的简短问题/指令的 JSON 数组。`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(llm.apiKey ? { authorization: `Bearer ${llm.apiKey}` } : {}) },
        body: JSON.stringify({
          model: llm.model,
          stream: false,
          temperature: 0.3,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(12000),
      });
      const text = await res.text();
      if (!res.ok) return null;
      const content = extractChatContent(text);
      const list = parseSuggestionList(content);
      return list.length ? list : null;
    } catch {
      return null;
    }
  }

  private fallbackSuggestions(agent: AgentDefinition | null, recent: Array<{ role: string; text: string }>): string[] {
    if (!recent.length) return ["你能做什么？", "请介绍你的能力", "我有个问题想咨询", "你能帮我处理哪些任务？", "先给我一个使用示例"];
    const last = [...recent].reverse().find((m) => m.role === "assistant")?.text || recent[recent.length - 1].text;
    if (/```|代码|函数|脚本|接口|class |function |code/i.test(last)) return ["解释一下这段代码", "能给出完整可运行的示例吗？", "还有哪些需要注意的地方？", "请逐行解释关键逻辑", "能帮我优化这段代码吗？"];
    if (/错误|失败|报错|异常|error|exception|failed/i.test(last)) return ["如何修复这个问题？", "请给出具体排查步骤", "能提供一个修复示例吗？", "这个错误可能由什么引起？", "如何避免再次出现？"];
    if (/步骤|首先|接下来|1[.、)]/.test(last)) return ["请详细展开第一步", "能举一个实际例子吗？", "下一步应该怎么做？", "有哪些常见坑需要注意？", "请给出完整操作命令"];
    return ["请继续展开说明", "能给出具体步骤或示例吗？", "还有哪些注意事项？", "能再详细解释一下吗？", "请给出一个实际例子"];
  }

  private async generateSuggestions(user: UserPublic, session: any): Promise<{ suggestions: string[]; source: "llm" | "fallback" }> {
    const agent = this.agents.getAgent(session.agentId) || null;
    const rows = this.db.all<any>(
      "SELECT role, content_json FROM chat_messages WHERE session_id = ? AND active = 1 AND ((role = 'user' AND status IN ('sent','done','error','aborted')) OR (role = 'assistant' AND status IN ('done','error','aborted'))) ORDER BY created_at DESC, rowid DESC LIMIT 8",
      session.id,
    ).reverse();
    const recent = rows.slice(-8).map((r) => {
      const text = parseBlocks(r.content_json)
        .map((b) => {
          if (b.type === "text") return b.text || "";
          if (b.type === "file") return `[文件: ${b.name || b.path || b.id}]`;
          return "";
        })
        .filter(Boolean)
        .join("\n")
        .trim();
      return { role: String(r.role), text: text.slice(0, 1200) };
    }).filter((m) => m.text);
    const contextText = recent.map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.text}`).join("\n");
    const llm = await this.askLlmForSuggestions(user, agent, contextText);
    if (llm && llm.length) return { suggestions: llm, source: "llm" };
    return { suggestions: this.fallbackSuggestions(agent, recent), source: "fallback" };
  }

  private async requireUser(rc: RouteContext): Promise<UserPublic> {
    return await ((this.ctx as any).auth as AuthLike).requireUser(rc);
  }

  getSessionForUser(id: string, userId: string): any {
    const row = this.db.get<any>(
      "SELECT s.*, a.name AS agent_name FROM chat_sessions s LEFT JOIN agents a ON a.id = s.agent_id WHERE s.id = ? AND s.user_id = ?",
      id, userId,
    );
    if (!row) throw new HttpError(404, "SESSION_NOT_FOUND", "Chat session not found");
    return { ...rowToSession(row), agentName: row.agent_name || row.agent_id, running: this.activeRuns.has(String(row.id)) };
  }

  /** Subscribe to all chat run events (including when no SSE client is attached). */
  onEvent(listener: (sessionId: string, runId: string, type: string, payload: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  hasActiveRun(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }

  listMessages(sessionId: string, userId: string): any[] {
    this.getSessionForUser(sessionId, userId);
    return this.db.all<any>("SELECT * FROM chat_messages WHERE session_id = ? AND active = 1 ORDER BY created_at ASC, rowid ASC", sessionId).map(rowToMessage);
  }

  private emitEvent(sessionId: string, runId: string, type: string, payload: Record<string, unknown>): void {
    const now = nowIso();
    const active = this.activeRuns.get(sessionId);
    const seq = active && active.runId === runId ? ++active.seq : 0;
    let eventId = 0;
    try {
      const result = this.db.run(
        "INSERT INTO chat_events (session_id, run_id, seq, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        sessionId, runId, seq, type, JSON.stringify(payload), now,
      );
      eventId = result.lastInsertRowid;
    } catch {
      /* ignore event log failure */
    }
    for (const listener of this.eventListeners) {
      try { listener(sessionId, runId, type, payload); } catch { /* ignore */ }
    }
    const set = this.subscribers.get(sessionId);
    if (!set || !set.size) return;
    const frame = `${eventId ? `id: ${eventId}\n` : ""}data: ${JSON.stringify({ type, ...payload })}\n\n`;
    for (const res of set) {
      try {
        res.write(frame);
      } catch {
        /* ignore */
      }
    }
  }

  abortRun(sessionId: string): boolean {
    const run = this.activeRuns.get(sessionId);
    if (!run) return false;
    try {
      run.controller.abort();
    } catch {
      /* ignore */
    }
    return true;
  }

  /** Internal entry used by the realtime plugin: append a user turn and start the normal agent run. */
  sendRealtimeMessage(user: UserPublic, sessionId: string, content: string, options: { displayText?: string; agentPrompt?: string } = {}): { message: any; runId: string } {
    const session = this.getSessionForUser(sessionId, user.id);
    const previous = this.activeRuns.get(sessionId);
    if (previous) {
      // Realtime barge-in: abort the previous reply immediately and supersede its run slot so the new turn
      // can start without waiting for a slow/stuck agent process to finish winding down.
      try { previous.controller.abort(); } catch { /* ignore */ }
    }
    const text = String(content || "").trim();
    if (!text) throw new HttpError(400, "VALIDATION_ERROR", "content is required");
    const displayText = String(options.displayText || text).trim() || text;
    const agent = this.agents.getAgent(session.agentId);
    if (!agent || !agent.enabled) throw new HttpError(404, "AGENT_NOT_FOUND", "Session agent not found or disabled");
    if (!this.rbac.canUseAgent(user, session.agentId)) throw new HttpError(403, "AGENT_FORBIDDEN", "You are not authorized to use this agent");
    const msgId = newId("msg");
    const now = nowIso();
    const blocks: ContentBlock[] = [{ type: "text", text: displayText }];
    if (options.agentPrompt !== undefined) this.promptOverrides.set(msgId, options.agentPrompt);
    this.db.transaction(() => {
      this.db.run(
        "INSERT INTO chat_messages (id, session_id, user_id, role, content_json, status, agent_id, created_at) VALUES (?, ?, ?, 'user', ?, 'sent', ?, ?)",
        msgId, session.id, user.id, JSON.stringify(blocks), session.agentId, now,
      );
      const existing = this.db.get<any>("SELECT COUNT(*) AS c FROM chat_messages WHERE session_id = ? AND role = 'user'", session.id);
      const titleRow = this.db.get<any>("SELECT title FROM chat_sessions WHERE id = ?", session.id);
      if (Number(existing?.c || 0) <= 1 && (!titleRow?.title || titleRow.title === "新会话")) {
        const t = displayText.replace(/\s+/g, " ").slice(0, 40) || "新会话";
        this.db.run("UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?", t, now, session.id);
      } else {
        this.db.run("UPDATE chat_sessions SET updated_at = ? WHERE id = ?", now, session.id);
      }
    });
    const message = rowToMessage(this.db.get<any>("SELECT * FROM chat_messages WHERE id = ?", msgId));
    const runId = newId("run");
    const controller = new AbortController();
    this.activeRuns.set(session.id, { runId, controller, messageId: "", agentId: session.agentId, seq: 0 });
    void this.executeRun(session.id, user, session.agentId, msgId, runId, controller);
    return { message, runId };
  }

  private async buildPrompt(userId: string, blocks: ContentBlock[]): Promise<string> {
    const text = blocks.filter((b) => b.type === "text").map((b) => (b as any).text).join("\n").trim();
    const files = blocks.filter((b) => b.type === "file") as Array<Extract<ContentBlock, { type: "file" }>>;
    if (!files.length) return text;
    const lines: string[] = [];
    let budget = 16000;
    for (const f of files) {
      if (String(f.id || "").startsWith("ws:")) {
        lines.push(`- 工作区文件 ${f.path} (${f.mime}, ${f.size} bytes)：${f.name}`);
        if (budget <= 0) continue;
        try {
          const content = await this.files.readContextText(userId, f.path, Math.min(8000, budget));
          if (content) {
            lines.push(`<file path="${f.path}">\n${content}\n</file>`);
            budget -= content.length;
          } else lines.push(`（该文件为二进制或过大，未内联内容，可读取工作区路径 ${f.path}）`);
        } catch { /* ignore unreadable context file */ }
      } else {
        lines.push(`- ${f.path} (${f.mime}, ${f.size} bytes) 用户上传的附件：${f.name}`);
      }
    }
    return `${text ? text + "\n\n" : ""}[附件与工作区文件]\n${lines.join("\n")}`;
  }

  /** Collect vision-ready images (data URLs) from file blocks of the triggering message. */
  private async collectImages(userId: string, blocks: ContentBlock[]): Promise<string[]> {
    const images: string[] = [];
    for (const b of blocks) {
      if (b.type !== "file" || images.length >= 4) continue;
      const mime = String((b as any).mime || "").toLowerCase();
      const rel = String((b as any).path || "");
      const isImageMime = mime.startsWith("image/");
      const isImageExt = /\.(png|jpe?g|gif|webp|bmp)$/i.test(rel);
      if (!isImageMime && !isImageExt) continue;
      try {
        const abs = await this.files.resolveSafe(userId, rel);
        const st = await stat(abs).catch(() => null);
        if (!st || st.size <= 0 || st.size > 10 * 1024 * 1024) continue;
        const buf = await readFile(abs);
        const finalMime = isImageMime ? mime : mimeFor(rel) || "image/png";
        images.push(`data:${finalMime};base64,${buf.toString("base64")}`);
      } catch { /* unreadable image: skip */ }
    }
    return images;
  }

  private buildHistory(sessionId: string, excludeMessageId: string, liOwner?:string,agentId='li'): AgentHistoryMessage[] {
    // Only load the most recent messages (DESC) and cap the total context budget; older turns are
    // intentionally dropped so long chats don't inflate the prompt and slow down first-token latency.
    const rows = this.db.all<any>(
      "SELECT * FROM chat_messages WHERE session_id = ? AND id != ? AND active = 1 AND ((role = 'user' AND status IN ('sent','done','error','aborted')) OR (role = 'assistant' AND status IN ('done','error','aborted'))) ORDER BY created_at DESC, rowid DESC LIMIT 40",
      sessionId, excludeMessageId,
    );
    const out: AgentHistoryMessage[] = [];
    // A streaming assistant row was created before its follow-up user rows.
    for (const row of rows.filter(r=>r.role==='assistant' && r.run_id)) {
      const first=rows.findIndex(r=>r.role==='user' && r.run_id===row.run_id);
      if (first>=0 && first<rows.indexOf(row)) { rows.splice(rows.indexOf(row),1); rows.splice(first,0,row); }
    }
    let budget = 16000;
    for (const r of rows) {
      if (out.length >= 24 || budget <= 0) break;
      if (r.role !== "user" && r.role !== "assistant") continue;
      // Keep conversational text and file references; omit hidden thinking/tool payloads.
      const blocks=parseBlocks(r.content_json);
      let text = blocks
        .map((b) => {
          if (b.type === "text") return b.text || "";
          if (b.type === "file") return String(b.id || "").startsWith("ws:") ? `[工作区文件: ${b.path}]` : `[附件: ${b.name}]`;
          return "";
        })
        .filter(Boolean)
        .join("\n")
        .trim();
      if (!text) continue;
      const limit = Math.min(4000, budget);
      if (text.length > limit) text = `${text.slice(0, limit)}…`;
      budget -= text.length;
      const turn:AgentHistoryMessage={role:r.role,content:text};
      if(liOwner&&r.user_id===liOwner&&r.agent_id===agentId&&r.role==='assistant'&&r.status==='done'&&!out.length){
        const files=blocks.flatMap(b=>b.type==='file'&&b.id?.startsWith('ws:')&&b.path&&/^[-\w.\u4e00-\u9fff]{1,96}$/.test(b.path)?[b.path]:[]);
        if(files.length&&files.length<=16){
          const checked=new Set<string>(),sources=new Map<string,string>(),used=new Map<string,string>(),digests:Record<string,string>={};
          let raster:{path:string;output:string;labels:boolean;color:string;digest?:string}|undefined;
          for(const b of blocks){
            if(b.type!=='toolCall'||!isRecord(b.args))continue;
            const {path,content,outputs}=b.args;
            if(typeof path==='string'&&files.includes(path)&&['write_file','edit_file'].includes(b.name)){
              sources.delete(path);checked.delete(path);used.delete(path);
              if(!b.isError&&b.name==='write_file'&&typeof content==='string'&&content.length<=128000)sources.set(path,createHash('sha256').update(content).digest('hex'));
            }
            if(b.name==='run_command'&&Array.isArray(outputs))for(const p of outputs){
              if(typeof p!=='string'||!files.includes(p))continue;
              sources.delete(p);checked.delete(p);delete digests[p];
              if(raster?.output===p)raster=undefined;
              const checkedPair=b.isError===true&&outputs.length===2&&p.endsWith('.png')&&outputs.includes(p.slice(0,-4)+'.gpkg')&&b.output?.includes('[未做结构检查] '+p.slice(0,-4)+'.gpkg ')&&blocks.slice(blocks.indexOf(b)+1).some(v=>v.type==='toolCall'&&v.name==='verify_artifact'&&v.isError===false&&isRecord(v.args)&&v.args.path===p&&v.output?.startsWith('png '));
              if((b.isError===false||checkedPair)&&b.output?.includes('[结构校验通过] '+p+' ')){
                checked.add(p);
                const hash=b.output.match(/\nPNG_SHA256 ([a-f0-9]{64})$/)?.[1];
                if(hash&&outputs.length===1&&/^[a-z0-9_-]+\.png$/i.test(p))digests[p]=hash;
                const cmd=b.args.command;
                if(typeof cmd==='string'&&!/[;&|<>\n\r]/.test(cmd)){
                  const dem=cmd.match(/gis_job\.py" ([-\w]+\.tiff?) ([-\w]+\.png)(?: (#[a-f0-9]{6}))?(?: [\d.]+)?( --labels)?$/i);
                  if(dem&&dem[2]===p&&/^DEM range .* interval [\d.]+ contours [1-9]\d*/m.test(b.output))raster={path:dem[1],output:p,labels:!!dem[4],color:dem[3]||'#2266aa',digest:b.output.match(/\nRASTER_SHA256 ([a-f0-9]{64})\r?\nPNG_SHA256 /)?.[1]};
                  const tokens=cmd.split(/\s+/).map(t=>t.replace(/^"|"$/g,''));
                  for(const path of sources.keys()){
                    const script=/^sine_[a-f0-9]{16}\.m$/.test(path)&&p===path.slice(0,-2)+'.png'&&cmd.endsWith(` -batch "run('${path}')"`);
                    if(script||tokens.includes(path)&&tokens.includes(p))used.set(path,p);
                  }
                }
              }
            }
          }
          // Older tool events predate inline PNG receipts. Only accept the same owner's
          // next pre-run snapshot in this session, with a matching file size and verifier.
          if(checked.size===1&&!Object.keys(digests).length&&r.id&&r.created_at){
            const [path]=checked;
            const file=blocks.find(b=>b.type==='file'&&b.path===path);
            if(file?.type==='file'&&/^[a-z0-9_-]+\.png$/i.test(path)&&blocks.some(b=>b.type==='toolCall'&&b.isError===false&&isRecord(b.args)&&(
              b.name==='verify_artifact'&&b.args.path===path&&b.output?.startsWith('png '+file.size+' ')||
              b.name==='run_command'&&Array.isArray(b.args.outputs)&&b.args.outputs.includes(path)&&b.output?.includes('[结构校验通过] '+path+' png '+file.size+' ')))){
              try{
                const row=this.db.get<{hash:string}>(`SELECT f.hash FROM chat_messages n JOIN workspace_snapshots s ON s.id=n.snapshot_id AND s.user_id=n.user_id
                  JOIN workspace_snapshot_files f ON f.snapshot_id=s.id AND f.path=? AND f.size=?
                  WHERE n.rowid=(SELECT min(rowid) FROM chat_messages WHERE session_id=? AND role='assistant' AND rowid>(SELECT rowid FROM chat_messages WHERE id=?))
                    AND n.user_id=? AND n.agent_id=? AND n.active=1 AND n.status IN ('done','error') AND s.label='before '||n.id
                    AND (julianday(s.created_at)-julianday((SELECT created_at FROM chat_events WHERE session_id=? AND run_id=? AND type='run_end' LIMIT 1)))*86400 BETWEEN 0 AND 600`,path,file.size,sessionId,r.id,liOwner,agentId,sessionId,r.run_id);
                if(row&&/^[a-f0-9]{64}$/.test(row.hash))digests[path]=row.hash;
              }catch{/* Optional legacy snapshot. Never guess a missing hash. */}
            }
          }
          turn.turnFiles={files,checked:[...checked],...(raster?{raster}:{}),...(Object.keys(digests).length?{digests}:{}),sources:[...sources].map(([path,digest])=>({path,digest,usedFor:used.get(path)}))};
        }
      }
      out.push(turn);
    }
    return out.reverse();
  }

  private async executeRun(sessionId: string, user: UserPublic, agentId: string, userMessageId: string, runId: string, controller: AbortController): Promise<void> {
    const entry=this.activeRuns.get(sessionId);
    const live=agentId==='li' && entry?.runId===runId ? entry.live=new LiveInput(user.id) : undefined;
    const assistantId = newId("msg");
    const now = nowIso();
    let deltaFinished = false;
    let flushTimer: NodeJS.Timeout | null = null;
    let pendingText = "";
    let pendingThinking = "";
    let lastFlushAt = Date.now();
    const flushDeltas = () => {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (deltaFinished) return;
      if (pendingThinking) {
        const delta = pendingThinking;
        pendingThinking = "";
        this.emitEvent(sessionId, runId, "thinking_delta", { messageId: assistantId, delta });
      }
      if (pendingText) {
        const delta = pendingText;
        pendingText = "";
        this.emitEvent(sessionId, runId, "text_delta", { messageId: assistantId, delta });
      }
      lastFlushAt = Date.now();
    };
    const scheduleFlush = () => {
      if (flushTimer || deltaFinished) return;
      const delay = Math.max(0, 50 - (Date.now() - lastFlushAt));
      flushTimer = setTimeout(() => { flushTimer = null; flushDeltas(); }, delay);
      if (flushTimer.unref) flushTimer.unref();
    };
    const emitNonDelta = (type: string, payload: Record<string, unknown>) => {
      flushDeltas();
      this.emitEvent(sessionId, runId, type, payload);
    };
    try {
      const sessionRow = this.db.get<any>("SELECT * FROM chat_sessions WHERE id = ? AND user_id = ?", sessionId, user.id);
      if (!sessionRow) throw new Error("Session not found");
      const agent = this.agents.getAgent(agentId);
      if (!agent || !agent.enabled) throw new Error("Agent not found or disabled");
      if (!this.rbac.canUseAgent(user, agentId)) throw new Error("Agent is not authorized for this user");
      const userMsg = this.db.get<any>("SELECT * FROM chat_messages WHERE id = ?", userMessageId);
      const blocks = parseBlocks(userMsg?.content_json);
      const history = this.buildHistory(sessionId, userMessageId,user.id,agentId);
      const stateRow = this.db.get<any>("SELECT native_session_id FROM chat_agent_state WHERE session_id = ? AND agent_id = ?", sessionId, agentId);
      let nativeSessionId = stateRow?.native_session_id ?? null;

      this.db.run(
        "INSERT INTO chat_messages (id, session_id, user_id, role, content_json, status, agent_id, run_id, created_at) VALUES (?, ?, ?, 'assistant', '[]', 'streaming', ?, ?, ?)",
        assistantId, sessionId, user.id, agentId, runId, now,
      );
      this.db.run("UPDATE chat_messages SET status = 'sent' WHERE id = ? AND status = 'queued'", userMessageId);
      const promptPromise = this.buildPrompt(user.id, blocks);
      this.emitEvent(sessionId, runId, "run_start", { runId, sessionId, userMessageId, assistantMessageId: assistantId, agentId });

      let snapshotId: string | null = null;
      let thinking = "";
      let text = "";
      const tools = new Map<string, { id: string; name: string; args: unknown; output?: string; isError?: boolean }>();
      const onEvent = (ev: AgentStreamEvent) => {
        if (ev.type === "session") {
          this.db.run(
            "INSERT INTO chat_agent_state (session_id, agent_id, native_session_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, agent_id) DO UPDATE SET native_session_id = excluded.native_session_id, updated_at = excluded.updated_at",
            sessionId, agentId, ev.nativeSessionId, nowIso(),
          );
          emitNonDelta("session", { messageId: assistantId, nativeSessionId: ev.nativeSessionId });
        } else if (ev.type === "thinking_delta") {
          thinking += ev.delta;
          pendingThinking += ev.delta;
          if (pendingThinking.length >= 256) flushDeltas(); else scheduleFlush();
        } else if (ev.type === "text_delta") {
          text += ev.delta;
          pendingText += ev.delta;
          if (pendingText.length >= 256) flushDeltas(); else scheduleFlush();
        } else if (ev.type === "tool_start") {
          tools.set(ev.id, { id: ev.id, name: ev.name, args: ev.args });
          emitNonDelta("tool_start", { messageId: assistantId, id: ev.id, name: ev.name, args: ev.args });
        } else if (ev.type === "tool_end") {
          const t = tools.get(ev.id) || { id: ev.id, name: ev.name, args: {} };
          t.output = ev.output;
          t.isError = ev.isError;
          tools.set(ev.id, t);
          emitNonDelta("tool_end", { messageId: assistantId, id: ev.id, name: t.name || ev.name, output: ev.output, isError: ev.isError });
        }
      };

      const senderBlocks = parseBlocks(
        this.db.get<any>("SELECT content_json FROM chat_messages WHERE id = ?", userMessageId)?.content_json,
      );
      const syncFiles = senderBlocks
        .filter((b): b is Extract<ContentBlock, { type: "file" }> => b.type === "file" && typeof b.path === "string" && !!b.path)
        .map((b) => b.path);

      const runInSessionWorkspace = async () => {
        const prep = await this.files.withWorkspaceLock(user.id, async () => {
          const ws = await this.files.ensureSessionWorkspace(user.id, sessionId);
          if (ws.created && nativeSessionId) {
            nativeSessionId = null;
            this.db.run("DELETE FROM chat_agent_state WHERE session_id = ? AND agent_id = ?", sessionId, agentId);
          }
          const baseline = await this.files.scanWorkspaceStateByRoot(ws.root);
          return { root: ws.root, baseline };
        }, controller.signal);

        let prompt = await promptPromise;
        const override = this.promptOverrides.get(userMessageId);
        if (override !== undefined) {
          this.promptOverrides.delete(userMessageId);
          prompt = override;
        }
        // The agent works in an isolated session workspace and only merges into the owner workspace
        // after it finishes, so the pre-run snapshot can run concurrently with the agent instead of
        // blocking first-token latency.
        const snapshotPromise = this.files.withWorkspaceLock(user.id, () => this.files.createSnapshot(user.id, `before ${assistantId}`))
          .then((snap) => {
            snapshotId = snap.id;
            this.db.run("UPDATE chat_messages SET snapshot_id = ? WHERE id = ?", snapshotId, assistantId);
            return snapshotId;
          })
          .catch(() => null);

        const images = await this.collectImages(user.id, blocks).catch(() => [] as string[]);
        if (live) live.resetDraft=(text,thinking)=>{
          pendingText=pendingThinking='';
          this.emitEvent(sessionId,runId,'draft_reset',{messageId:assistantId,text,thinking});
        };
        const result = await this.agents.run(agent, {
          reviewMessageId:assistantId,
          prompt,
          audience:"direct",live,
          cwd: prep.root,
          userId: user.id,
          nativeSessionId,
          history,
          images,
          syncFiles,
          signal: controller.signal,
          onEvent,
          workspaceId: sessionId,
        });
        live?.close();
        await snapshotPromise;

        if (result.nativeSessionId) {
          this.db.run(
            "INSERT INTO chat_agent_state (session_id, agent_id, native_session_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, agent_id) DO UPDATE SET native_session_id = excluded.native_session_id, updated_at = excluded.updated_at",
            sessionId, agentId, result.nativeSessionId, nowIso(),
          );
        }
        const generated: ContentBlock[] = [];
        try {
          await this.files.withWorkspaceLock(user.id, async () => {
            const merge = await this.files.mergeSessionWorkspace(user.id, sessionId, prep.baseline);
            for (const rel of merge.changed) {
              try {
                const info = await this.files.workspaceFileInfo(user.id, rel);
                generated.push({ type: "file", id: `ws:${info.path}`, name: info.name, mime: info.mime, size: info.size, path: info.path });
              } catch { /* file vanished */ }
            }
          });
        } catch { /* ignore generated file merge errors */ }
        return { result, generated };
      };

      const { result, generated } = await runInSessionWorkspace();
      const content: ContentBlock[] = [];
      if (result.thinking) content.push({ type: "thinking", thinking: result.thinking });
      if (result.text) content.push({ type: "text", text: result.text });
      content.push(...generated);
      for (const t of tools.values()) content.push({ type: "toolCall", id: t.id, name: t.name, args: t.args, output: t.output, isError: t.isError });
      const status = result.stopReason === "stop" ? "done" : result.stopReason === "aborted" ? "aborted" : "error";
      const error = result.stopReason === "error" ? result.error || "智能体执行失败" : null;
      this.db.run(
        "UPDATE chat_messages SET content_json = ?, status = ?, error = ?, native_session_id = ?, snapshot_id = COALESCE(snapshot_id, ?) WHERE id = ?",
        JSON.stringify(content), status, error, result.nativeSessionId || nativeSessionId || null, snapshotId, assistantId,
      );
      this.db.run("UPDATE chat_sessions SET updated_at = ? WHERE id = ?", nowIso(), sessionId);
      const finalMessage = rowToMessage(this.db.get<any>("SELECT * FROM chat_messages WHERE id = ?", assistantId));
      flushDeltas();
      this.emitEvent(sessionId, runId, "message", { message: finalMessage });
      this.emitEvent(sessionId, runId, "run_end", { runId, messageId: assistantId, status, error });
    } catch (err) {
      flushDeltas();
      const message = String((err as Error)?.message || err);
      const existing = this.db.get<any>("SELECT id FROM chat_messages WHERE id = ?", assistantId);
      if (!existing) {
        try {
          this.db.run(
            "INSERT INTO chat_messages (id, session_id, user_id, role, content_json, status, error, agent_id, run_id, created_at) VALUES (?, ?, ?, 'assistant', '[]', 'error', ?, ?, ?, ?)",
            assistantId, sessionId, user.id, message, agentId, runId, nowIso(),
          );
        } catch {
          /* ignore */
        }
      } else {
        this.db.run("UPDATE chat_messages SET status = 'error', error = ? WHERE id = ?", message, assistantId);
      }
      try {
        const errorRow = this.db.get<any>("SELECT * FROM chat_messages WHERE id = ?", assistantId);
        if (errorRow) this.emitEvent(sessionId, runId, "message", { message: rowToMessage(errorRow) });
      } catch { /* ignore */ }
      this.emitEvent(sessionId, runId, "error", { messageId: assistantId, error: message });
      this.emitEvent(sessionId, runId, "run_end", { runId, messageId: assistantId, status: "error", error: message });
    } finally {
      deltaFinished = true;
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      pendingText = "";
      pendingThinking = "";
      this.promptOverrides.delete(userMessageId);
      const active = this.activeRuns.get(sessionId);
      if (active && active.runId === runId) this.activeRuns.delete(sessionId);
      this.maybeStartNextQueued(sessionId, user);
    }
  }

  private maybeStartNextQueued(sessionId: string, user: UserPublic): void {
    if (this.activeRuns.has(sessionId)) return;
    const next = this.db.get<any>(
      "SELECT * FROM chat_messages WHERE session_id = ? AND role = 'user' AND status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1",
      sessionId,
    );
    if (!next) return;
    const sessionRow = this.db.get<any>("SELECT * FROM chat_sessions WHERE id = ? AND user_id = ?", sessionId, user.id);
    if (!sessionRow) return;
    const runId = newId("run");
    const controller = new AbortController();
    this.activeRuns.set(sessionId, { runId, controller, messageId: "", agentId: String(sessionRow.agent_id), seq: 0 });
    void this.executeRun(sessionId, user, String(sessionRow.agent_id), String(next.id), runId, controller);
  }
}

export default ChatService;
