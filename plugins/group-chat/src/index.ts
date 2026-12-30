import { LiveInput } from "@nexus/plugin-agents/adapters";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { Context, Service } from "@deepseek-ai/cordis";
import type { AgentDefinition, UserPublic } from "@nexus/contracts";
import { HttpError, asString, isRecord, newId, nowIso, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";
import type { AgentsService } from "@nexus/plugin-agents";
import { mimeFor, type FilesService } from "@nexus/plugin-files";
import type { AgentStreamEvent } from "@nexus/plugin-agents/adapters";

declare module "@deepseek-ai/cordis" {
  interface Context {
    groups: GroupChatService;
  }
}

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
}
interface RbacLike {
  canUseAgent(user: UserPublic, agentId: string): boolean;
}
interface ActiveGroupRun {
  runId: string;
  live?: LiveInput;
  controller: AbortController;
  ownerUserId: string;
  triggerMessageId?: string;
  contextTriggerMessageIds?: string[];
}

type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "file"; id: string; name: string; mime: string; size: number; path: string }
  | { type: "toolCall"; id: string; name: string; args: unknown; output?: string; isError?: boolean };

function parseBlocks(s: any): Block[] {
  try {
    const v = JSON.parse(s || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function blocksText(blocks: Block[]): string {
  return blocks.map((b) => {
    if (!b) return "";
    if (b.type === "text") return b.text || "";
    if (b.type === "file") return String(b.id || "").startsWith("ws:") ? `[工作区文件: ${b.path}]` : `[附件: ${b.name} (${b.path})]`;
    return "";
  }).filter(Boolean).join("\n");
}
function rowToGroup(r: any) {
  return {
    id: String(r.id),
    ownerUserId: String(r.owner_user_id),
    title: String(r.title || "群聊"),
    mode: r.mode === "parallel" ? "parallel" : "sequential",
    shareContext: Number(r.share_context) !== 0,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}
function rowToMember(r: any) {
  let config: Record<string, unknown> = {};
  try { config = JSON.parse(r.config_json || "{}"); } catch { config = {}; }
  return {
    groupId: String(r.group_id),
    type: String(r.member_type),
    id: String(r.member_id),
    displayName: String(r.display_name || r.member_id),
    config,
    orderIndex: Number(r.order_index || 0),
    addedAt: String(r.added_at),
  };
}
function mentionsAnyName(text: string, rawNames: Array<string | null | undefined>): boolean {
  const hay = String(text || "").toLowerCase();
  if (!hay.includes("@")) return false;
  const names = new Set<string>();
  for (const raw of rawNames) {
    if (!raw) continue;
    const name = String(raw).trim();
    if (!name) continue;
    names.add(name.toLowerCase());
    const compact = name.replace(/\s+/g, "");
    if (compact) names.add(compact.toLowerCase());
  }
  for (const name of names) {
    const token = `@${name}`;
    let idx = hay.indexOf(token);
    while (idx >= 0) {
      const after = hay[idx + token.length] || "";
      if (!after || !/[a-z0-9_\u4e00-\u9fa5]/i.test(after)) return true;
      idx = hay.indexOf(token, idx + 1);
    }
  }
  return false;
}

/** True when the trigger text @mentions this agent (by display name, agent name or id). */
function isAgentMentioned(text: string, member: any, agent?: AgentDefinition | null, alias?: string): boolean {
  return mentionsAnyName(text, [member?.displayName, agent?.name, member?.id, agent?.id, alias]);
}

/** True when the trigger text @mentions this Nexus user member (display name or username). */
function isUserMentioned(text: string, member: any, user?: any): boolean {
  return mentionsAnyName(text, [member?.displayName, user?.display_name, user?.username, member?.id]);
}

function rowToGroupMessage(r: any) {
  return {
    id: String(r.id),
    groupId: String(r.group_id),
    senderType: String(r.sender_type),
    senderId: String(r.sender_id || ""),
    senderName: String(r.sender_name || ""),
    content: parseBlocks(r.content_json).filter(b=>b.type!=='thinking').map(b=>b.type==='toolCall'?{...b,args:{},output:''}:b),
    status: String(r.status || "done"),
    error: r.error ?? null,
    agentId: r.agent_id ?? null,
    snapshotId: r.snapshot_id ?? null,
    runId: r.run_id ?? null,
    createdAt: String(r.created_at),
  };
}

function realtimeCallActive(db: any, scope: string, targetId: string): boolean {
  try {
    return !!db.get("SELECT id FROM realtime_calls WHERE scope = ? AND target_id = ? AND status = 'active' LIMIT 1", scope, targetId);
  } catch {
    return false;
  }
}

export class GroupChatService extends Service {
  static inject = ["db", "http", "auth", "rbac", "agents", "files"] as string[];
  private activeRuns = new Map<string, ActiveGroupRun>();
  private subscribers = new Map<string, Set<any>>();
  private messageListeners = new Set<(groupId: string, message: any) => void>();
  private eventListeners = new Set<(groupId: string, type: string, payload: Record<string, unknown>) => void>();
  private promptOverrides = new Map<string, string>();

  onMessage(listener: (groupId: string, message: any) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  /** Subscribe to all group run events. */
  onGroupEvent(listener: (groupId: string, type: string, payload: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  hasActiveRun(groupId: string): boolean {
    return this.activeRuns.has(groupId);
  }

  private mentionedAgentsFor(groupId: string, text: string, actorUserId?: string): any[] {
    const members = this.db.all<any>("SELECT * FROM group_members WHERE group_id = ? AND member_type = 'agent' ORDER BY order_index ASC, added_at ASC", groupId).map(rowToMember);
    const aliasRows = actorUserId ? this.db.all<any>("SELECT agent_id, alias FROM user_agent_settings WHERE user_id = ? AND alias != ''", actorUserId) : [];
    const aliasByAgent = new Map(aliasRows.map((r: any) => [String(r.agent_id), String(r.alias)]));
    return members.filter((m: any) => isAgentMentioned(text, m, this.agents.getAgent(m.id), aliasByAgent.get(String(m.id))));
  }

  private mentionedUsersFor(groupId: string, text: string): any[] {
    const members = this.db.all<any>("SELECT * FROM group_members WHERE group_id = ? AND member_type = 'user' ORDER BY order_index ASC, added_at ASC", groupId).map(rowToMember);
    return members.filter((m: any) => isUserMentioned(text, m, this.db.get<any>("SELECT id, username, display_name FROM users WHERE id = ?", m.id)));
  }

  /**
   * Append a message from an external channel (e.g. WeChat) as a channel_contact member.
   * trigger: "auto" runs the group as usual (no @mention → all agents per mode), "mentioned" only runs
   * when the text @mentions a group agent (otherwise the message is only recorded), "never" only records.
   */
  submitExternalMessage(groupId: string, contact: { id: string; name: string }, text: string, channelId?: string, options?: { trigger?: "auto" | "mentioned" | "never"; files?: Array<{ path: string; name: string; mime: string; size: number }> }): { message: any; queued: boolean; steered?: boolean; runId?: string } {
    const groupRow = this.db.get<any>("SELECT * FROM group_sessions WHERE id = ?", groupId);
    if (!groupRow) throw new HttpError(404, "GROUP_NOT_FOUND", "Group not found");
    // Ensure the channel contact is a group member so it appears in the member list.
    const exists = this.db.get<any>("SELECT 1 AS ok FROM group_members WHERE group_id = ? AND member_type = 'channel_contact' AND member_id = ?", groupId, contact.id);
    if (!exists) {
      const order = Number(this.db.get<any>("SELECT COALESCE(MAX(order_index), 0) AS m FROM group_members WHERE group_id = ?", groupId)?.m || 0) + 1;
      this.db.run(
        "INSERT OR IGNORE INTO group_members (group_id, member_type, member_id, display_name, config_json, order_index, added_at) VALUES (?, 'channel_contact', ?, ?, ?, ?, ?)",
        groupId, contact.id, contact.name, JSON.stringify({ channelId: channelId || null }), order, nowIso(),
      );
    }
    const triggerMode = options?.trigger || "auto";
    const ownerUserId = String(groupRow.owner_user_id);
    const mentionedAgents = this.mentionedAgentsFor(groupId, text, ownerUserId);
    const mentionedUsers = this.mentionedUsersFor(groupId, text);
    // A message that @mentions user member(s) only (no agent) is addressed to those users, so agents stay silent.
    const addressedToUser = mentionedUsers.length > 0 && mentionedAgents.length === 0;
    const recordOnly = triggerMode === "never" || (triggerMode === "mentioned" && !mentionedAgents.length) || addressedToUser;
    const msgId = newId("gmsg");
    const now = nowIso();
    const running = recordOnly ? false : this.activeRuns.has(groupId);
    const blocks: Block[] = [{ type: "text", text }];
    for (const f of options?.files || []) {
      if (!f || !f.path) continue;
      blocks.push({
        type: "file", id: `ws:${f.path}`, name: String(f.name || basename(f.path)),
        mime: String(f.mime || mimeFor(f.path)), size: Number(f.size || 0), path: String(f.path),
      });
    }
    this.db.run(
      "INSERT INTO group_messages (id, group_id, sender_type, sender_id, sender_name, content_json, status, created_at) VALUES (?, ?, 'channel_contact', ?, ?, ?, ?, ?)",
      msgId, groupId, contact.id, contact.name, JSON.stringify(blocks), running ? "queued" : "done", now,
    );
    this.db.run("UPDATE group_sessions SET updated_at = ? WHERE id = ?", now, groupId);
    const message = rowToGroupMessage(this.db.get<any>("SELECT * FROM group_messages WHERE id = ?", msgId));
    this.emitGroupEvent(groupId, "message", { message });
    if (recordOnly) return { message, queued: false };
    if (running) return { message, queued: true, steered: false };
    const runId = newId("grun");
    const controller = new AbortController();
    this.activeRuns.set(groupId, { runId, controller, ownerUserId: groupRow.owner_user_id, triggerMessageId: msgId, contextTriggerMessageIds: [] });
    const owner = this.db.get<any>("SELECT * FROM users WHERE id = ?", groupRow.owner_user_id);
    void this.executeGroupBatch(rowToGroup(groupRow), owner, msgId, runId, controller);
    return { message, queued: false, runId };
  }

  constructor(ctx: Context) {
    super(ctx, "groups");
    const http = ctx.http as HttpServer;
    try {
      this.db.run("UPDATE group_messages SET status = 'error', error = COALESCE(error, '服务重启，执行已中断') WHERE status = 'streaming'");
    } catch { /* ignore */ }

    http.get("/api/v1/groups", async (rc) => {
      const user = await this.requireUser(rc);
      const rows = this.db.all<any>(
        `SELECT DISTINCT g.* FROM group_sessions g
         LEFT JOIN group_members m ON m.group_id = g.id AND m.member_type = 'user' AND m.member_id = ?
         WHERE g.owner_user_id = ? OR m.member_id IS NOT NULL
         ORDER BY g.updated_at DESC`,
        user.id, user.id,
      );
      rc.sendJson(200, {
        groups: rows.map((r) => ({
          ...rowToGroup(r),
          memberCount: Number(this.db.get<any>("SELECT COUNT(*) AS c FROM group_members WHERE group_id = ?", r.id)?.c || 0),
          running: this.activeRuns.has(String(r.id)),
        })),
      });
    });

    http.post("/api/v1/groups", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const title = body.title === undefined || body.title === "" ? "新群聊" : asString(body.title, "title", { max: 120 });
      const mode = body.mode === "parallel" ? "parallel" : "sequential";
      const shareContext = body.shareContext === false ? 0 : 1;
      const id = newId("grp");
      const now = nowIso();
      this.db.run("INSERT INTO group_sessions (id, owner_user_id, title, mode, share_context, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", id, user.id, title, mode, shareContext, now, now);
      this.db.run("INSERT OR IGNORE INTO group_members (group_id, member_type, member_id, display_name, config_json, order_index, added_at) VALUES (?, 'user', ?, ?, '{}', 0, ?)", id, user.id, user.displayName || user.username, now);
      const members = Array.isArray(body.members) ? body.members : [];
      for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!isRecord(m) || typeof m.type !== "string" || typeof m.id !== "string") continue;
        try {
          this.addMember(user, id, m.type, m.id, m.displayName, i + 1);
        } catch (e) {
          if (e instanceof HttpError && e.code === "ALREADY_MEMBER") continue;
          throw e;
        }
      }
      rc.sendJson(201, { group: this.getGroupDetail(user, id) });
    });

    http.get("/api/v1/groups/:id", async (rc) => {
      const user = await this.requireUser(rc);
      rc.sendJson(200, this.getGroupDetail(user, rc.params.id));
    });

    // Group workspace files (separate from personal workspaces): used by # pickers and media previews.
    http.get("/api/v1/groups/:id/files", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.requireGroupAccess(user, rc.params.id);
      const q = String(rc.query.get("q") || "").trim();
      const files = await this.files.listWorkspaceFiles(`group-${group.id}`, q);
      rc.sendJson(200, { files });
    });

    http.get("/api/v1/groups/:id/files/raw", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.requireGroupAccess(user, rc.params.id);
      const rel = String(rc.query.get("path") || "");
      const abs = await this.files.resolveSafe(`group-${group.id}`, rel);
      const st = await stat(abs).catch(() => null);
      if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
      rc.res.writeHead(200, {
        "content-type": mimeFor(rel),
        "content-length": st.size,
        "content-disposition": `${rc.query.get("download") === "1" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(basename(rel))}`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      createReadStream(abs).pipe(rc.res);
    });

    http.patch("/api/v1/groups/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.requireGroupAccess(user, rc.params.id);
      const isOwner = group.ownerUserId === user.id;
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      if (!isOwner && (body.title !== undefined || body.shareContext !== undefined)) {
        throw new HttpError(403, "FORBIDDEN", "Only group owner can change title or context sharing");
      }
      if (body.title !== undefined) this.db.run("UPDATE group_sessions SET title = ?, updated_at = ? WHERE id = ?", asString(body.title, "title", { min: 1, max: 120 }), nowIso(), group.id);
      if (body.mode !== undefined) {
        if (body.mode !== "sequential" && body.mode !== "parallel") throw new HttpError(400, "VALIDATION_ERROR", "mode must be sequential or parallel");
        this.db.run("UPDATE group_sessions SET mode = ?, updated_at = ? WHERE id = ?", body.mode, nowIso(), group.id);
      }
      if (body.shareContext !== undefined) this.db.run("UPDATE group_sessions SET share_context = ?, updated_at = ? WHERE id = ?", body.shareContext ? 1 : 0, nowIso(), group.id);
      rc.sendJson(200, { group: this.getGroupDetail(user, group.id) });
    });

    http.delete("/api/v1/groups/:id", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.requireOwner(user, rc.params.id);
      this.abortGroup(group.id);
      this.db.run("DELETE FROM group_sessions WHERE id = ?", group.id);
      void this.files.removeSessionWorkspace(`group-${group.id}`, `group-${group.id}`).catch(() => {});
      rc.sendNoContent();
    });

    http.post("/api/v1/groups/:id/fork", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.requireGroupAccess(user, rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body) || typeof body.messageId !== "string" || !body.messageId.trim()) {
        throw new HttpError(400, "VALIDATION_ERROR", "messageId is required");
      }
      const target = this.db.get<any>("SELECT rowid AS _rid, * FROM group_messages WHERE id = ? AND group_id = ? AND active = 1", body.messageId.trim(), group.id);
      if (!target) throw new HttpError(404, "MESSAGE_NOT_FOUND", "Message not found");
      const rows = this.db.all<any>("SELECT * FROM group_messages WHERE group_id = ? AND active = 1 AND rowid <= ? ORDER BY created_at ASC, rowid ASC", group.id, target._rid);
      const members = this.db.all<any>("SELECT * FROM group_members WHERE group_id = ? ORDER BY order_index ASC, added_at ASC", group.id);
      const newGroupId = newId("grp");
      const now = nowIso();
      const title = `${String(group.title || "群聊").slice(0, 110)}（分叉）`;
      this.db.transaction(() => {
        this.db.run(
          "INSERT INTO group_sessions (id, owner_user_id, title, mode, share_context, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          newGroupId, user.id, title, group.mode, group.shareContext ? 1 : 0, now, now,
        );
        this.db.run("INSERT OR IGNORE INTO group_members (group_id, member_type, member_id, display_name, config_json, order_index, added_at) VALUES (?, 'user', ?, ?, '{}', 0, ?)", newGroupId, user.id, user.displayName || user.username, now);
        for (const m of members) {
          const type = String(m.member_type);
          const id = String(m.member_id);
          if (type === "user") {
            if (id === user.id) continue;
            const ok = this.db.get<any>("SELECT 1 AS ok FROM friendships WHERE user_id = ? AND friend_user_id = ?", user.id, id);
            if (!ok) continue;
            this.db.run("INSERT OR IGNORE INTO group_members (group_id, member_type, member_id, display_name, config_json, order_index, added_at) VALUES (?, 'user', ?, ?, '{}', ?, ?)", newGroupId, id, String(m.display_name || id), Number(m.order_index || 0), now);
          } else if (type === "agent") {
            const ag = this.agents.getAgent(id);
            if (!ag || !ag.enabled || !this.rbac.canUseAgent(user, id)) continue;
            this.db.run("INSERT OR IGNORE INTO group_members (group_id, member_type, member_id, display_name, config_json, order_index, added_at) VALUES (?, 'agent', ?, ?, '{}', ?, ?)", newGroupId, id, String(m.display_name || ag.name), Number(m.order_index || 0), now);
          } else if (type === "channel_contact") {
            const contact = this.db.get<any>("SELECT * FROM channel_contacts WHERE id = ?", id);
            if (!contact || (contact.owner_user_id !== user.id && user.role !== "superadmin")) continue;
            this.db.run("INSERT OR IGNORE INTO group_members (group_id, member_type, member_id, display_name, config_json, order_index, added_at) VALUES (?, 'channel_contact', ?, ?, '{}', ?, ?)", newGroupId, id, String(m.display_name || contact.display_name || id), Number(m.order_index || 0), now);
          }
        }
        for (const r of rows) {
          const status = r.status === "streaming" || r.status === "queued" ? "done" : r.status;
          this.db.run(
            "INSERT INTO group_messages (id, group_id, sender_type, sender_id, sender_name, content_json, status, error, agent_id, snapshot_id, active, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, NULL, ?)",
            newId("gmsg"), newGroupId, r.sender_type, r.sender_id, r.sender_name, r.content_json, status, r.error ?? null, r.agent_id ?? null, r.created_at,
          );
        }
      });
      const files=new Set(rows.flatMap(r=>parseBlocks(r.content_json).flatMap(b=>b.type==='file'?[b.path]:[])));
      for (const path of files) await this.files.copyFileToWorkspace(`group-${group.id}`,`group-${newGroupId}`,path,true).catch(()=>{});
      rc.sendJson(201, { group: this.getGroupDetail(user, newGroupId), messageCount: rows.length });
    });

    http.post("/api/v1/groups/:id/members", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.requireOwner(user, rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const member = this.addMember(user, group.id, asString(body.type, "type"), asString(body.id, "id"), body.displayName);
      rc.sendJson(201, { member, group: this.getGroupDetail(user, group.id) });
    });

    http.delete("/api/v1/groups/:id/members/:type/:memberId", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.requireGroupAccess(user, rc.params.id);
      const type = rc.params.type;
      const memberId = rc.params.memberId;
      const isSelfLeave = type === "user" && memberId === user.id && group.ownerUserId !== user.id;
      if (group.ownerUserId !== user.id && !isSelfLeave) throw new HttpError(403, "FORBIDDEN", "Only group owner can remove members");
      if (type === "user" && memberId === group.ownerUserId) throw new HttpError(400, "OWNER_CANNOT_LEAVE", "Group owner cannot be removed");
      const res = this.db.run("DELETE FROM group_members WHERE group_id = ? AND member_type = ? AND member_id = ?", group.id, type, memberId);
      if (res.changes === 0) throw new HttpError(404, "MEMBER_NOT_FOUND", "Member not found");
      if (type === "agent" || type === "user") this.emitGroupEvent(group.id, "members_changed", { groupId: group.id });
      rc.sendJson(200, { group: this.getGroupDetail(user, group.id) });
    });

    http.post("/api/v1/groups/:id/attachments", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.requireGroupAccess(user, rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const name = asString(body.name, "name", { min: 1, max: 200 });
      const safeName = name.replace(/\\/g, "/").split("/").pop()!.replace(/[\0<>:"|?*]/g, "_") || "file.bin";
      const mime = typeof body.mime === "string" && body.mime ? body.mime.slice(0, 120) : "application/octet-stream";
      if (typeof body.dataBase64 !== "string") throw new HttpError(400, "VALIDATION_ERROR", "dataBase64 is required");
      const buf = Buffer.from(body.dataBase64.replace(/^data:[^,]*,/, ""), "base64");
      if (buf.length > 32 * 1024 * 1024) throw new HttpError(413, "FILE_TOO_LARGE", "Attachment exceeds 32MB limit");
      const ownerId = group.ownerUserId;
      const relPath = `uploads/group-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`;
      await this.files.saveUpload(`group-${group.id}`, relPath, buf);
      const id = newId("att");
      const now = nowIso();
      this.db.run(
        "INSERT INTO chat_attachments (id, user_id, session_id, message_id, name, mime, size, path, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)",
        id, user.id, `group:${group.id}`, name, mime, buf.length, relPath, now,
      );
      rc.sendJson(201, { attachment: { id, name, mime, size: buf.length, path: relPath, createdAt: now } });
    });

    http.post("/api/v1/groups/:id/messages", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.requireGroupAccess(user, rc.params.id);
      if (realtimeCallActive(this.db, "group", group.id)) {
        throw new HttpError(409, "REALTIME_CALL_ACTIVE", "当前群聊正在实时通话中，请先挂断后再发送文字");
      }
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const text = typeof body.content === "string" ? body.content : "";
      const attachmentIds: string[] = Array.isArray(body.attachmentIds) ? body.attachmentIds.filter((x: unknown): x is string => typeof x === "string") : [];
      const blocks: Block[] = [];
      if (text.trim()) blocks.push({ type: "text", text });
      for (const attId of attachmentIds) {
        const att = this.db.get<any>("SELECT * FROM chat_attachments WHERE id = ? AND session_id = ? AND user_id = ?", attId, `group:${group.id}`, user.id);
        if (!att) throw new HttpError(400, "UNKNOWN_ATTACHMENT", `Attachment not found: ${attId}`);
        blocks.push({ type: "file", id: String(att.id), name: String(att.name), mime: String(att.mime), size: Number(att.size), path: String(att.path) });
      }
      const contextFiles: string[] = Array.isArray(body.contextFiles)
        ? body.contextFiles.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 30)
        : [];
      for (const rel of contextFiles) {
        let info: { path: string; name: string; mime: string; size: number };
        try {
          const groupRoot=`group-${group.id}`;
          try { info=await this.files.workspaceFileInfo(groupRoot,rel); }
          catch {
            // Only the sender may explicitly attach a personal file.
            await this.files.copyFileToWorkspace(user.id,groupRoot,rel,true);
            info=await this.files.workspaceFileInfo(groupRoot,rel);
          }
        } catch {
          throw new HttpError(400, "INVALID_CONTEXT_FILE", `工作区文件不存在或不可用：${rel}`);
        }
        const id = `ws:${info.path}`;
        if (!blocks.some((b) => b.type === "file" && b.id === id)) {
          blocks.push({ type: "file", id, name: info.name, mime: info.mime, size: info.size, path: info.path });
        }
      }
      if (!blocks.length) throw new HttpError(400, "VALIDATION_ERROR", "content, attachmentIds or contextFiles is required");
      const msgId = newId("gmsg");
      const now = nowIso();
      const active=this.activeRuns.get(group.id);
      const running=!!active;
      this.db.run(
        "INSERT INTO group_messages (id, group_id, sender_type, sender_id, sender_name, content_json, status, created_at) VALUES (?, ?, 'user', ?, ?, ?, ?, ?)",
        msgId, group.id, user.id, user.displayName || user.username, JSON.stringify(blocks), running ? "queued" : "done", now,
      );
      this.db.run("UPDATE group_sessions SET updated_at = ? WHERE id = ?", now, group.id);
      const message = rowToGroupMessage(this.db.get<any>("SELECT * FROM group_messages WHERE id = ?", msgId));
      const targets=active?.live ? this.mentionedAgentsFor(group.id,text,user.id) : [];
      if (active?.live && !active.controller.signal.aborted && targets.length===1 && targets[0].id==='li' && active.live.offer(user.id,async()=>{
        const images:string[]=[];
        let prompt=text;
        for (const b of blocks) if (b.type==='file') {
          prompt+=`\n[群文件] ${b.path}`;
          try {
            const root=`group-${group.id}`;
            await this.files.stageLiveFile(root,root,b.path);
            if (b.mime.startsWith('image/') && b.size<=8*1024*1024) images.push(`data:${b.mime};base64,${(await readFile(await this.files.resolveSafe(root,b.path))).toString('base64')}`);
            else prompt+='\n'+(await this.files.readContextText(root,b.path,8000) || '');
          } catch { prompt+='（附件暂不可读）'; }
        }
        this.db.run("UPDATE group_messages SET status='done',run_id=? WHERE id=?",active.runId,msgId);
        return {text:prompt,images};
      })) {
        const sent={...message,status:'done',runId:active.runId};
        this.emitGroupEvent(group.id,'message',{message:sent});
        rc.sendJson(202,{message:sent,queued:false,steered:true,runId:active.runId});
        return;
      }
      this.emitGroupEvent(group.id, "message", { message });
      if (running) {
        // Append to the running batch: let the current batch finish (previous replies are kept),
        // then immediately run this message with the completed conversation as context.
        rc.sendJson(202, { message, queued: true, steered: false });
        return;
      }
      const runId = newId("grun");
      const controller = new AbortController();
      this.activeRuns.set(group.id, { runId, controller, ownerUserId: group.ownerUserId, triggerMessageId: msgId, contextTriggerMessageIds: [] });
      void this.executeGroupBatch(group, user, msgId, runId, controller);
      rc.sendJson(201, { message, queued: false, runId });
    });

    http.post("/api/v1/groups/:id/abort", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.requireGroupAccess(user, rc.params.id);
      const aborted = this.abortGroup(group.id);
      rc.sendJson(200, { ok: true, aborted });
    });

    http.get("/api/v1/groups/:id/events", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.requireGroupAccess(user, rc.params.id);
      const res = rc.res;
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
      res.write("retry: 2000\n\n");
      res.write(`data: ${JSON.stringify({ type: "hello", groupId: group.id, running: this.activeRuns.has(group.id) })}\n\n`);
      let set = this.subscribers.get(group.id);
      if (!set) { set = new Set(); this.subscribers.set(group.id, set); }
      set.add(res);
      const hb = setInterval(() => { try { res.write(`: ping ${Date.now()}\n\n`); } catch { /* ignore */ } }, 15000);
      if (hb.unref) hb.unref();
      const cleanup = () => {
        clearInterval(hb);
        const s = this.subscribers.get(group.id);
        if (s) { s.delete(res); if (!s.size) this.subscribers.delete(group.id); }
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
  private requireUser(rc: RouteContext): Promise<UserPublic> {
    return (this.ctx as any).auth.requireUser(rc);
  }

  requireGroupAccess(user: UserPublic, groupId: string): any {
    const row = this.db.get<any>("SELECT * FROM group_sessions WHERE id = ?", groupId);
    if (!row) throw new HttpError(404, "GROUP_NOT_FOUND", "Group not found");
    const group = rowToGroup(row);
    if (group.ownerUserId === user.id) return group;
    const member = this.db.get<any>("SELECT 1 AS ok FROM group_members WHERE group_id = ? AND member_type = 'user' AND member_id = ?", groupId, user.id);
    if (!member) throw new HttpError(403, "GROUP_FORBIDDEN", "You are not a member of this group");
    return group;
  }
  requireOwner(user: UserPublic, groupId: string): any {
    const row = this.db.get<any>("SELECT * FROM group_sessions WHERE id = ?", groupId);
    if (!row) throw new HttpError(404, "GROUP_NOT_FOUND", "Group not found");
    if (row.owner_user_id !== user.id) throw new HttpError(403, "FORBIDDEN", "Only group owner can manage this group");
    return rowToGroup(row);
  }

  getGroupDetail(user: UserPublic, groupId: string) {
    const group = this.requireGroupAccess(user, groupId);
    const members = this.db.all<any>("SELECT * FROM group_members WHERE group_id = ? ORDER BY order_index ASC, added_at ASC", groupId).map(rowToMember);
    const messages = this.db.all<any>("SELECT * FROM group_messages WHERE group_id = ? AND active = 1 ORDER BY created_at ASC, rowid ASC", groupId).map(rowToGroupMessage);
    return { group, members, messages, running: this.activeRuns.has(groupId) };
  }

  addMember(user: UserPublic, groupId: string, type: string, id: string, displayNameRaw?: unknown) {
    if (type !== "agent" && type !== "user" && type !== "channel_contact") throw new HttpError(400, "VALIDATION_ERROR", "type must be agent, user or channel_contact");
    const existing = this.db.get<any>("SELECT 1 AS ok FROM group_members WHERE group_id = ? AND member_type = ? AND member_id = ?", groupId, type, id);
    if (existing) throw new HttpError(409, "ALREADY_MEMBER", "Already a member");
    let displayName = typeof displayNameRaw === "string" && displayNameRaw.trim() ? displayNameRaw.trim() : "";
    if (type === "agent") {
      const agent = this.agents.getAgent(id);
      if (!agent || !agent.enabled) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found or disabled");
      if (!this.rbac.canUseAgent(user, id)) throw new HttpError(403, "AGENT_FORBIDDEN", "You are not authorized to use this agent");
      if (!displayName) displayName = agent.name;
    } else if (type === "user") {
      const target = this.db.get<any>("SELECT * FROM users WHERE id = ? AND status = 'active'", id);
      if (!target) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
      if (id !== user.id && user.role !== "superadmin") {
        const friend = this.db.get<any>("SELECT 1 AS ok FROM friendships WHERE user_id = ? AND friend_user_id = ?", user.id, id);
        if (!friend) throw new HttpError(403, "NOT_FRIEND", "You can only add friends to a group");
      }
      if (!displayName) displayName = target.display_name || target.username;
    } else {
      const contact = this.db.get<any>("SELECT * FROM channel_contacts WHERE id = ?", id);
      if (!contact) throw new HttpError(404, "CONTACT_NOT_FOUND", "Channel contact not found");
      if (contact.owner_user_id !== user.id && user.role !== "superadmin") throw new HttpError(403, "FORBIDDEN", "Contact belongs to another user");
      if (!displayName) displayName = contact.display_name;
    }
    const order = Number(this.db.get<any>("SELECT COALESCE(MAX(order_index), 0) AS m FROM group_members WHERE group_id = ?", groupId)?.m || 0) + 1;
    const now = nowIso();
    this.db.run(
      "INSERT INTO group_members (group_id, member_type, member_id, display_name, config_json, order_index, added_at) VALUES (?, ?, ?, ?, '{}', ?, ?)",
      groupId, type, id, displayName, order, now,
    );
    if (type === "agent" || type === "user") this.emitGroupEvent(groupId, "members_changed", { groupId });
    return rowToMember(this.db.get<any>("SELECT * FROM group_members WHERE group_id = ? AND member_type = ? AND member_id = ?", groupId, type, id));
  }

  private emitGroupEvent(groupId: string, type: string, payload: Record<string, unknown>): void {
    if (type === "message" && payload.message) {
      for (const listener of this.messageListeners) {
        try { listener(groupId, payload.message); } catch { /* ignore */ }
      }
    }
    for (const listener of this.eventListeners) {
      try { listener(groupId, type, payload); } catch { /* ignore */ }
    }
    const set = this.subscribers.get(groupId);
    if (!set || !set.size) return;
    const frame = `data: ${JSON.stringify({ type, ...payload })}\n\n`;
    for (const res of set) {
      try { res.write(frame); } catch { /* ignore */ }
    }
  }

  abortGroup(groupId: string): boolean {
    const run = this.activeRuns.get(groupId);
    if (!run) return false;
    try { run.controller.abort(); } catch { /* ignore */ }
    return true;
  }

  /** Internal entry used by the realtime plugin: append a user message and run the group (or one selected agent). */
  sendRealtimeMessage(user: UserPublic, groupId: string, agentId: string, content: string, options: { displayText?: string; agentPrompt?: string } = {}): { message: any; runId: string } {
    const group = this.requireGroupAccess(user, groupId);
    const previous = this.activeRuns.get(group.id);
    const previousTriggerIds: string[] = previous
      ? [...(previous.contextTriggerMessageIds || []), ...(previous.triggerMessageId ? [previous.triggerMessageId] : [])]
      : [];
    if (previous) {
      // Realtime barge-in: abort superseded run; its finally block checks runId before deleting the new slot.
      try { previous.controller.abort(); } catch { /* ignore */ }
    }
    const text = String(content || "").trim();
    if (!text) throw new HttpError(400, "VALIDATION_ERROR", "content is required");
    const displayText = String(options.displayText || text).trim() || text;
    const rawAgentId = String(agentId || "").trim();
    if (rawAgentId) {
      const member = this.db.get<any>("SELECT * FROM group_members WHERE group_id = ? AND member_type = 'agent' AND member_id = ?", group.id, rawAgentId);
      if (!member) throw new HttpError(400, "AGENT_NOT_IN_GROUP", "所选 Agent 不在该群聊中");
      const agent = this.agents.getAgent(rawAgentId);
      if (!agent || !agent.enabled) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found or disabled");
      if (!this.rbac.canUseAgent(user, rawAgentId)) throw new HttpError(403, "AGENT_FORBIDDEN", "You are not authorized to use this agent");
    } else {
      const agentMembers = this.db.all<any>("SELECT member_id FROM group_members WHERE group_id = ? AND member_type = 'agent' ORDER BY order_index ASC, added_at ASC", group.id);
      const usable = agentMembers.some((m: any) => {
        const id = String(m.member_id);
        const agent = this.agents.getAgent(id);
        return !!agent && agent.enabled && this.rbac.canUseAgent(user, id);
      });
      if (!usable) throw new HttpError(400, "AGENT_REQUIRED", "群聊中没有可用的 Agent");
    }
    const blocks: Block[] = [{ type: "text", text: displayText }];
    const msgId = newId("gmsg");
    const now = nowIso();
    if (options.agentPrompt !== undefined) this.promptOverrides.set(msgId, options.agentPrompt);
    this.db.run(
      "INSERT INTO group_messages (id, group_id, sender_type, sender_id, sender_name, content_json, status, created_at) VALUES (?, ?, 'user', ?, ?, ?, 'done', ?)",
      msgId, group.id, user.id, user.displayName || user.username, JSON.stringify(blocks), now,
    );
    this.db.run("UPDATE group_sessions SET updated_at = ? WHERE id = ?", now, group.id);
    const message = rowToGroupMessage(this.db.get<any>("SELECT * FROM group_messages WHERE id = ?", msgId));
    this.emitGroupEvent(group.id, "message", { message });
    const runId = newId("grun");
    const controller = new AbortController();
    this.activeRuns.set(group.id, {
      runId, controller, ownerUserId: group.ownerUserId, triggerMessageId: msgId,
      contextTriggerMessageIds: previousTriggerIds,
    });
    // No explicit target: follow the group's configured sequential/parallel mode (and @mentions if present).
    void this.executeGroupBatch(group, user, msgId, runId, controller, {
      ...(rawAgentId ? { targetAgentIds: [rawAgentId] } : {}),
      previousTriggerMessageIds: previousTriggerIds,
    });
    return { message, runId };
  }

  /**
   * Push files generated by a group run into every user member's workspace and snapshot each
   * workspace so the generated files are tracked in version management.
   */
  private async syncGroupGeneratedFiles(groupRow: any, groupId: string, runId: string, changed: string[]): Promise<void> {
    if (!changed.length) return;
    const ownerId = String(groupRow.owner_user_id);
    const fileBlocks: Block[] = [];
    for (const rel of changed) {
      try {
        const info = await this.files.workspaceFileInfo(`group-${groupId}`, rel);
        fileBlocks.push({ type: "file", id: `ws:${info.path}`, name: info.name, mime: info.mime, size: info.size, path: info.path });
      } catch { /* file vanished */ }
    }
    const memberRows = this.db.all<any>("SELECT member_id FROM group_members WHERE group_id = ? AND member_type = 'user'", groupId);
    const userIds = Array.from(new Set([ownerId, ...memberRows.map((r) => String(r.member_id))]));
    const synced: string[] = [];
    let copied = 0;
    for (const uid of userIds) {
      if (!this.db.get<any>("SELECT id FROM users WHERE id = ?", uid)) continue;
      try {
        for (const rel of changed) {
          if (/^li-(?:tool-memory|skill-feedback|library|rsi)\.md$/i.test(rel)) continue;
          try { await this.files.copyFileToWorkspace(`group-${groupId}`,uid,rel,true); }
          catch (e) { if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e; }
        }
        const label = `群聊「${groupRow.title || "群聊"}」生成 ${changed.length} 个文件${uid !== ownerId ? "（同步）" : ""}`;
        await this.files.createSnapshot(uid, label);
        synced.push(uid);
        if (uid !== ownerId) copied++;
      } catch {
        /* one member's workspace failure must not break the group run */
      }
    }
    // Attach the generated files to the last agent reply of this run so every client renders them.
    if (fileBlocks.length) {
      const lastAgent = this.db.get<any>(
        "SELECT * FROM group_messages WHERE group_id = ? AND sender_type = 'agent' AND run_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
        groupId, runId,
      );
      if (lastAgent) {
        const content = parseBlocks(lastAgent.content_json);
        let added = false;
        for (const gb of fileBlocks) {
          if (gb.type !== "file") continue;
          if (!content.some((b) => b.type === "file" && b.id === gb.id)) {
            content.push(gb);
            added = true;
          }
        }
        if (added) {
          this.db.run("UPDATE group_messages SET content_json = ? WHERE id = ?", JSON.stringify(content), lastAgent.id);
          this.emitGroupEvent(groupId, "message", { message: rowToGroupMessage(this.db.get<any>("SELECT * FROM group_messages WHERE id = ?", lastAgent.id)) });
        }
      }
    }
    this.emitGroupEvent(groupId, "files_synced", { groupId, runId, files: changed, userIds: synced, copiedTo: copied });
  }

  private async executeGroupBatch(group: any, actor: UserPublic, triggerMessageId: string, runId: string, controller: AbortController, options?: { targetAgentIds?: string[]; previousTriggerMessageIds?: string[] }): Promise<void> {
    try {
      const groupRow = this.db.get<any>("SELECT * FROM group_sessions WHERE id = ?", group.id);
      if (!groupRow) return;
      const owner = this.db.get<any>("SELECT * FROM users WHERE id = ?", groupRow.owner_user_id);
      if (!owner) throw new Error("Group owner not found");
      const ownerId = String(groupRow.owner_user_id);
      const groupKey = `group-${group.id}`;
      const activeBatch=this.activeRuns.get(group.id);
      const original=this.db.get<any>('SELECT sender_type,sender_id FROM group_messages WHERE id=?',triggerMessageId);
      const live=original?.sender_type==='user' && activeBatch?.runId===runId &&
        (options?.targetAgentIds?.includes('li') || (!options?.targetAgentIds && this.db.get("SELECT 1 FROM group_members WHERE group_id=? AND member_type='agent' AND member_id='li'",group.id)))
        ? activeBatch.live=new LiveInput(original.sender_id) : undefined;
      const prep = await this.files.withWorkspaceLock(groupKey, async () => {
        const ws = await this.files.ensureSessionWorkspace(groupKey, groupKey);
        const baseline = await this.files.scanWorkspaceStateByRoot(ws.root);
        return { ws, baseline };
      }, controller.signal);
      const members = this.db.all<any>("SELECT * FROM group_members WHERE group_id = ? ORDER BY order_index ASC, added_at ASC", group.id).map(rowToMember);
      const trigger = this.db.get<any>("SELECT * FROM group_messages WHERE id = ?", triggerMessageId);
      const overridePrompt = this.promptOverrides.get(triggerMessageId);
      this.promptOverrides.delete(triggerMessageId);
      const promptTrigger = overridePrompt !== undefined ? overridePrompt : (trigger ? blocksText(parseBlocks(trigger.content_json)) : "");
      const allAgentMembers = members.filter((m: any) => m.type === "agent");
      const aliasUserId = trigger && trigger.sender_type === "user" && trigger.sender_id ? String(trigger.sender_id) : actor.id;
      const aliasRows = this.db.all<any>("SELECT agent_id, alias FROM user_agent_settings WHERE user_id = ? AND alias != ''", aliasUserId);
      const aliasByAgent = new Map<string, string>(aliasRows.map((r: any) => [String(r.agent_id), String(r.alias)]));
      // @mentioned agents reply when any are mentioned; @user-only messages stay with users; otherwise all agents reply per mode.
      const mentionedAgents = allAgentMembers.filter((m: any) => isAgentMentioned(promptTrigger, m, this.agents.getAgent(m.id), aliasByAgent.get(String(m.id))));
      const mentionedUsers = members.filter((m: any) => m.type === "user").filter((m: any) => isUserMentioned(promptTrigger, m, this.db.get<any>("SELECT id, username, display_name FROM users WHERE id = ?", m.id)));
      const targetIds = options?.targetAgentIds?.length ? new Set(options.targetAgentIds) : null;
      const agentMembers = targetIds
        ? allAgentMembers.filter((m: any) => targetIds.has(String(m.id)))
        : (mentionedAgents.length ? mentionedAgents : (mentionedUsers.length ? [] : allAgentMembers));
      const memberNames = members.filter((m: any) => m.type === "agent" || m.type === "user").map((m: any) => m.displayName).join("、");
      if (!agentMembers.some(m=>m.id==='li')) live?.close();
      let triggerContext = "";
      if (trigger) {
        let fileBudget = 12000;
        for (const b of parseBlocks(trigger.content_json)) {
          if (b.type === "file" && String(b.id || "").startsWith("ws:")) {
            if (fileBudget <= 0) break;
            try {
              const content = await this.files.readContextText(groupKey, b.path, Math.min(8000, fileBudget));
              if (content) {
                triggerContext += `\n<file path="${b.path}">\n${content}\n</file>`;
                fileBudget -= content.length;
              } else triggerContext += `\n<file path="${b.path}" note="binary-or-too-large" />`;
            } catch { /* ignore */ }
          }
        }
      }
      const contextSuffix = triggerContext ? `\n\n[工作区文件内容]${triggerContext}` : "";
      this.emitGroupEvent(group.id, "run_start", { runId, groupId: group.id, triggerMessageId, agentIds: agentMembers.map((m: any) => m.id) });
      if (!agentMembers.length) {
        this.emitGroupEvent(group.id, "run_end", { runId, groupId: group.id });
        return;
      }
      const prior = this.db.all<any>(
        "SELECT * FROM (SELECT rowid AS _rid, * FROM group_messages WHERE group_id = ? AND active = 1 AND status!='queued' AND id != ? ORDER BY created_at DESC, rowid DESC LIMIT 50) ORDER BY created_at ASC, _rid ASC",
        group.id, triggerMessageId,
      );
      const share = Number(groupRow.share_context) !== 0;
      // When context sharing is off, a steered/realtime follow-up still needs the earlier
      // unfinished trigger message(s) so the agents answer them together.
      let previousTriggerPrefix = "";
      if (!share && options?.previousTriggerMessageIds?.length) {
        const prevTexts: string[] = [];
        for (const id of options.previousTriggerMessageIds) {
          const row = this.db.get<any>("SELECT content_json FROM group_messages WHERE id = ?", id);
          const text = row ? blocksText(parseBlocks(row.content_json)).trim() : "";
          if (text) prevTexts.push(text);
        }
        if (prevTexts.length) previousTriggerPrefix = `[此前未完成的消息]\n${prevTexts.join("\n\n")}\n\n[最新消息]\n`;
      }
      // One pre-run snapshot shared by all agents in this run, taken concurrently with agent execution.
      const runSnapshotPromise = this.files.withWorkspaceLock(ownerId, () => this.files.createSnapshot(ownerId, `before group ${runId}`), controller.signal)
        .then((snap) => {
          this.db.run("UPDATE group_messages SET snapshot_id = ? WHERE run_id = ? AND sender_type = 'agent' AND snapshot_id IS NULL", snap.id, runId);
          return snap.id;
        })
        .catch(() => null);
      const runOne = async (member: any) => {
        if (controller.signal.aborted) return;
        const agent = this.agents.getAgent(member.id);
        if (!agent || !agent.enabled) {
          this.emitGroupEvent(group.id, "member_error", { runId, groupId: group.id, agentId: member.id, error: "Agent not found or disabled" });
          return;
        }
        const msgId = newId("gmsg");
        const now = nowIso();
        this.db.run(
          "INSERT INTO group_messages (id, group_id, sender_type, sender_id, sender_name, content_json, status, agent_id, run_id, created_at) VALUES (?, ?, 'agent', ?, ?, '[]', 'streaming', ?, ?, ?)",
          msgId, group.id, agent.id, agent.name, agent.id, runId, now,
        );
        this.emitGroupEvent(group.id, "member_start", { runId, groupId: group.id, agentId: agent.id, agentName: agent.name, messageId: msgId });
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
            this.emitGroupEvent(group.id, "thinking_delta", { runId, groupId: group.id, messageId: msgId, agentId: agent.id, delta });
          }
          if (pendingText) {
            const delta = pendingText;
            pendingText = "";
            this.emitGroupEvent(group.id, "text_delta", { runId, groupId: group.id, messageId: msgId, agentId: agent.id, delta });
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
          this.emitGroupEvent(group.id, type, payload);
        };
        let prompt = previousTriggerPrefix + promptTrigger + contextSuffix;
        if (share) {
          // Bound the shared history so small-context models (e.g. 32k local models) are not overflowed.
          const maxContextChars = 8000;
          const picked: string[] = [];
          let used = 0;
          for (let i = prior.length - 1; i >= 0; i--) {
            const m = prior[i];
            const who = m.sender_type === "user" ? m.sender_name || "用户" : (m.sender_name || m.agent_id || "成员");
            let text = blocksText(parseBlocks(m.content_json)).trim();
            if (!text) continue;
            if (text.length > 800) text = `${text.slice(0, 800)}…`;
            const line = `${who}：${text}`;
            if (used + line.length > maxContextChars) break;
            picked.unshift(line);
            used += line.length + 2;
          }
          const contextLines = picked.join("\n\n");
          prompt = `你正在参与多智能体群聊「${groupRow.title}」，群成员有：${memberNames}。\n\n以下是之前的群聊记录（越靠后越新）：\n${contextLines}\n\n当前最新用户消息：\n${promptTrigger}\n\n请以「${agent.name}」的身份回复用户，不要冒充其他成员。` + contextSuffix;
        }
        const thinkingTools: { thinking: string; text: string; tools: Map<string, any> } = { thinking: "", text: "", tools: new Map() };
        const onEvent = (ev: AgentStreamEvent) => {
          if (ev.type === "thinking_delta") {
            return;
          } else if (ev.type === "text_delta") {
            thinkingTools.text += ev.delta;
            pendingText += ev.delta;
            if (pendingText.length >= 256) flushDeltas(); else scheduleFlush();
          } else if (ev.type === "tool_start") {
            thinkingTools.tools.set(ev.id, { id: ev.id, name: ev.name, args: {} });
            emitNonDelta("tool_start", { runId, groupId: group.id, messageId: msgId, agentId: agent.id, id: ev.id, name: ev.name, args: {} });
          } else if (ev.type === "tool_end") {
            const t = thinkingTools.tools.get(ev.id) || { id: ev.id, name: ev.name, args: {} };
            t.output = ''; t.isError = ev.isError;
            thinkingTools.tools.set(ev.id, t);
            emitNonDelta("tool_end", { runId, groupId: group.id, messageId: msgId, agentId: agent.id, id: ev.id, name: t.name || ev.name, output: "", isError: ev.isError });
          }
        };
        let cfgNa: Record<string, unknown> = {};
        try { cfgNa = JSON.parse(member.config?.nativeSessionId ? member.config_json || "{}" : "{}"); } catch { cfgNa = {}; }
        const nativeSessionId = !prep.ws.created && member.config && typeof member.config.nativeSessionId === "string" ? member.config.nativeSessionId : null;
        const triggerBlocks = parseBlocks(trigger?.content_json);
        const triggerFiles = triggerBlocks
          .filter((b): b is Extract<Block, { type: "file" }> => b.type === "file" && typeof b.path === "string" && !!b.path)
          .map((b) => b.path);
        // Vision: collect image attachments of the trigger message as data URLs.
        const images: string[] = [];
        for (const b of triggerBlocks) {
          if (b.type !== "file" || images.length >= 4) continue;
          const mime = String(b.mime || "").toLowerCase();
          const rel = String(b.path || "");
          if (!(mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(rel))) continue;
          try {
            const abs = await this.files.resolveSafe(groupKey, rel);
            const st = await stat(abs).catch(() => null);
            if (!st || st.size <= 0 || st.size > 10 * 1024 * 1024) continue;
            const buf = await readFile(abs);
            images.push(`data:${mime.startsWith("image/") ? mime : mimeFor(rel) || "image/png"};base64,${buf.toString("base64")}`);
          } catch { /* skip unreadable */ }
        }
        let result;
        try {
          if (live && agent.id==='li') live.resetDraft=(text)=>{
            pendingText=pendingThinking='';
            this.emitGroupEvent(group.id,'draft_reset',{runId,groupId:group.id,messageId:msgId,agentId:agent.id,text});
          };
          result = await this.agents.run(agent, {
            prompt,
            audience:'group', live:agent.id==='li'?live:undefined,
            triggerText:agent.id==='li' && !triggerFiles.length && !previousTriggerPrefix ? promptTrigger.replace(/^\s*@li\s+/i,'') : undefined,
            cwd: prep.ws.root,
            userId: actor.id,
            nativeSessionId,
            history: [],
            images,
            syncFiles: triggerFiles,
            signal: controller.signal,
            onEvent,
            workspaceId: groupKey,
          });
        } catch (e) {
          deltaFinished = true;
          if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
          throw e;
        }
        if (agent.id==='li') live?.close();
        flushDeltas();
        deltaFinished = true;
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        if (result.nativeSessionId) {
          const newCfg = { ...(member.config || {}), nativeSessionId: result.nativeSessionId };
          this.db.run("UPDATE group_members SET config_json = ? WHERE group_id = ? AND member_type = 'agent' AND member_id = ?", JSON.stringify(newCfg), group.id, agent.id);
        }
        const content: Block[] = [];

        if (result.text) content.push({ type: "text", text: result.text });
        for (const t of thinkingTools.tools.values()) content.push({ type: "toolCall", id: t.id, name: t.name, args: t.args, output: t.output, isError: t.isError });
        if (!content.length && result.error) content.push({ type: "text", text: "" });
        const status = result.stopReason === "stop" ? "done" : result.stopReason === "aborted" ? "aborted" : "error";
        const error = result.stopReason === "error" ? result.error || "智能体执行失败" : null;
        const snapshotId = await runSnapshotPromise;
        this.db.run(
          "UPDATE group_messages SET content_json = ?, status = ?, error = ?, snapshot_id = COALESCE(snapshot_id, ?) WHERE id = ?",
          JSON.stringify(content), status, error, snapshotId, msgId,
        );
        const finalMsg = rowToGroupMessage(this.db.get<any>("SELECT * FROM group_messages WHERE id = ?", msgId));
        this.db.run("UPDATE group_sessions SET updated_at = ? WHERE id = ?", nowIso(), group.id);
        this.emitGroupEvent(group.id, "message", { runId, message: finalMsg });
        this.emitGroupEvent(group.id, "member_end", { runId, groupId: group.id, agentId: agent.id, messageId: msgId, status });
      };
      if (groupRow.mode === "parallel") {
        await Promise.all(agentMembers.map((m: any) => runOne(m)));
      } else {
        for (const m of agentMembers) {
          if (controller.signal.aborted) break;
          await runOne(m);
        }
      }
      let changedFiles: string[] = [];
      try {
        await this.files.withWorkspaceLock(groupKey, async () => {
          const merge = await this.files.mergeSessionWorkspace(groupKey, groupKey, prep.baseline);
          changedFiles = merge.changed;
        });
      } catch { /* ignore generated file merge errors */ }
      await this.syncGroupGeneratedFiles(groupRow, group.id, runId, changedFiles);
      this.emitGroupEvent(group.id, "run_end", { runId, groupId: group.id });
    } catch (err) {
      if (!controller.signal.aborted) this.emitGroupEvent(group.id, "error", { runId, groupId: group.id, error: String((err as Error)?.message || err) });
      this.emitGroupEvent(group.id, "run_end", { runId, groupId: group.id });
    } finally {
      const active = this.activeRuns.get(group.id);
      if (active && active.runId === runId) {
        const contextTriggerMessageIds = active.contextTriggerMessageIds || [];
        this.activeRuns.delete(group.id);
        // Append to the running batch: once this batch finishes, immediately run the next
        // appended message (user or external channel) with the completed conversation as context.
        const next = this.db.get<any>(
          "SELECT * FROM group_messages WHERE group_id = ? AND sender_type IN ('user', 'channel_contact') AND status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1",
          group.id,
        );
        if (next) {
          this.db.run("UPDATE group_messages SET status = 'done' WHERE id = ?", next.id);
          const groupRow = this.db.get<any>("SELECT * FROM group_sessions WHERE id = ?", group.id);
          if (groupRow) {
            const prevIds = next.sender_id===this.db.get<any>('SELECT sender_id FROM group_messages WHERE id=?',triggerMessageId)?.sender_id ? [...contextTriggerMessageIds, triggerMessageId] : [];
            const nextRunId = newId("grun");
            const nextCtrl = new AbortController();
            this.activeRuns.set(group.id, {
              runId: nextRunId, controller: nextCtrl, ownerUserId: groupRow.owner_user_id,
              triggerMessageId: String(next.id), contextTriggerMessageIds: prevIds,
            });
            const actorRow = next.sender_type === "user"
              ? this.db.get<any>("SELECT * FROM users WHERE id = ?", next.sender_id)
              : this.db.get<any>("SELECT * FROM users WHERE id = ?", groupRow.owner_user_id);
            if (actorRow) {
              void this.executeGroupBatch(rowToGroup(groupRow), actorRow as any, String(next.id), nextRunId, nextCtrl, { previousTriggerMessageIds: prevIds });
            }
          }
        }
      }
    }
  }
}

export default GroupChatService;
