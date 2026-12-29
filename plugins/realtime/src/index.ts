import { createReadStream } from "node:fs";
import { Context, Service } from "@deepseek-ai/cordis";
import type { UserPublic } from "@nexus/contracts";
import {
  HttpError,
  acceptWebSocket,
  asString,
  isRecord,
  newId,
  nowIso,
  type HttpServer,
  type RouteContext,
  type UpgradeContext,
  type WebSocketConnection,
} from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";
import type { TtsService } from "@nexus/plugin-tts";
import type { ChatService } from "@nexus/plugin-chat";
import type { GroupChatService } from "@nexus/plugin-group-chat";
import type { AgentsService } from "@nexus/plugin-agents";
import type { FilesService } from "@nexus/plugin-files";

declare module "@deepseek-ai/cordis" {
  interface Context {
    realtime: RealtimeService;
  }
}

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
  authenticate(req: any): UserPublic | null;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}
interface RbacLike {
  canUseAgent(user: UserPublic, agentId: string): boolean;
}

interface CallRow {
  id: string;
  user_id: string;
  scope: "chat" | "group";
  target_id: string;
  agent_id: string;
  workspace_user_id: string;
  status: "active" | "ended";
  voice_provider: string;
  voice_id: string;
  camera_enabled: number;
  recording_enabled: number;
  started_at: string;
  ended_at: string | null;
  last_activity_at: string;
  end_reason: string;
  created_at: string;
  updated_at: string;
}

interface FrameData {
  buffer: Buffer;
  mime: string;
  at: number;
}

interface GroupReplyState {
  id: string;
  agentId: string;
  agentName: string;
  messageId: string;
  text: string;
  finalText: string;
  finalStatus: string;
  error: string;
  started: boolean;
  ended: boolean;
  toolSafe: boolean;
  toolSeen: boolean;
  speakAfterTool: boolean;
  sawTextAfterTool: boolean;
  preToolText: string;
  postToolText: string;
  speakBuffer: string;
  sawTextDelta: boolean;
  speechDone: boolean;
  order: number;
  chunkCount: number;
}

interface TurnState {
  call: CallRow;
  user: UserPublic;
  turnId: string;
  seq: number;
  phase: "starting" | "agent" | "aborting";
  runId: string;
  assistantText: string;
  finalText: string;
  finalStatus: string;
  error: string;
  userText: string;
  asrProvider: string;
  asrModel: string;
  visionText: string;
  framePath: string;
  speakBuffer: string;
  ttsQueue: Array<{ seq: number; text: string; agentId?: string; agentName?: string; replyId?: string }>;
  ttsBuffered: Map<number, { mime: string; buffer: Buffer; agentId?: string; agentName?: string; replyId?: string }>;
  ttsActive: number;
  ttsEmitSeq: number;
  ttsIdleWaiters: Array<() => void>;
  ttsEpoch: number;
  ttsAbort: AbortController;
  ttsSeq: number;
  toolSafeSpeech: boolean;
  toolSeen: boolean;
  speakAfterTool: boolean;
  sawTextAfterTool: boolean;
  preToolText: string;
  sawTextDelta: boolean;
  groupMode: "sequential" | "parallel";
  groupReplies: Map<string, GroupReplyState>;
  activeGroupReplyId: string;
  groupReplySeq: number;
  aborted: boolean;
  finished: boolean;
  resolveDone: () => void;
  donePromise: Promise<void>;
  startedAt: number;
}

interface LoggedConn {
  callId: string;
  userId: string;
  conn: WebSocketConnection;
}

function parseOpts(json: string | null | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const v = JSON.parse(json);
    return isRecord(v) ? v : {};
  } catch {
    return {};
  }
}

function blocksToText(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: any) => (b && typeof b === "object" && (b.type === "text" || typeof b.text === "string") ? String(b.text || "") : ""))
    .filter(Boolean)
    .join("\n");
}

function messageText(msg: any): string {
  if (!msg) return "";
  return blocksToText(msg.content);
}

function mimeExt(mime: string): string {
  const m = String(mime || "").toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("webp")) return "webp";
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  return "jpg";
}

async function readRaw(req: any, limit = 16 * 1024 * 1024): Promise<Buffer> {
  return await new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        rejectBody(new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!done) { done = true; resolveBody(Buffer.concat(chunks)); } });
    req.on("error", (err: any) => { if (!done) { done = true; rejectBody(err); } });
  });
}

function rejectUpgrade(socket: any, status: number, text: string): void {
  try {
    const body = JSON.stringify({ error: { code: status === 401 ? "UNAUTHENTICATED" : status === 403 ? "FORBIDDEN" : "UPGRADE_REJECTED", message: text } });
    socket.write(`HTTP/1.1 ${status} ${text}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

function findSpeakSplit(buf: string, firstChunk = true): number {
  // Always split at sentence punctuation for natural phrasing.
  for (let i = 0; i < buf.length; i++) {
    const ch = buf[i];
    if (i + 1 >= 2 && /[。！？!?；;\n]/.test(ch)) return i;
  }
  // First chunk starts early for low time-to-first-audio; later chunks accumulate longer clauses so
  // consecutive TTS pieces are long enough to play without gaps (fewer synthesis round-trips).
  const minComma = firstChunk ? 3 : 12;
  for (let i = 0; i < buf.length; i++) {
    if (i + 1 >= minComma && /[，,、]/.test(buf[i])) return i;
  }
  const threshold = firstChunk ? 24 : 48;
  if (buf.length >= threshold) {
    for (let i = Math.min(buf.length - 1, threshold + 48); i >= Math.floor(threshold / 2); i--) {
      if (/[，,、\s]/.test(buf[i])) return i;
    }
    return Math.min(buf.length - 1, threshold + 12);
  }
  return -1;
}

export class RealtimeService extends Service {
  static inject = ["db", "http", "auth", "rbac", "agents", "files", "tts", "chat", "groups", "audit"] as string[];
  private activeTurns = new Map<string, TurnState>();
  private abortedRuns = new Map<string, Set<string>>();
  private latestUtteranceSeq = new Map<string, number>();
  private conns = new Map<string, Set<LoggedConn>>();
  private httpSinks = new Map<string, Set<(event: Record<string, unknown>) => void>>();
  private latestFrames = new Map<string, FrameData>();
  private disposers: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(ctx: Context) {
    super(ctx, "realtime");
    const db = this.db;
    this.initTables();
    try {
      db.run("UPDATE realtime_calls SET status = 'ended', ended_at = ?, end_reason = 'gateway_restart', updated_at = ? WHERE status = 'active'", nowIso(), nowIso());
      db.run("UPDATE realtime_turns SET status = 'error', error = '网关重启导致通话中断', updated_at = ? WHERE status = 'streaming'", nowIso());
    } catch { /* ignore */ }

    this.disposers.push(this.chat.onEvent((sessionId, runId, type, payload) => {
      this.onAgentEvent("chat", sessionId, runId, type, payload);
    }));
    this.disposers.push(this.groups.onGroupEvent((groupId, type, payload) => {
      const rid = payload && typeof (payload as any).runId === "string" ? String((payload as any).runId) : "";
      this.onAgentEvent("group", groupId, rid, type, payload);
    }));
    try {
      (ctx as any).effect?.(() => () => this.dispose());
    } catch { /* ignore */ }

    this.timer = setInterval(() => { void this.checkTimeouts(); }, 15000);
    this.timer.unref?.();

    const http = ctx.http as HttpServer;
    this.registerRoutes(http);
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private get tts(): TtsService {
    return (this.ctx as any).tts as TtsService;
  }
  private get chat(): ChatService {
    return (this.ctx as any).chat as ChatService;
  }
  private get groups(): GroupChatService {
    return (this.ctx as any).groups as GroupChatService;
  }
  private get agents(): AgentsService {
    return (this.ctx as any).agents as AgentsService;
  }
  private get files(): FilesService {
    return (this.ctx as any).files as FilesService;
  }
  private get rbac(): RbacLike {
    return (this.ctx as any).rbac as RbacLike;
  }
  private get auth(): AuthLike {
    return (this.ctx as any).auth as AuthLike;
  }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }

  private initTables(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS realtime_calls (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        target_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        workspace_user_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        voice_provider TEXT NOT NULL DEFAULT '',
        voice_id TEXT NOT NULL DEFAULT '',
        camera_enabled INTEGER NOT NULL DEFAULT 0,
        recording_enabled INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        last_activity_at TEXT NOT NULL,
        end_reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_realtime_calls_status ON realtime_calls(status, scope, target_id)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_realtime_calls_user ON realtime_calls(user_id, status)");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS realtime_turns (
        id TEXT PRIMARY KEY,
        call_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        user_text TEXT NOT NULL DEFAULT '',
        assistant_text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'streaming',
        asr_provider TEXT NOT NULL DEFAULT '',
        asr_model TEXT NOT NULL DEFAULT '',
        frame_path TEXT NOT NULL DEFAULT '',
        vision_text TEXT NOT NULL DEFAULT '',
        replies_json TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    try { this.db.run("ALTER TABLE realtime_turns ADD COLUMN replies_json TEXT NOT NULL DEFAULT ''"); } catch { /* already exists */ }
    try { this.db.run("ALTER TABLE realtime_turns ADD COLUMN user_id TEXT NOT NULL DEFAULT ''"); } catch { /* already exists */ }
    try { this.db.run("ALTER TABLE realtime_turns ADD COLUMN user_name TEXT NOT NULL DEFAULT ''"); } catch { /* already exists */ }
    this.db.run("CREATE INDEX IF NOT EXISTS idx_realtime_turns_call ON realtime_turns(call_id, seq)");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS realtime_call_participants (
        call_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        status TEXT NOT NULL DEFAULT 'active',
        camera_enabled INTEGER NOT NULL DEFAULT 0,
        joined_at TEXT NOT NULL,
        left_at TEXT,
        last_seen_at TEXT NOT NULL,
        PRIMARY KEY (call_id, user_id)
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS realtime_recordings (
        id TEXT PRIMARY KEY,
        call_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        path TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_realtime_recordings_call ON realtime_recordings(call_id, created_at)");
  }

  private registerRoutes(http: HttpServer): void {
    http.post("/api/v1/realtime/calls", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const result = this.createCall(user, body);
      rc.sendJson(result.resumed ? 200 : 201, result);
    });

    http.get("/api/v1/realtime/calls/active", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const scope = String(rc.query.get("scope") || "").trim();
      const targetId = String(rc.query.get("targetId") || "").trim();
      let row: any = null;
      if ((scope === "chat" || scope === "group") && targetId) {
        row = this.db.get<any>("SELECT * FROM realtime_calls WHERE status = 'active' AND scope = ? AND target_id = ? LIMIT 1", scope, targetId);
      } else {
        row = this.db.get<any>("SELECT * FROM realtime_calls WHERE status = 'active' AND user_id = ? ORDER BY started_at DESC LIMIT 1", user.id);
      }
      if (!row) { rc.sendJson(200, { call: null }); return; }
      const owner = row.user_id === user.id;
      if (owner) {
        rc.sendJson(200, { call: { ...this.publicCall(row), isOwner: true, participants: this.participantList(row.id) } });
      } else if (row.scope === "group" && this.canAccessCall(user, row as CallRow)) {
        const ownerUser = this.db.get<any>("SELECT display_name, username FROM users WHERE id = ?", row.user_id);
        rc.sendJson(200, {
          call: {
            ...this.publicCall(row),
            isOwner: false,
            canJoin: true,
            userName: String(ownerUser?.display_name || ownerUser?.username || ""),
            participants: this.participantList(row.id),
          },
        });
      } else {
        const ownerUser = this.db.get<any>("SELECT display_name, username FROM users WHERE id = ?", row.user_id);
        rc.sendJson(200, {
          call: {
            id: row.id,
            scope: row.scope,
            targetId: row.target_id,
            agentId: row.agent_id,
            userId: row.user_id,
            userName: String(ownerUser?.display_name || ownerUser?.username || ""),
            startedAt: row.started_at,
            isOwner: false,
            status: row.status,
          },
        });
      }
    });

    http.get("/api/v1/realtime/invitations", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const calls = this.activeCallForUser(user.id) ? [] : this.db.all<any>(`
        SELECT c.id, c.target_id AS groupId, g.title, COALESCE(NULLIF(u.display_name,''),u.username) AS caller,
               c.recording_enabled AS recording, c.agent_id AS agentId
        FROM realtime_calls c JOIN group_sessions g ON g.id = c.target_id
        JOIN users u ON u.id = c.user_id
        JOIN group_members m ON m.group_id = g.id AND m.member_type = 'user' AND m.member_id = ?
        WHERE c.scope = 'group' AND c.status = 'active' AND c.user_id <> ?
        AND NOT EXISTS (SELECT 1 FROM realtime_call_participants p WHERE p.call_id = c.id AND p.user_id = ?)
        ORDER BY c.started_at DESC`, user.id, user.id, user.id);
      rc.sendJson(200, { calls });
    });

    http.get("/api/v1/realtime/calls/:id", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user);
      rc.sendJson(200, this.callDetail(call, user));
    });

    http.post("/api/v1/realtime/calls/:id/join", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user, true);
      const busy = this.activeCallForUser(user.id);
      if (busy && busy.id !== call.id) throw new HttpError(409, "USER_IN_CALL", "请先挂断当前通话");
      this.ensureParticipant(call, user);
      this.emitParticipants(call.id);
      rc.sendJson(200, this.callDetail(call, user));
    });

    http.post("/api/v1/realtime/calls/:id/leave", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user);
      if (call.scope === "group" && call.user_id !== user.id) {
        this.leaveParticipant(call, user.id);
        rc.sendJson(200, { ok: true, call: this.publicCall(call) });
      } else {
        await this.endCallInternal(call, "user_hangup");
        rc.sendJson(200, { ok: true, call: this.publicCall(this.getCallRow(call.id)!) });
      }
    });

    http.patch("/api/v1/realtime/calls/:id", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user, true);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      if (body.voiceProvider !== undefined || body.voice !== undefined || body.voiceId !== undefined) {
        const requestedProvider = typeof body.voiceProvider === "string" ? body.voiceProvider : "";
        const requestedVoice = typeof (body.voice ?? body.voiceId) === "string" ? String(body.voice ?? body.voiceId) : "";
        const choice = this.tts.resolveTtsChoice(user.id, requestedProvider, requestedVoice);
        this.db.run("UPDATE realtime_calls SET voice_provider = ?, voice_id = ?, updated_at = ? WHERE id = ?", choice.provider, choice.voice, nowIso(), call.id);
      }
      if (body.cameraEnabled !== undefined) {
        const enabled = body.cameraEnabled ? 1 : 0;
        this.db.run("UPDATE realtime_call_participants SET camera_enabled = ? WHERE call_id = ? AND user_id = ? AND status = 'active'", enabled, call.id, user.id);
        if (call.user_id === user.id) this.db.run("UPDATE realtime_calls SET camera_enabled = ?, updated_at = ? WHERE id = ?", enabled, nowIso(), call.id);
        this.emitParticipants(call.id);
      }
      const updated = this.getCallRow(call.id)!;
      this.emitCall(call.id, { type: "call_update", call: this.publicCall(updated) });
      rc.sendJson(200, { call: this.publicCall(updated) });
    });

    http.post("/api/v1/realtime/calls/:id/playback", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user, true);
      this.touchCall(call.id);
      rc.sendJson(200, { ok: true });
    });

    http.post("/api/v1/realtime/calls/:id/interrupt", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user, true);
      await this.interruptActiveTurn(call.id, true);
      rc.sendJson(200, { ok: true });
    });

    http.post("/api/v1/realtime/calls/:id/barge", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user, true);
      await this.interruptActiveTurn(call.id, true);
      rc.sendJson(200, { ok: true });
    });

    http.post("/api/v1/realtime/calls/:id/end", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user);
      if (call.scope === "group" && call.user_id !== user.id) {
        this.leaveParticipant(call, user.id);
        rc.sendJson(200, { ok: true, call: this.publicCall(call) });
        return;
      }
      await this.endCallInternal(call, "user_hangup");
      rc.sendJson(200, { ok: true, call: this.publicCall(this.getCallRow(call.id)!) });
    });

    http.post("/api/v1/realtime/calls/:id/frame", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user, true);
      const audio = await readRaw(rc.req, 8 * 1024 * 1024);
      if (!audio.length) throw new HttpError(400, "VALIDATION_ERROR", "image body is required");
      const mime = String(rc.req.headers["x-frame-mime"] || rc.req.headers["content-type"] || "image/jpeg").split(";")[0].trim();
      this.latestFrames.set(`${call.id}:${user.id}`, { buffer: audio, mime, at: Date.now() });
      this.touchCall(call.id);
      rc.sendJson(200, { ok: true, mime, size: audio.length });
    });

    http.post("/api/v1/realtime/calls/:id/utterance", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user, true);
      const audio = await readRaw(rc.req, 16 * 1024 * 1024);
      if (!audio.length) throw new HttpError(400, "VALIDATION_ERROR", "audio body is required");
      const mime = String(rc.req.headers["x-audio-mime"] || rc.req.headers["content-type"] || "audio/webm").split(";")[0].trim();
      const frame = this.latestFrames.get(`${call.id}:${user.id}`) || null;
      this.latestFrames.delete(`${call.id}:${user.id}`);

      const res = rc.res;
      res.writeHead(200, {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.flushHeaders?.();
      let closed = false;
      const sink = (event: Record<string, unknown>) => {
        if (closed) return;
        try { res.write(JSON.stringify(event) + "\n"); } catch { closed = true; }
      };
      this.addSink(call.id, sink);
      const hb = setInterval(() => sink({ type: "heartbeat" }), 15000);
      hb.unref?.();
      const utteranceSeq = Number(rc.query.get("seq") || 0) || 0;
      try {
        await this.handleUtterance(call.id, user, audio, mime, frame, utteranceSeq);
      } catch (e) {
        sink({ type: "error", message: String((e as Error)?.message || e), code: (e as any)?.code || "REALTIME_ERROR" });
      } finally {
        clearInterval(hb);
        this.removeSink(call.id, sink);
        closed = true;
        try { res.end(); } catch { /* ignore */ }
      }
    });

    http.post("/api/v1/realtime/calls/:id/look", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user, true);
      const body = await rc.readJson().catch(() => ({}));
      const rec = isRecord(body) ? body : {};
      const prompt = typeof rec.prompt === "string" && rec.prompt.trim() ? rec.prompt.trim().slice(0, 2000) : "请查看当前画面，简要描述你看到的内容";
      let frame: FrameData | null = null;
      if (typeof rec.frame === "string" && rec.frame.trim()) {
        const base64 = rec.frame.includes(",") ? rec.frame.split(",").pop()! : rec.frame;
        frame = { buffer: Buffer.from(base64, "base64"), mime: typeof rec.frameMime === "string" ? rec.frameMime : "image/jpeg", at: Date.now() };
      } else {
        frame = this.latestFrames.get(`${call.id}:${user.id}`) || null;
      }
      this.latestFrames.delete(`${call.id}:${user.id}`);
      if (frame) this.touchCall(call.id);
      const res = rc.res;
      res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
      res.flushHeaders?.();
      let closed = false;
      const sink = (event: Record<string, unknown>) => {
        if (closed) return;
        try { res.write(JSON.stringify(event) + "\n"); } catch { closed = true; }
      };
      this.addSink(call.id, sink);
      const hb = setInterval(() => sink({ type: "heartbeat" }), 15000);
      hb.unref?.();
      try {
        await this.handleLook(call.id, user, prompt, frame);
      } catch (e) {
        sink({ type: "error", message: String((e as Error)?.message || e), code: (e as any)?.code || "REALTIME_ERROR" });
      } finally {
        clearInterval(hb);
        this.removeSink(call.id, sink);
        closed = true;
        try { res.end(); } catch { /* ignore */ }
      }
    });

    http.post("/api/v1/realtime/calls/:id/recordings", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const call = this.requireCallAccess(rc.params.id, user);
      const policy = this.tts.getRealtimeConfig();
      if (policy.recordingPolicy === "forced-off") throw new HttpError(403, "RECORDING_DISABLED", "管理员已禁止保存通话音视频");
      if (!call.recording_enabled) throw new HttpError(403, "RECORDING_DISABLED", "本次通话未开启录制");
      const buf = await readRaw(rc.req, 256 * 1024 * 1024);
      if (!buf.length) throw new HttpError(400, "VALIDATION_ERROR", "recording body is empty");
      const mime = String(rc.req.headers["x-recording-mime"] || rc.req.headers["content-type"] || "video/webm").split(";")[0].trim();
      const extRaw = String(rc.req.headers["x-recording-ext"] || "").trim().toLowerCase();
      const ext = extRaw && /^[a-z0-9]{2,5}$/.test(extRaw) ? extRaw : (mime.includes("mp4") ? "mp4" : mime.startsWith("audio/") ? (mime.includes("wav") ? "wav" : "webm") : "webm");
      const relPath = `.nexus/realtime-recordings/${call.id}-${Date.now()}.${ext}`;
      await this.files.saveUpload(user.id, relPath, buf);
      const recId = newId("rec");
      const now = nowIso();
      this.db.run(
        "INSERT INTO realtime_recordings (id, call_id, user_id, path, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        recId, call.id, user.id, relPath, mime, buf.length, now,
      );
      const recording = { id: recId, callId: call.id, path: relPath, mime, size: buf.length, createdAt: now };
      this.emitCall(call.id, { type: "recording_saved", recording });
      rc.sendJson(201, { recording });
    });

    http.get("/api/v1/realtime/recordings/:id", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const row = this.db.get<any>("SELECT * FROM realtime_recordings WHERE id = ? AND user_id = ?", rc.params.id, user.id);
      if (!row) throw new HttpError(404, "RECORDING_NOT_FOUND", "Recording not found");
      const abs = await this.files.resolveSafe(user.id, String(row.path));
      const ext = String(row.path).split(".").pop() || "webm";
      rc.res.writeHead(200, {
        "content-type": String(row.mime || "application/octet-stream"),
        "content-length": Number(row.size || 0),
        "content-disposition": `inline; filename="call-${String(row.call_id)}.${ext}"`,
        "cache-control": "private, no-store",
      });
      createReadStream(abs).pipe(rc.res);
    });

    http.upgrade("/api/v1/realtime/ws", async (u: UpgradeContext) => {
      const user = this.auth.authenticate(u.req);
      if (!user) { rejectUpgrade(u.socket, 401, "Unauthorized"); return; }
      const callId = String(u.query.get("callId") || "");
      if (!callId) { rejectUpgrade(u.socket, 400, "Bad Request"); return; }
      const call = this.db.get<any>("SELECT * FROM realtime_calls WHERE id = ?", callId) as CallRow | undefined;
      if (!call) { rejectUpgrade(u.socket, 404, "Not Found"); return; }
      if (!this.canAccessCall(user, call)) { rejectUpgrade(u.socket, 403, "Forbidden"); return; }
      if (call.status !== "active") { rejectUpgrade(u.socket, 409, "Call Ended"); return; }
      this.ensureParticipant(call, user);
      let conn: WebSocketConnection;
      try {
        conn = acceptWebSocket(u.req, u.socket, u.head, {
          onMessage: (data) => { void this.onWsMessage(call.id, user, conn, data); },
          onClose: () => { this.removeConn(call.id, conn); },
        });
      } catch (e) {
        rejectUpgrade(u.socket, 400, "Upgrade Failed");
        return;
      }
      this.addConn(call.id, user.id, conn);
      const helloCall = { ...this.publicCall(call), isOwner: call.user_id === user.id, participants: this.participantList(call.id) };
      conn.send(JSON.stringify({ type: "hello", call: helloCall, transport: "websocket", participants: this.participantList(call.id) }));
      conn.send(JSON.stringify({ type: "call_update", call: helloCall }));
      this.emitParticipants(call.id);
    });
  }

  private createCall(user: UserPublic, body: Record<string, unknown>): { call: any; resumed: boolean } {
    const scope = body.scope === "group" ? "group" : body.scope === "chat" ? "chat" : "";
    if (!scope) throw new HttpError(400, "VALIDATION_ERROR", "scope must be chat or group");
    const targetId = asString(body.targetId, "targetId", { min: 1, max: 120 });
    let agentId = "";
    let workspaceUserId = user.id;
    if (scope === "chat") {
      const session = this.chat.getSessionForUser(targetId, user.id);
      agentId = String(session.agentId);
      const agent = this.agents.getAgent(agentId);
      if (!agent || !agent.enabled) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found or disabled");
      if (!this.rbac.canUseAgent(user, agentId)) throw new HttpError(403, "AGENT_FORBIDDEN", "You are not authorized to use this agent");
      if (this.chat.hasActiveRun(targetId)) throw new HttpError(409, "SESSION_RUNNING", "当前会话正在回复中，请稍后再发起通话");
      workspaceUserId = user.id;
    } else {
      const group = this.groups.requireGroupAccess(user, targetId);
      const rawAgentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
      if (rawAgentId) {
        const member = this.db.get<any>("SELECT 1 AS ok FROM group_members WHERE group_id = ? AND member_type = 'agent' AND member_id = ?", targetId, rawAgentId);
        if (!member) throw new HttpError(400, "AGENT_NOT_IN_GROUP", "所选 Agent 不在该群聊中");
        const agent = this.agents.getAgent(rawAgentId);
        if (!agent || !agent.enabled) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found or disabled");
        if (!this.rbac.canUseAgent(user, rawAgentId)) throw new HttpError(403, "AGENT_FORBIDDEN", "You are not authorized to use this agent");
        agentId = rawAgentId;
      } else {
        // No explicit selection: group calls run every member agent in the group's configured mode.
        // Pick the first usable agent only as the vision/LLM fallback reference for the call row.
        const rows = this.db.all<any>(
          "SELECT member_id FROM group_members WHERE group_id = ? AND member_type = 'agent' ORDER BY order_index ASC, added_at ASC",
          targetId,
        );
        for (const r of rows) {
          const id = String(r.member_id);
          const agent = this.agents.getAgent(id);
          if (agent && agent.enabled && this.rbac.canUseAgent(user, id)) { agentId = id; break; }
        }
        if (!agentId && !this.db.get<any>("SELECT 1 FROM group_members WHERE group_id = ? AND member_type = 'user' AND member_id <> ?", targetId, user.id)) {
          throw new HttpError(400, "MEMBER_REQUIRED", "请先添加其他用户或可用的智能体");
        }
      }
      if (this.groups.hasActiveRun(targetId)) throw new HttpError(409, "GROUP_RUNNING", "当前群聊正在回复中，请稍后再发起通话");
      workspaceUserId = String(group.ownerUserId);
    }

    const existingTarget = this.db.get<any>("SELECT * FROM realtime_calls WHERE status = 'active' AND scope = ? AND target_id = ? LIMIT 1", scope, targetId);
    if (existingTarget) {
      if (existingTarget.user_id === user.id) {
        this.ensureParticipant(existingTarget as CallRow, user);
        return { call: { ...this.publicCall(existingTarget), isOwner: true, participants: this.participantList(existingTarget.id) }, resumed: true };
      }
      if (scope === "group" && this.canAccessCall(user, existingTarget as CallRow)) {
        this.ensureParticipant(existingTarget as CallRow, user);
        this.emitParticipants(existingTarget.id);
        return { call: { ...this.publicCall(existingTarget), isOwner: false, canJoin: true, participants: this.participantList(existingTarget.id) }, resumed: true };
      }
      throw new HttpError(409, "TARGET_IN_CALL", "当前会话或群聊正在通话中");
    }
    const existingUser = this.activeCallForUser(user.id);
    if (existingUser) throw new HttpError(409, "USER_IN_CALL", "你已有一个进行中的实时通话，请先挂断");

    const realtimeCfg = this.tts.getRealtimeConfig();
    const prefs = this.tts.getUserVoicePrefs(user.id);
    const choice = !agentId ? { provider: "", voice: "" } : this.tts.resolveTtsChoice(
      user.id,
      typeof body.voiceProvider === "string" ? body.voiceProvider : "",
      typeof body.voice === "string" ? body.voice : "",
    );
    const recordingEnabled = realtimeCfg.recordingPolicy !== "forced-off" && (body.recording === false ? false : prefs.recordingEnabled);
    const id = newId("rtc");
    const now = nowIso();
    this.db.run(
      `INSERT INTO realtime_calls (id, user_id, scope, target_id, agent_id, workspace_user_id, status, voice_provider, voice_id, camera_enabled, recording_enabled, started_at, last_activity_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, user.id, scope, targetId, agentId, workspaceUserId, choice.provider, choice.voice, body.cameraEnabled ? 1 : 0, recordingEnabled ? 1 : 0, now, now, now, now,
    );
    const row = this.getCallRow(id)!;
    this.ensureParticipant(row, user);
    this.audit?.log(user, "realtime.call.start", "realtime_call", id, { scope, targetId, agentId });
    return { call: { ...this.publicCall(row), isOwner: true, participants: this.participantList(id), maxCallMinutes: realtimeCfg.maxCallMinutes, idleMinutes: realtimeCfg.idleMinutes, recordingPolicy: realtimeCfg.recordingPolicy, recordingAllowed: realtimeCfg.recordingPolicy !== "forced-off" }, resumed: false };
  }

  private getCallRow(id: string): CallRow | null {
    return (this.db.get<any>("SELECT * FROM realtime_calls WHERE id = ?", id) as CallRow) || null;
  }

  private requireOwnedCall(id: string, userId: string, activeOnly = false): CallRow {
    const call = this.getCallRow(id);
    if (!call || call.user_id !== userId) throw new HttpError(404, "CALL_NOT_FOUND", "Call not found");
    if (activeOnly && call.status !== "active") throw new HttpError(409, "CALL_ENDED", "通话已结束");
    return call;
  }

  private canAccessCall(user: UserPublic, call: CallRow): boolean {
    if (call.user_id === user.id) return true;
    if (call.scope !== "group") return false;
    try {
      this.groups.requireGroupAccess(user, call.target_id);
      return true;
    } catch {
      return false;
    }
  }

  private requireCallAccess(id: string, user: UserPublic, activeOnly = false): CallRow {
    const call = this.getCallRow(id);
    if (!call || !this.canAccessCall(user, call)) throw new HttpError(404, "CALL_NOT_FOUND", "Call not found");
    if (activeOnly && call.status !== "active") throw new HttpError(409, "CALL_ENDED", "通话已结束");
    return call;
  }

  private ensureParticipant(call: CallRow, user: UserPublic): void {
    const now = nowIso();
    const existing = this.db.get<any>("SELECT * FROM realtime_call_participants WHERE call_id = ? AND user_id = ?", call.id, user.id);
    if (!existing) {
      this.db.run(
        "INSERT INTO realtime_call_participants (call_id, user_id, role, status, camera_enabled, joined_at, last_seen_at) VALUES (?, ?, ?, 'active', 0, ?, ?)",
        call.id, user.id, call.user_id === user.id ? "owner" : "member", now, now,
      );
    } else {
      this.db.run(
        "UPDATE realtime_call_participants SET status = 'active', left_at = NULL, last_seen_at = ? WHERE call_id = ? AND user_id = ?",
        now, call.id, user.id,
      );
    }
  }

  private leaveParticipant(call: CallRow, userId: string): void {
    const now = nowIso();
    this.db.run(
      "UPDATE realtime_call_participants SET status = 'left', left_at = ?, last_seen_at = ?, camera_enabled = 0 WHERE call_id = ? AND user_id = ?",
      now, now, call.id, userId,
    );
    this.emitParticipants(call.id);
  }

  private participantList(callId: string): any[] {
    const rows = this.db.all<any>(
      "SELECT * FROM realtime_call_participants WHERE call_id = ? ORDER BY joined_at ASC, user_id ASC",
      callId,
    );
    return rows.map((p) => {
      const u = this.db.get<any>("SELECT display_name, username FROM users WHERE id = ?", p.user_id);
      return {
        userId: String(p.user_id),
        userName: String(u?.display_name || u?.username || p.user_id),
        role: String(p.role || "member"),
        status: String(p.status || "active"),
        cameraEnabled: Number(p.camera_enabled) !== 0,
        joinedAt: String(p.joined_at),
        leftAt: p.left_at ? String(p.left_at) : null,
        lastSeenAt: String(p.last_seen_at),
      };
    });
  }

  private emitParticipants(callId: string): void {
    this.emitCall(callId, { type: "participants", callId, participants: this.participantList(callId) });
  }

  private emitCallToOthers(callId: string, userId: string, event: Record<string, unknown>): void {
    const set = this.conns.get(callId);
    if (!set || !Array.from(set).some(p => p.userId !== userId)) return;
    const allowed = new Set(this.db.all<any>(`SELECT p.user_id FROM realtime_call_participants p
      JOIN realtime_calls c ON c.id = p.call_id JOIN group_members m ON m.group_id = c.target_id
      AND m.member_type = 'user' AND m.member_id = p.user_id
      WHERE p.call_id = ? AND p.status = 'active' AND c.scope = 'group'`, callId).map(p => p.user_id));
    if (!allowed.has(userId)) return;
    const payload = JSON.stringify(event);
    for (const item of Array.from(set)) {
      if (item.userId === userId || !allowed.has(item.userId)) continue;
      if ((item.conn.bufferedAmount || 0) > (event.type === "participant_frame" ? 32000 : 128000)) continue;
      try {
        if (item.conn.open) item.conn.send(payload);
        else set.delete(item);
      } catch { set.delete(item); }
    }
  }

  private activeCallForUser(userId: string): CallRow | null {
    const row = this.db.get<any>(
      `SELECT c.* FROM realtime_calls c
       JOIN realtime_call_participants p ON p.call_id = c.id
       WHERE c.status = 'active' AND p.user_id = ? AND p.status = 'active' LIMIT 1`,
      userId,
    );
    return row ? row as CallRow : null;
  }

  private publicCall(row: any) {
    return {
      id: row.id,
      userId: row.user_id,
      scope: row.scope,
      targetId: row.target_id,
      agentId: row.agent_id,
      status: row.status,
      voiceProvider: row.voice_provider,
      voiceId: row.voice_id,
      cameraEnabled: Number(row.camera_enabled) !== 0,
      recordingEnabled: Number(row.recording_enabled) !== 0,
      startedAt: row.started_at,
      endedAt: row.ended_at || null,
      lastActivityAt: row.last_activity_at,
      endReason: row.end_reason || "",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private callDetail(call: CallRow, user?: UserPublic) {
    const parseReplies = (raw: any): any[] => {
      if (!raw) return [];
      try {
        const parsed = JSON.parse(String(raw));
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };
    const turns = this.db.all<any>("SELECT * FROM realtime_turns WHERE call_id = ? ORDER BY seq ASC, created_at ASC", call.id).map((t) => ({
      id: t.id,
      callId: t.call_id,
      seq: Number(t.seq),
      userId: t.user_id || "",
      userName: t.user_name || "",
      userText: t.user_text,
      assistantText: t.assistant_text,
      replies: parseReplies(t.replies_json),
      status: t.status,
      asrProvider: t.asr_provider,
      asrModel: t.asr_model,
      framePath: t.frame_path,
      visionText: t.vision_text,
      error: t.error,
      createdAt: t.created_at,
      updatedAt: t.updated_at,
    }));
    const recordings = this.db.all<any>("SELECT * FROM realtime_recordings WHERE call_id = ? AND user_id = ? ORDER BY created_at ASC", call.id, user?.id || call.user_id).map((r) => ({
      id: r.id,
      callId: r.call_id,
      path: r.path,
      mime: r.mime,
      size: Number(r.size),
      createdAt: r.created_at,
      downloadUrl: `/api/v1/realtime/recordings/${r.id}`,
    }));
    const realtimeCfg = this.tts.getRealtimeConfig();
    const voiceOptions = call.agent_id ? this.tts.resolveTtsChoice(call.user_id) : { provider: "", voice: "" };
    return {
      call: {
        ...this.publicCall(call),
        isOwner: user ? call.user_id === user.id : undefined,
        maxCallMinutes: realtimeCfg.maxCallMinutes,
        idleMinutes: realtimeCfg.idleMinutes,
        recordingPolicy: realtimeCfg.recordingPolicy,
        recordingAllowed: realtimeCfg.recordingPolicy !== "forced-off",
      },
      participants: this.participantList(call.id),
      turns,
      recordings,
      effectiveVoice: voiceOptions,
    };
  }

  private touchCall(callId: string): void {
    try { this.db.run("UPDATE realtime_calls SET last_activity_at = ?, updated_at = ? WHERE id = ? AND status = 'active'", nowIso(), nowIso(), callId); } catch { /* ignore */ }
  }

  private addConn(callId: string, userId: string, conn: WebSocketConnection): void {
    let set = this.conns.get(callId);
    if (!set) { set = new Set(); this.conns.set(callId, set); }
    set.add({ callId, userId, conn });
  }
  private removeConn(callId: string, conn: WebSocketConnection): void {
    const set = this.conns.get(callId);
    if (!set) return;
    for (const item of set) if (item.conn === conn) {
      set.delete(item);
      if (![...set].some(p => p.userId === item.userId)) {
        this.db.run("UPDATE realtime_call_participants SET camera_enabled = 0 WHERE call_id = ? AND user_id = ?", callId, item.userId);
        this.emitParticipants(callId);
      }
    }
    if (!set.size) this.conns.delete(callId);
  }
  private addSink(callId: string, sink: (event: Record<string, unknown>) => void): void {
    let set = this.httpSinks.get(callId);
    if (!set) { set = new Set(); this.httpSinks.set(callId, set); }
    set.add(sink);
  }
  private removeSink(callId: string, sink: (event: Record<string, unknown>) => void): void {
    const set = this.httpSinks.get(callId);
    if (!set) return;
    set.delete(sink);
    if (!set.size) this.httpSinks.delete(callId);
  }

  private emitCall(callId: string, event: Record<string, unknown>): void {
    const payload = JSON.stringify(event);
    const set = this.conns.get(callId);
    if (set) {
      for (const item of Array.from(set)) {
        try {
          if (item.conn.open) item.conn.send(payload);
          else set.delete(item);
        } catch { set.delete(item); }
      }
    }
    const sinks = this.httpSinks.get(callId);
    if (sinks) {
      for (const sink of Array.from(sinks)) {
        try { sink(event); } catch { sinks.delete(sink); }
      }
    }
  }

  private async onWsMessage(callId: string, user: UserPublic, conn: WebSocketConnection, data: string | Buffer): Promise<void> {
    const call = this.getCallRow(callId);
    if (!call || call.status !== "active" || !this.canAccessCall(user, call)) {
      try { conn.send(JSON.stringify({ type: "error", code: "CALL_ENDED", message: "通话已结束" })); } catch { /* ignore */ }
      return;
    }
    if (Buffer.isBuffer(data)) {
      try {
        const frameKey = `${callId}:${user.id}`;
        const frame = this.latestFrames.get(frameKey) || null;
        this.latestFrames.delete(frameKey);
        await this.handleUtterance(callId, user, data, "audio/webm", frame);
      } catch (e) {
        this.emitCall(callId, { type: "error", code: (e as any)?.code || "REALTIME_ERROR", message: String((e as Error)?.message || e) });
      }
      return;
    }
    let msg: any;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (!isRecord(msg)) return;
    const type = String(msg.type || "");
    try {
      if (type === "conference_audio" && call.scope === "group") {
        const raw = msg.data;
        if (typeof raw !== "string" || raw.length > 8192 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return;
        this.emitCallToOthers(callId, user.id, { type, userId: user.id, data: raw, ts: Number(msg.ts) || 0 });
        if (Date.now() - Date.parse(call.last_activity_at) > 10000) this.touchCall(callId);
      } else if (type === "playback") {
        this.touchCall(callId);
      } else if (type === "ping") {
        if (call.scope === "group" && (this.conns.get(callId)?.size || 0) > 1) this.touchCall(callId);
        conn.send(JSON.stringify({ type: "pong", time: Date.now() }));
      } else if (type === "frame") {
        const base64 = typeof msg.data === "string" ? msg.data : "";
        if (!base64) return;
        const raw = base64.includes(",") ? base64.split(",").pop()! : base64;
        this.latestFrames.set(`${callId}:${user.id}`, { buffer: Buffer.from(raw, "base64"), mime: typeof msg.mime === "string" ? msg.mime : "image/jpeg", at: Date.now() });
        this.touchCall(callId);
        conn.send(JSON.stringify({ type: "frame_ready" }));
      } else if (type === "utterance") {
        const base64 = typeof msg.audio === "string" ? msg.audio : "";
        if (!base64) return;
        const raw = base64.includes(",") ? base64.split(",").pop()! : base64;
        const frame = this.latestFrames.get(`${callId}:${user.id}`) || null;
        this.latestFrames.delete(`${callId}:${user.id}`);
        const mime = typeof msg.mime === "string" ? msg.mime : "audio/webm";
        const utteranceSeq = Number(msg.seq || 0) || 0;
        await this.handleUtterance(callId, user, Buffer.from(raw, "base64"), mime, frame, utteranceSeq, msg.liveAudio === true);
      } else if (type === "look") {
        const prompt = typeof msg.prompt === "string" && msg.prompt.trim() ? msg.prompt.trim().slice(0, 2000) : "请查看当前画面，简要描述你看到的内容";
        let frame: FrameData | null = null;
        if (typeof msg.frame === "string" && msg.frame.trim()) {
          const raw = msg.frame.includes(",") ? msg.frame.split(",").pop()! : msg.frame;
          frame = { buffer: Buffer.from(raw, "base64"), mime: typeof msg.frameMime === "string" ? msg.frameMime : "image/jpeg", at: Date.now() };
        } else {
          frame = this.latestFrames.get(`${callId}:${user.id}`) || null;
        }
        this.latestFrames.delete(`${callId}:${user.id}`);
        await this.handleLook(callId, user, prompt, frame);
      } else if (type === "interrupt" || type === "barge") {
        await this.interruptActiveTurn(callId, true);
      } else if (type === "set_voice") {
        const choice = this.tts.resolveTtsChoice(user.id, typeof msg.provider === "string" ? msg.provider : "", typeof msg.voice === "string" ? msg.voice : "");
        this.db.run("UPDATE realtime_calls SET voice_provider = ?, voice_id = ?, updated_at = ? WHERE id = ?", choice.provider, choice.voice, nowIso(), callId);
        const updated = this.getCallRow(callId)!;
        this.emitCall(callId, { type: "call_update", call: this.publicCall(updated) });
      } else if (type === "camera") {
        const enabled = msg.enabled ? 1 : 0;
        this.db.run("UPDATE realtime_call_participants SET camera_enabled = ?, last_seen_at = ? WHERE call_id = ? AND user_id = ?", enabled, nowIso(), callId, user.id);
        if (call.user_id === user.id) {
          this.db.run("UPDATE realtime_calls SET camera_enabled = ?, updated_at = ? WHERE id = ?", enabled, nowIso(), callId);
          const updated = this.getCallRow(callId)!;
          this.emitCall(callId, { type: "call_update", call: this.publicCall(updated) });
        }
        this.emitParticipants(callId);
      } else if (type === "video_frame") {
        const raw = typeof msg.data === "string" ? msg.data : "";
        if (!raw || raw.length > 4 * 1024 * 1024) return;
        this.emitCallToOthers(callId, user.id, {
          type: "participant_frame", callId, userId: user.id, userName: user.displayName || user.username, ts: Number(msg.ts) || 0,
          mime: typeof msg.mime === "string" ? msg.mime : "image/jpeg", data: raw, at: Date.now(),
        });
        if (Date.now() - Date.parse(call.last_activity_at) > 10000) this.touchCall(callId);
      } else if (type === "leave") {
        if (call.scope === "group" && call.user_id !== user.id) {
          this.leaveParticipant(call, user.id);
          this.removeConn(callId, conn);
          try { conn.close(1000, "left"); } catch { /* ignore */ }
        } else {
          await this.endCallInternal(call, "user_hangup");
        }
      } else if (type === "end") {
        if (call.scope === "group" && call.user_id !== user.id) {
          this.leaveParticipant(call, user.id);
          this.removeConn(callId, conn);
          try { conn.close(1000, "left"); } catch { /* ignore */ }
        } else {
          await this.endCallInternal(call, "user_hangup");
        }
      }
    } catch (e) {
      this.emitCall(callId, { type: "error", code: (e as any)?.code || "REALTIME_ERROR", message: String((e as Error)?.message || e) });
    }
  }

  private meaningfulSpeech(text: string): boolean {
    const cleaned = String(text || "").replace(/[\s\p{P}\p{S}]/gu, "");
    if (!cleaned) return false;
    if (cleaned.length > 40) return true;
    // Noise is often transcribed as fillers / breaths / a single repeated syllable.
    if (/^[嗯啊呃哦噢喔唔额呵哈嘿诶欸哎唉嘛呀吧啦了的嗷咦哼呼嘘]+$/u.test(cleaned)) return false;
    if (/^(h+m+|u+h+|u+m+|a+h+|o+h+|e+r+|m+h*m+|h+a+)+$/i.test(cleaned)) return false;
    if (cleaned.length >= 2 && new Set(Array.from(cleaned)).size === 1) return false;
    if (Array.from(cleaned).length === 1 && !/^[好对是停行不要有没等嗨喂说讲看开关走来去]$/u.test(cleaned)) return false;
    if (/^(字幕|请订阅|订阅|点赞|优优独播剧场|中文字幕|明镜与点点|by|you|so|the|a)$/i.test(cleaned)) return false;
    return !/^(谢谢(大家)?观看|感谢(您的|您的)?观看|请不吝点赞|点赞订阅|字幕(由|提供|校对)?|subtitles?|thank you( for watching)?|bye|mbc|amara\.org|please subscribe)/i.test(cleaned);
  }

  /**
   * Drop chain-of-thought text that some coding agents/models emit as normal text (typically English
   * meta-reasoning "The user is saying… / I should… / Let me…" before a Chinese answer). Keeps the
   * actual user-facing answer and strips complete <think> blocks.
   */
  private stripLeakedReasoning(text: string): string {
    let t = String(text || "");
    t = t.replace(/<(think|thinking|reasoning|analysis)>[\s\S]*?<\/\1>/gi, "\n").trim();
    if (!t) return "";
    const paragraphs = t.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    if (!paragraphs.length) return t;
    const metaPatterns = [
      /\bthe user (is|said|says|asked|asks|wants|meant|means|sent|seems|probably|may)\b/i,
      /\buser (saying|asking|requested|wants|meant)\b/i,
      /\bprevious (context|conversation|exchange)\b/i,
      /\bi (should|need to|will|'ll|think|want to)\b/i,
      /\blet me\b/i,
      /\blet's\b/i,
      /\bmaybe i\b/i,
      /\bthe best approach\b/i,
      /\bthis is (ambiguous|good|pretty|a good)\b/i,
      /\bkeep it short\b|\bno preamble\b|\bwrite naturally\b/i,
    ];
    const looksLikeReasoning = (p: string): boolean => {
      const cjk = (p.match(/[\u3400-\u9fff]/g) || []).length;
      const latin = (p.match(/[A-Za-z]/g) || []).length;
      if (latin < 24 || cjk > latin * 0.15) return false;
      const hits = metaPatterns.reduce((n, re) => n + (re.test(p) ? 1 : 0), 0);
      if (hits === 0) return false;
      const metaWords = (p.match(/\b(i|me|my|the user|they|we|let|should|maybe|okay|so|this)\b/gi) || []).length;
      return hits >= 2 || metaWords >= 4;
    };
    const totalCjk = (t.match(/[\u3400-\u9fff]/g) || []).length;
    const totalLatin = (t.match(/[A-Za-z]/g) || []).length;
    const reasoningCount = paragraphs.filter(looksLikeReasoning).length;
    if (totalLatin > 80 && totalCjk < totalLatin * 0.12 && reasoningCount >= Math.max(1, Math.ceil(paragraphs.length * 0.5))) {
      return "";
    }
    let start = 0;
    while (start < paragraphs.length && looksLikeReasoning(paragraphs[start])) start++;
    return start > 0 ? paragraphs.slice(start).join("\n\n").trim() : t;
  }

  private async handleUtterance(callId: string, user: UserPublic, audio: Buffer, mime: string, frame: FrameData | null, utteranceSeq = 0, liveAudio = false): Promise<void> {
    const call = this.getCallRow(callId);
    if (!call || call.status !== "active" || !this.canAccessCall(user, call)) throw new HttpError(409, "CALL_ENDED", "通话已结束");
    this.ensureParticipant(call, user);
    if (utteranceSeq > 0) {
      const seqKey = `${callId}:${user.id}`;
      const prev = this.latestUtteranceSeq.get(seqKey) || 0;
      if (utteranceSeq < prev) return; // stale utterance, a newer one already arrived
      this.latestUtteranceSeq.set(seqKey, utteranceSeq);
    }
    if (!liveAudio && audio.length && audio.length <= 8 * 1024 * 1024) {
      const u = this.db.get<any>("SELECT display_name, username FROM users WHERE id = ?", user.id);
      this.emitCallToOthers(callId, user.id, {
        type: "participant_audio", callId, userId: user.id, userName: String(u?.display_name || u?.username || ""),
        mime, data: audio.toString("base64"),
      });
    }
    if (!call.agent_id) return;
    this.emitCall(callId, { type: "status", stage: "recognizing", userId: user.id, userName: user.displayName || user.username });
    const result = await this.tts.transcribe(user.id, audio, mime);
    if (utteranceSeq > 0 && (this.latestUtteranceSeq.get(`${callId}:${user.id}`) || 0) > utteranceSeq) return;
    const text = String(result.text || "").trim();
    if (!this.meaningfulSpeech(text)) {
      this.emitCall(callId, { type: "noise_ignored", message: "未识别到有效人声" });
      return;
    }
    await this.interruptActiveTurn(callId, true);
    await this.runTurn(call, user, { text, frame, mode: "voice", asrProvider: result.provider, asrModel: result.model });
  }

  private async handleLook(callId: string, user: UserPublic, prompt: string, frame: FrameData | null): Promise<void> {
    const call = this.getCallRow(callId);
    if (call && !call.agent_id) throw new HttpError(400, "NO_AGENT", "当前会议没有智能体");
    if (!call || call.status !== "active" || !this.canAccessCall(user, call)) throw new HttpError(409, "CALL_ENDED", "通话已结束");
    this.ensureParticipant(call, user);
    if (!frame || !frame.buffer.length) throw new HttpError(400, "FRAME_REQUIRED", "请先开启摄像头或抓取当前画面");
    await this.interruptActiveTurn(callId, true);
    await this.runTurn(call, user, { text: prompt, frame, mode: "look" });
  }

  private createTurnState(call: CallRow, user: UserPublic): TurnState {
    const seqRow = this.db.get<any>("SELECT COALESCE(MAX(seq), 0) AS m FROM realtime_turns WHERE call_id = ?", call.id);
    const seq = Number(seqRow?.m || 0) + 1;
    const turnId = newId("rturn");
    const now = nowIso();
    this.db.run(
      "INSERT INTO realtime_turns (id, call_id, seq, user_id, user_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'streaming', ?, ?)",
      turnId, call.id, seq, user.id, user.displayName || user.username, now, now,
    );
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((res) => { resolveDone = res; });
    const groupModeRaw = call.scope === "group"
      ? String(this.db.get<any>("SELECT mode FROM group_sessions WHERE id = ?", call.target_id)?.mode || "sequential")
      : "sequential";
    const groupMode: "sequential" | "parallel" = groupModeRaw === "parallel" ? "parallel" : "sequential";
    return {
      call, user, turnId, seq,
      phase: "starting",
      runId: "",
      assistantText: "",
      finalText: "",
      finalStatus: "done",
      error: "",
      userText: "",
      asrProvider: "",
      asrModel: "",
      visionText: "",
      framePath: "",
      speakBuffer: "",
      ttsQueue: [],
      ttsBuffered: new Map(),
      ttsActive: 0,
      ttsEmitSeq: 1,
      ttsIdleWaiters: [],
      ttsEpoch: 0,
      ttsAbort: new AbortController(),
      ttsSeq: 0,
      toolSafeSpeech: this.isToolAgent(call.agent_id),
      toolSeen: false,
      speakAfterTool: false,
      sawTextAfterTool: false,
      preToolText: "",
      sawTextDelta: false,
      groupMode,
      groupReplies: new Map(),
      activeGroupReplyId: "",
      groupReplySeq: 0,
      aborted: false,
      finished: false,
      resolveDone,
      donePromise,
      startedAt: Date.now(),
    };
  }

  private isToolAgent(agentId: string): boolean {
    const agent = this.agents.getAgent(agentId);
    const cfg = (agent?.config || {}) as Record<string, unknown>;
    const adapter = String(cfg.adapter || "").toLowerCase();
    if (["opencode", "workbuddy", "claude", "codex", "gemini", "prime-agent", "pi", "aider", "dsh"].includes(adapter)) return true;
    if (!adapter) {
      const cmd = String(cfg.command || agentId || "");
      return /opencode|codebuddy|claude|codex|gemini|prime-agent|aider|(^|[\/\\])pi(\.|$)|dsh/i.test(cmd);
    }
    return false;
  }

  private async runTurn(call: CallRow, user: UserPublic, input: { text?: string; audio?: Buffer; mime?: string; frame: FrameData | null; mode: "voice" | "look"; asrProvider?: string; asrModel?: string }): Promise<void> {
    const state = this.createTurnState(call, user);
    this.activeTurns.set(call.id, state);
    this.touchCall(call.id);
    this.emitCall(call.id, {
      type: "turn_start", turnId: state.turnId, seq: state.seq,
      userId: user.id, userName: user.displayName || user.username,
    });
    try {
      let text = String(input.text || "").trim();
      if (!text && input.audio) {
        this.emitCall(call.id, { type: "status", stage: "recognizing", turnId: state.turnId });
        const result = await this.tts.transcribe(user.id, input.audio, input.mime || "audio/webm");
        if (state.aborted || state.finished || this.activeTurns.get(call.id) !== state) return;
        text = String(result.text || "").trim();
        state.asrProvider = result.provider;
        state.asrModel = result.model;
        if (!text) throw new HttpError(422, "NO_SPEECH", "没有识别到语音内容");
        this.emitCall(call.id, {
          type: "transcript", turnId: state.turnId, text, provider: result.provider, model: result.model,
          userId: user.id, userName: user.displayName || user.username,
        });
      } else if (text) {
        state.asrProvider = input.asrProvider || "manual";
        state.asrModel = input.asrModel || "";
        this.emitCall(call.id, {
          type: "transcript", turnId: state.turnId, text, provider: state.asrProvider, model: state.asrModel,
          userId: user.id, userName: user.displayName || user.username,
        });
      } else {
        throw new HttpError(400, "VALIDATION_ERROR", "没有音频或文本输入");
      }
      state.userText = text;
      this.db.run("UPDATE realtime_turns SET user_text = ?, asr_provider = ?, asr_model = ?, updated_at = ? WHERE id = ?", text, state.asrProvider || "", state.asrModel || "", nowIso(), state.turnId);

      let prompt = text;
      if (input.frame && input.frame.buffer.length) {
        const framePath = `.nexus/realtime-frames/${call.id}/${state.turnId}.${mimeExt(input.frame.mime)}`;
        await this.files.saveUpload(call.workspace_user_id || user.id, framePath, input.frame.buffer);
        state.framePath = framePath;
        this.db.run("UPDATE realtime_turns SET frame_path = ?, updated_at = ? WHERE id = ?", framePath, nowIso(), state.turnId);
        this.emitCall(call.id, { type: "status", stage: "vision", turnId: state.turnId });
        const vision = await this.describeFrame(user, call, text, input.frame);
        if (state.aborted || state.finished || this.activeTurns.get(call.id) !== state) return;
        if (vision.ok) {
          state.visionText = vision.text;
          this.db.run("UPDATE realtime_turns SET vision_text = ?, updated_at = ? WHERE id = ?", vision.text, nowIso(), state.turnId);
          this.emitCall(call.id, { type: "vision", turnId: state.turnId, text: vision.text });
          prompt = `[视频画面理解]\n${vision.text}\n[当前画面文件: ${framePath}]\n\n用户说：\n${text}`;
        } else {
          const warning = vision.error || "当前 Agent 的模型不支持看图";
          state.visionText = `无法看图：${warning}`;
          this.db.run("UPDATE realtime_turns SET vision_text = ?, updated_at = ? WHERE id = ?", state.visionText, nowIso(), state.turnId);
          this.emitCall(call.id, { type: "warning", turnId: state.turnId, code: "VISION_UNAVAILABLE", message: `当前 Agent 的模型无法看图：${warning}` });
          prompt = `[当前画面文件: ${framePath}（当前 Agent 的模型无法看图：${warning}）]\n\n用户说：\n${text}`;
        }
      }
      if (state.aborted || state.finished || this.activeTurns.get(call.id) !== state) return;
      this.emitCall(call.id, { type: "status", stage: "thinking", turnId: state.turnId });
      state.phase = "starting";
      let runId = "";
      if (call.scope === "chat") {
        const r = this.chat.sendRealtimeMessage(user, call.target_id, prompt, { displayText: text, agentPrompt: prompt });
        runId = r.runId;
      } else {
        // Group calls always follow the group's configured sequential/parallel reply mode.
        const r = this.groups.sendRealtimeMessage(user, call.target_id, "", prompt, { displayText: text, agentPrompt: prompt });
        runId = r.runId;
      }
      state.runId = runId;
      if (state.aborted || state.finished) {
        if (runId) this.markAbortedRun(call.id, runId);
        try {
          if (call.scope === "chat") this.chat.abortRun(call.target_id);
          else this.groups.abortGroup(call.target_id);
        } catch { /* ignore */ }
        return;
      }
      state.phase = "agent";
      const timeout = new Promise<void>((resolveTimeout) => {
        const t = setTimeout(() => {
          if (!state.finished) {
            state.error = "Agent 回复超时";
            state.finalStatus = "error";
            void this.finalizeTurn(state);
            resolveTimeout();
          }
        }, 10 * 60 * 1000);
        t.unref?.();
        state.donePromise.then(() => clearTimeout(t));
      });
      await Promise.race([state.donePromise, timeout]);
    } catch (e) {
      const message = String((e as Error)?.message || e);
      state.error = message;
      state.finalStatus = "error";
      if (!state.finished) {
        this.emitCall(call.id, { type: "error", turnId: state.turnId, code: (e as any)?.code || "REALTIME_ERROR", message });
        await this.finalizeTurn(state);
      }
    } finally {
      if (this.activeTurns.get(call.id) === state) this.activeTurns.delete(call.id);
      this.touchCall(call.id);
    }
  }

  private findActiveTurn(scope: "chat" | "group", targetId: string): TurnState | null {
    for (const state of this.activeTurns.values()) {
      if (state.call.scope === scope && state.call.target_id === targetId) return state;
    }
    return null;
  }

  private markAbortedRun(callId: string, runId: string): void {
    if (!runId) return;
    let set = this.abortedRuns.get(callId);
    if (!set) { set = new Set(); this.abortedRuns.set(callId, set); }
    set.add(runId);
    if (set.size > 50) {
      const first = set.values().next().value;
      if (first) set.delete(first);
    }
  }

  private onAgentEvent(scope: "chat" | "group", targetId: string, runId: string, type: string, payload: Record<string, unknown>): void {
    const state = this.findActiveTurn(scope, targetId);
    if (!state || state.finished) return;
    if (runId && this.abortedRuns.get(state.call.id)?.has(runId)) return;
    if (scope === "chat") {
      if (runId) {
        if (!state.runId && state.phase === "starting") state.runId = runId;
        if (state.runId && state.runId !== runId) return;
      }
    } else {
      this.onGroupAgentEvent(state, runId, type, payload);
      return;
    }
    if (type === "text_delta") {
      const delta = String(payload.delta || "");
      if (!delta) return;
      state.sawTextDelta = true;
      state.assistantText += delta;
      this.emitCall(state.call.id, { type: "assistant_delta", turnId: state.turnId, delta });
      if (state.toolSafeSpeech) {
        if (!state.toolSeen && !state.speakAfterTool) state.preToolText += delta;
        else if (state.speakAfterTool) { state.sawTextAfterTool = true; this.appendSpeak(state, delta); }
      } else {
        this.appendSpeak(state, delta);
      }
      return;
    }
    if (type === "tool_start") {
      if (state.toolSafeSpeech) {
        state.toolSeen = true;
        state.speakAfterTool = false;
        state.speakBuffer = "";
        this.cancelSpeech(state);
      }
      return;
    }
    if (type === "tool_end") {
      if (state.toolSafeSpeech) state.speakAfterTool = true;
      return;
    }
    if (type === "thinking_delta" || type === "session" || type === "run_start" || type === "member_start" || type === "files_synced") {
      return;
    }
    if (type === "message") {
      const msg: any = payload.message;
      const text = messageText(msg);
      if (text) state.finalText = text;
      if (msg?.status) state.finalStatus = String(msg.status);
      if (msg?.error) state.error = String(msg.error);
      return;
    }
    if (type === "member_end") {
      if (payload.status) state.finalStatus = String(payload.status);
      return;
    }
    if (type === "member_error" || type === "error") {
      state.error = String(payload.error || payload.message || "Agent 执行失败");
      if (type === "member_error") state.finalStatus = "error";
      this.emitCall(state.call.id, { type: "error", turnId: state.turnId, message: state.error });
      return;
    }
    if (type === "run_end") {
      if (payload.status) state.finalStatus = String(payload.status);
      if (payload.error) state.error = String(payload.error);
      void this.finalizeTurn(state);
    }
  }

  private getGroupReply(state: TurnState, key: string, info: { agentId?: unknown; agentName?: unknown; messageId?: unknown }): GroupReplyState {
    const agentId = typeof info.agentId === "string" ? info.agentId : "";
    const messageId = typeof info.messageId === "string" ? info.messageId : "";
    const agentName = typeof info.agentName === "string" ? info.agentName : "";
    let reply = state.groupReplies.get(key);
    if (!reply) {
      const resolvedAgentId = agentId || (key.startsWith("gmsg") ? "" : key);
      const agent = resolvedAgentId ? this.agents.getAgent(resolvedAgentId) : null;
      reply = {
        id: key,
        agentId: resolvedAgentId,
        agentName: agentName || agent?.name || resolvedAgentId || "Agent",
        messageId: messageId || (key.startsWith("gmsg") ? key : ""),
        text: "",
        finalText: "",
        finalStatus: "done",
        error: "",
        started: false,
        ended: false,
        toolSafe: resolvedAgentId ? this.isToolAgent(resolvedAgentId) : false,
        toolSeen: false,
        speakAfterTool: false,
        sawTextAfterTool: false,
        preToolText: "",
        postToolText: "",
        speakBuffer: "",
        sawTextDelta: false,
        speechDone: false,
        order: 0,
        chunkCount: 0,
      };
      state.groupReplies.set(key, reply);
    } else {
      if (!reply.agentId && agentId) {
        reply.agentId = agentId;
        reply.toolSafe = this.isToolAgent(agentId);
      }
      if (agentName) reply.agentName = agentName;
      if (!reply.messageId && messageId) reply.messageId = messageId;
    }
    return reply;
  }

  private onGroupAgentEvent(state: TurnState, runId: string, type: string, payload: Record<string, unknown>): void {
    if (runId) {
      if (!state.runId && state.phase === "starting") state.runId = runId;
      if (state.runId && state.runId !== runId) return;
    }
    if (type === "run_start" || type === "session" || type === "thinking_delta" || type === "files_synced") return;
    if (type === "message") {
      const msg: any = payload.message;
      if (!msg) return;
      if (msg.senderType && msg.senderType !== "agent") return;
      const messageId = String(msg.id || payload.messageId || "");
      const agentId = String(msg.agentId || payload.agentId || "");
      const key = messageId || agentId;
      if (!key) return;
      const reply = this.getGroupReply(state, key, { agentId, agentName: msg.senderName || payload.agentName, messageId });
      const text = messageText(msg);
      if (text) reply.finalText = text;
      if (msg.status) reply.finalStatus = String(msg.status);
      if (msg.error) reply.error = String(msg.error);
      if (!reply.ended) {
        reply.ended = true;
        reply.order = reply.order || ++state.groupReplySeq;
        this.finalizeGroupReplySpeech(state, reply);
      }
      return;
    }
    if (type === "member_error") {
      const agentId = typeof payload.agentId === "string" ? payload.agentId : "";
      const messageId = typeof payload.messageId === "string" ? payload.messageId : "";
      const key = messageId || agentId;
      const error = String(payload.error || payload.message || "Agent 执行失败");
      if (key) {
        const reply = this.getGroupReply(state, key, { agentId, agentName: payload.agentName, messageId });
        reply.error = error;
        reply.finalStatus = "error";
        if (!reply.ended) {
          reply.ended = true;
          reply.order = reply.order || ++state.groupReplySeq;
          this.finalizeGroupReplySpeech(state, reply);
        }
        this.emitCall(state.call.id, {
          type: "reply_end", turnId: state.turnId, replyId: reply.id, agentId: reply.agentId, agentName: reply.agentName,
          status: reply.finalStatus, error: reply.error, text: reply.finalText || reply.text,
        });
      }
      state.error = error;
      this.emitCall(state.call.id, { type: "error", turnId: state.turnId, agentId: agentId || undefined, message: error });
      return;
    }
    if (type === "error") {
      const error = String(payload.error || payload.message || "Agent 执行失败");
      state.error = error;
      this.emitCall(state.call.id, { type: "error", turnId: state.turnId, message: error });
      return;
    }
    if (type === "run_end") {
      for (const reply of state.groupReplies.values()) {
        if (!reply.speechDone) {
          if (!reply.ended) {
            reply.ended = true;
            reply.order = reply.order || ++state.groupReplySeq;
          }
          this.finalizeGroupReplySpeech(state, reply);
        }
      }
      void this.finalizeTurn(state);
      return;
    }
    const messageId = typeof payload.messageId === "string" ? payload.messageId : "";
    const agentId = typeof payload.agentId === "string" ? payload.agentId : "";
    const key = messageId || agentId;
    if (type === "member_start") {
      if (!key) return;
      const reply = this.getGroupReply(state, key, { agentId, agentName: payload.agentName, messageId });
      reply.started = true;
      state.activeGroupReplyId = reply.id;
      this.emitCall(state.call.id, {
        type: "reply_start", turnId: state.turnId, replyId: reply.id, agentId: reply.agentId,
        agentName: reply.agentName, messageId: reply.messageId,
      });
      return;
    }
    if (type === "member_end") {
      if (!key) return;
      const reply = this.getGroupReply(state, key, { agentId, agentName: payload.agentName, messageId });
      if (payload.status) reply.finalStatus = String(payload.status);
      if (!reply.ended) {
        reply.ended = true;
        reply.order = reply.order || ++state.groupReplySeq;
        this.finalizeGroupReplySpeech(state, reply);
      }
      this.emitCall(state.call.id, {
        type: "reply_end", turnId: state.turnId, replyId: reply.id, agentId: reply.agentId, agentName: reply.agentName,
        status: reply.finalStatus || (reply.error ? "error" : "done"), error: reply.error || undefined,
        text: reply.finalText || reply.text,
      });
      return;
    }
    if (type === "text_delta") {
      if (!key) return;
      const delta = String(payload.delta || "");
      if (!delta) return;
      const reply = this.getGroupReply(state, key, { agentId, agentName: payload.agentName, messageId });
      reply.sawTextDelta = true;
      reply.text += delta;
      this.emitCall(state.call.id, {
        type: "assistant_delta", turnId: state.turnId, replyId: reply.id, agentId: reply.agentId, agentName: reply.agentName, delta,
      });
      this.appendGroupSpeak(state, reply, delta);
      return;
    }
    if (type === "tool_start") {
      if (!key) return;
      const reply = this.getGroupReply(state, key, { agentId, agentName: payload.agentName, messageId });
      if (reply.toolSafe) {
        reply.toolSeen = true;
        reply.speakAfterTool = false;
        reply.speakBuffer = "";
      }
      return;
    }
    if (type === "tool_end") {
      if (!key) return;
      const reply = this.getGroupReply(state, key, { agentId, agentName: payload.agentName, messageId });
      if (reply.toolSafe) reply.speakAfterTool = true;
      return;
    }
  }

  private appendGroupSpeak(state: TurnState, reply: GroupReplyState, delta: string): void {
    if (reply.toolSafe) {
      if (!reply.toolSeen && !reply.speakAfterTool) {
        reply.preToolText += delta;
        return;
      }
      if (reply.speakAfterTool) {
        reply.sawTextAfterTool = true;
        reply.postToolText += delta;
      } else {
        return;
      }
    }
    // Parallel replies buffer until each reply completes so speech follows the actual reply order.
    if (state.groupMode === "parallel") return;
    this.appendGroupSpeakBuffer(state, reply, delta);
  }

  private appendGroupSpeakBuffer(state: TurnState, reply: GroupReplyState, delta: string): void {
    reply.speakBuffer += delta;
    const meta = { agentId: reply.agentId, agentName: reply.agentName, replyId: reply.id };
    for (;;) {
      const firstChunk = reply.chunkCount === 0;
      const idx = findSpeakSplit(reply.speakBuffer, firstChunk);
      if (idx < 0) break;
      const chunk = reply.speakBuffer.slice(0, idx + 1).trim();
      reply.speakBuffer = reply.speakBuffer.slice(idx + 1);
      if (chunk.replace(/[\s\p{P}\p{S}]/gu, "")) {
        reply.chunkCount++;
        this.enqueueSpeak(state, chunk, meta);
      }
    }
  }

  private finalizeGroupReplySpeech(state: TurnState, reply: GroupReplyState): void {
    if (reply.speechDone || state.aborted) return;
    reply.speechDone = true;
    const finalText = reply.finalText || reply.text || "";
    const replyStatus = reply.finalStatus || (reply.error ? "error" : "done");
    if (replyStatus === "error" || replyStatus === "aborted") return;
    if (state.groupMode === "parallel") {
      let text = finalText;
      if (reply.toolSafe) {
        if (!reply.toolSeen) text = reply.preToolText || finalText;
        else if (reply.sawTextAfterTool) text = reply.postToolText || finalText;
        else if (finalText) {
          text = reply.preToolText && finalText.startsWith(reply.preToolText)
            ? finalText.slice(reply.preToolText.length).trim()
            : finalText;
        } else {
          text = "";
        }
        text = this.stripLeakedReasoning(text);
      }
      if (text) this.appendGroupSpeakBuffer(state, reply, text);
    } else if (reply.toolSafe) {
      if (!reply.toolSeen) {
        const cleaned = this.stripLeakedReasoning(reply.preToolText || finalText);
        if (cleaned) this.appendGroupSpeakBuffer(state, reply, cleaned);
      } else if (!reply.sawTextAfterTool && finalText) {
        const answerText = reply.preToolText && finalText.startsWith(reply.preToolText)
          ? finalText.slice(reply.preToolText.length).trim()
          : finalText;
        const cleaned = this.stripLeakedReasoning(answerText);
        if (cleaned) this.appendGroupSpeakBuffer(state, reply, cleaned);
      }
    } else if (!reply.sawTextDelta && finalText) {
      this.appendGroupSpeakBuffer(state, reply, finalText);
    }
    const remaining = reply.speakBuffer.trim();
    if (remaining) {
      reply.speakBuffer = "";
      if (/[\p{L}\p{N}]/u.test(remaining)) {
        this.enqueueSpeak(state, remaining, { agentId: reply.agentId, agentName: reply.agentName, replyId: reply.id });
      }
    }
  }

  private singleSpeakMeta(state: TurnState): { agentId: string; agentName: string } {
    const agentId = state.call.agent_id;
    return { agentId, agentName: this.agents.getAgent(agentId)?.name || agentId || "" };
  }

  private appendSpeak(state: TurnState, delta: string): void {
    state.speakBuffer += delta;
    const meta = this.singleSpeakMeta(state);
    for (;;) {
      const firstChunk = state.ttsSeq === 0;
      const idx = findSpeakSplit(state.speakBuffer, firstChunk);
      if (idx < 0) break;
      const chunk = state.speakBuffer.slice(0, idx + 1).trim();
      state.speakBuffer = state.speakBuffer.slice(idx + 1);
      if (chunk.replace(/[\s\p{P}\p{S}]/gu, "")) this.enqueueSpeak(state, chunk, meta);
    }
  }

  private enqueueSpeak(state: TurnState, rawText: string, meta?: { agentId?: string; agentName?: string; replyId?: string }): void {
    const text = rawText.trim();
    if (!text) return;
    const seq = ++state.ttsSeq;
    state.ttsQueue.push({ seq, text, agentId: meta?.agentId, agentName: meta?.agentName, replyId: meta?.replyId });
    this.pumpTts(state);
  }

  private pumpTts(state: TurnState): void {
    while (state.ttsActive < 4 && state.ttsQueue.length && !state.aborted) {
      const job = state.ttsQueue.shift()!;
      const epoch = state.ttsEpoch;
      state.ttsActive++;
      void (async () => {
        try {
          if (state.aborted || epoch !== state.ttsEpoch) return;
          const call = this.getCallRow(state.call.id);
          if (!call || call.status !== "active") return;
          const audio = await this.tts.synthesizeReliable(state.user.id, job.text, call.voice_provider, call.voice_id, state.ttsAbort.signal);
          if (state.aborted || epoch !== state.ttsEpoch) return;
          state.ttsBuffered.set(job.seq, {
            mime: audio.mime, buffer: audio.buffer,
            agentId: job.agentId, agentName: job.agentName, replyId: job.replyId,
          });
          this.flushTts(state);
        } catch (e) {
          if (!state.aborted && epoch === state.ttsEpoch) {
            if ((e as any)?.code === "EMPTY_SPEECH") {
              // Nothing speakable in this fragment (punctuation/markdown only): skip it silently.
              state.ttsBuffered.set(job.seq, {
                mime: "", buffer: Buffer.alloc(0),
                agentId: job.agentId, agentName: job.agentName, replyId: job.replyId,
              });
              this.flushTts(state);
              return;
            }
            state.ttsBuffered.set(job.seq, {
              mime: "", buffer: Buffer.alloc(0),
              agentId: job.agentId, agentName: job.agentName, replyId: job.replyId,
            });
            this.emitCall(state.call.id, { type: "warning", turnId: state.turnId, code: "TTS_FAILED", message: `语音合成失败：${String((e as Error)?.message || e)}` });
            this.flushTts(state);
          }
        } finally {
          state.ttsActive--;
          this.pumpTts(state);
          this.notifyTtsIdle(state);
        }
      })();
    }
    this.notifyTtsIdle(state);
  }

  private cancelSpeech(state: TurnState): void {
    try { state.ttsAbort.abort(); } catch { /* ignore */ }
    state.ttsAbort = new AbortController();
    state.ttsEpoch++;
    state.ttsQueue = [];
    state.ttsBuffered.clear();
    state.ttsSeq = 0;
    state.ttsEmitSeq = 1;
    for (const reply of state.groupReplies.values()) {
      reply.speakBuffer = "";
      reply.speechDone = true;
    }
    this.emitCall(state.call.id, { type: "audio_cancel", turnId: state.turnId });
  }

  private flushTts(state: TurnState): void {
    for (;;) {
      const item = state.ttsBuffered.get(state.ttsEmitSeq);
      if (!item) break;
      state.ttsBuffered.delete(state.ttsEmitSeq);
      const seq = state.ttsEmitSeq;
      state.ttsEmitSeq++;
      if (item.buffer.length) {
        this.emitCall(state.call.id, {
          type: "audio", turnId: state.turnId, seq, mime: item.mime, data: item.buffer.toString("base64"),
          agentId: item.agentId || undefined, agentName: item.agentName || undefined, replyId: item.replyId || undefined,
        });
      }
    }
  }

  private notifyTtsIdle(state: TurnState): void {
    if (state.ttsQueue.length || state.ttsActive > 0) return;
    const waiters = state.ttsIdleWaiters;
    state.ttsIdleWaiters = [];
    for (const resolve of waiters) {
      try { resolve(); } catch { /* ignore */ }
    }
  }

  private async waitTtsIdle(state: TurnState): Promise<void> {
    if (!state.ttsQueue.length && state.ttsActive === 0 && state.ttsBuffered.size === 0) return;
    await new Promise<void>((resolve) => { state.ttsIdleWaiters.push(resolve); });
  }

  private async describeFrame(user: UserPublic, call: CallRow, question: string, frame: FrameData): Promise<{ ok: boolean; text: string; error?: string }> {
    const llm = this.agents.resolveAgentLlm(user.id, call.agent_id);
    if (!llm) return { ok: false, text: "", error: "该 Agent 未配置 Nexus 大模型" };
    const base = llm.baseUrl.replace(/\/+$/, "");
    if (!base) return { ok: false, text: "", error: "该 Agent 的模型未配置 Base URL" };
    const dataUrl = `data:${frame.mime || "image/jpeg"};base64,${frame.buffer.toString("base64")}`;
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(llm.apiKey ? { authorization: `Bearer ${llm.apiKey}` } : {}) },
        body: JSON.stringify({
          model: llm.model,
          messages: [{
            role: "user",
            content: [
              { type: "text", text: `请查看这张实时画面，并用简洁中文回答用户的问题或描述画面中与问题相关的关键内容。\n用户问题：${question || "请描述当前画面"}` },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          }],
          max_tokens: 600,
          temperature: 0.3,
          stream: false,
        }),
        signal: AbortSignal.timeout(30000),
      });
      const text = await res.text();
      if (!res.ok) return { ok: false, text: "", error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
      let content = "";
      try {
        const j = JSON.parse(text);
        const c = j?.choices?.[0]?.message?.content;
        if (typeof c === "string") content = c;
        else if (Array.isArray(c)) content = c.map((p: any) => typeof p === "string" ? p : (typeof p?.text === "string" ? p.text : "")).filter(Boolean).join("\n");
      } catch {
        content = text;
      }
      content = content.trim();
      if (!content) return { ok: false, text: "", error: "模型未返回画面描述" };
      return { ok: true, text: content };
    } catch (e) {
      return { ok: false, text: "", error: String((e as Error)?.message || e) };
    }
  }

  private async finalizeTurn(state: TurnState, override: { status?: string; error?: string } = {}): Promise<void> {
    if (state.finished) return;
    state.finished = true;
    if (override.error) state.error = override.error;
    if (override.status) state.finalStatus = override.status;
    let repliesOut: any[] | undefined;
    let status: string;
    if (state.call.scope === "group") {
      const replies = Array.from(state.groupReplies.values());
      if (!state.aborted) {
        for (const reply of replies) {
          if (!reply.speechDone) {
            if (!reply.ended) {
              reply.ended = true;
              reply.order = reply.order || ++state.groupReplySeq;
            }
            this.finalizeGroupReplySpeech(state, reply);
          }
        }
      }
      const ordered = replies.slice().sort((a, b) => {
        const ao = a.order || Number.MAX_SAFE_INTEGER;
        const bo = b.order || Number.MAX_SAFE_INTEGER;
        return ao - bo;
      });
      repliesOut = ordered.map((r) => ({
        id: r.id,
        agentId: r.agentId,
        agentName: r.agentName,
        messageId: r.messageId,
        text: r.finalText || r.text || "",
        status: state.aborted ? "aborted" : (r.finalStatus || (r.error ? "error" : "done")),
        error: r.error || undefined,
      }));
      state.assistantText = ordered.map((r) => r.text || r.finalText || "").filter(Boolean).join("\n\n");
      state.finalText = ordered.map((r) => r.finalText || r.text || "").filter(Boolean).join("\n\n");
      if (state.aborted) {
        status = "aborted";
      } else if (override.status) {
        status = override.status;
      } else {
        const doneCount = ordered.filter((r) => (r.finalStatus || (r.error ? "error" : "done")) === "done" && String(r.finalText || r.text || "").trim()).length;
        const errorCount = ordered.filter((r) => r.finalStatus === "error" || r.error).length;
        if (!ordered.length) status = state.error ? "error" : "done";
        else if (doneCount > 0) status = "done";
        else if (errorCount > 0) status = "error";
        else status = state.finalStatus || (state.error ? "error" : "done");
      }
      state.finalStatus = status;
    } else {
      if (!state.finalText && state.assistantText) state.finalText = state.assistantText;
      status = state.aborted ? "aborted" : (state.finalStatus || (state.error ? "error" : "done"));
      if (!state.aborted && status === "done") {
        if (state.toolSafeSpeech) {
          if (!state.toolSeen) {
            const cleaned = this.stripLeakedReasoning(state.preToolText);
            if (cleaned) this.appendSpeak(state, cleaned);
          } else if (!state.sawTextAfterTool && state.finalText) {
            const answerText = state.preToolText && state.finalText.startsWith(state.preToolText)
              ? state.finalText.slice(state.preToolText.length).trim()
              : state.finalText;
            const cleaned = this.stripLeakedReasoning(answerText);
            if (cleaned) this.appendSpeak(state, cleaned);
          }
        } else if (!state.sawTextDelta && state.finalText) {
          this.appendSpeak(state, state.finalText);
        }
        const remaining = state.speakBuffer.trim();
        if (remaining) {
          state.speakBuffer = "";
          if (/[\p{L}\p{N}]/u.test(remaining)) this.enqueueSpeak(state, remaining, this.singleSpeakMeta(state));
        }
      }
    }
    if (!state.aborted) {
      try { await this.waitTtsIdle(state); } catch { /* ignore */ }
    }
    const finalText = state.finalText || state.assistantText || "";
    try {
      this.db.run(
        "UPDATE realtime_turns SET assistant_text = ?, replies_json = ?, status = ?, error = ?, frame_path = ?, vision_text = ?, updated_at = ? WHERE id = ?",
        finalText, repliesOut ? JSON.stringify(repliesOut) : "", status, state.error || "", state.framePath || "", state.visionText || "", nowIso(), state.turnId,
      );
    } catch { /* ignore */ }
    this.emitCall(state.call.id, {
      type: "assistant_message",
      turnId: state.turnId,
      text: finalText,
      replies: repliesOut,
      status,
      error: state.error || undefined,
    });
    this.emitCall(state.call.id, {
      type: "turn_end",
      turnId: state.turnId,
      status,
      text: finalText,
      replies: repliesOut,
      error: state.error || undefined,
    });
    this.emitCall(state.call.id, { type: "status", stage: "idle" });
    this.touchCall(state.call.id);
    state.resolveDone();
  }

  private async interruptActiveTurn(callId: string, emitEvent: boolean): Promise<void> {
    const state = this.activeTurns.get(callId);
    if (!state || state.finished) return;
    state.aborted = true;
    state.phase = "aborting";
    state.finalStatus = "aborted";
    // Remember the old run id so late events from an aborted agent never leak into the next turn.
    const oldRunId = state.runId;
    if (oldRunId) this.markAbortedRun(callId, oldRunId);
    try {
      if (state.call.scope === "chat") this.chat.abortRun(state.call.target_id);
      else this.groups.abortGroup(state.call.target_id);
    } catch { /* ignore */ }
    if (emitEvent) {
      this.cancelSpeech(state);
      this.emitCall(callId, { type: "interrupted", turnId: state.turnId });
    }
    // Finish the aborted turn immediately instead of waiting for the agent process to exit:
    // a new utterance can start right away while the old run is still winding down in the background.
    await this.finalizeTurn(state, { status: "aborted" });
  }

  private async endCallInternal(call: CallRow, reason: string): Promise<void> {
    if (call.status !== "active") return;
    await this.interruptActiveTurn(call.id, false);
    const now = nowIso();
    this.db.run("UPDATE realtime_calls SET status = 'ended', ended_at = ?, end_reason = ?, updated_at = ? WHERE id = ?", now, reason, now, call.id);
    try {
      this.db.run("UPDATE realtime_call_participants SET status = 'left', left_at = ?, last_seen_at = ?, camera_enabled = 0 WHERE call_id = ? AND status = 'active'", now, now, call.id);
    } catch { /* ignore */ }
    this.abortedRuns.delete(call.id);
    for (const key of Array.from(this.latestUtteranceSeq.keys())) {
      if (key === call.id || key.startsWith(`${call.id}:`)) this.latestUtteranceSeq.delete(key);
    }
    const updated = this.getCallRow(call.id);
    this.latestFrames.delete(call.id);
    for (const key of Array.from(this.latestFrames.keys())) {
      if (key.startsWith(`${call.id}:`)) this.latestFrames.delete(key);
    }
    this.audit?.log({ id: call.user_id, username: "" }, "realtime.call.end", "realtime_call", call.id, { reason });
    if (updated) this.emitCall(call.id, { type: "call_end", reason, call: this.publicCall(updated) });
    const set = this.conns.get(call.id);
    if (set) {
      for (const item of Array.from(set)) {
        try { item.conn.close(1000, reason); } catch { /* ignore */ }
      }
      this.conns.delete(call.id);
    }
  }

  private async checkTimeouts(): Promise<void> {
    try {
      const cfg = this.tts.getRealtimeConfig();
      const rows = this.db.all<any>("SELECT * FROM realtime_calls WHERE status = 'active'");
      const now = Date.now();
      for (const row of rows) {
        const call = row as CallRow;
        const started = Date.parse(call.started_at || "") || now;
        const last = Date.parse(call.last_activity_at || "") || started;
        // Server turns cover generation and synthesis. Clients refresh last_activity_at
        // while playing queued audio after turn_end and once more when playback stops.
        const agentReplying = this.activeTurns.has(call.id)
          || (call.scope === "chat" ? this.chat.hasActiveRun(call.target_id) : this.groups.hasActiveRun(call.target_id));
        if (agentReplying) this.touchCall(call.id);
        const idleMinutes = this.tts.getUserRealtimeIdleMinutes(String(call.user_id || ""));
        if (cfg.maxCallMinutes > 0 && now - started > cfg.maxCallMinutes * 60 * 1000) {
          await this.endCallInternal(call, "max_duration");
        } else if (!agentReplying && idleMinutes > 0 && now - last > idleMinutes * 60 * 1000) {
          await this.endCallInternal(call, "idle_timeout");
        }
      }
    } catch { /* ignore timer errors */ }
  }

  private dispose(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    try {
      const now = nowIso();
      this.db.run("UPDATE realtime_calls SET status = 'ended', ended_at = ?, end_reason = 'plugin_disabled', updated_at = ? WHERE status = 'active'", now, now);
    } catch { /* ignore */ }
    for (const d of this.disposers) { try { d(); } catch { /* ignore */ } }
    this.disposers = [];
    for (const set of this.conns.values()) {
      for (const item of set) { try { item.conn.close(1001, "shutdown"); } catch { /* ignore */ } }
    }
    this.conns.clear();
    this.httpSinks.clear();
    this.latestFrames.clear();
    this.abortedRuns.clear();
    this.latestUtteranceSeq.clear();
  }
}

export default RealtimeService;
