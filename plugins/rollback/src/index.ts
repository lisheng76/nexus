import { Context, Service } from "@deepseek-ai/cordis";
import type { UserPublic } from "@nexus/contracts";
import { HttpError, newId, nowIso, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";
import type { FilesService } from "@nexus/plugin-files";

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}

function rowToRollback(r: any) {
  let hidden: string[] = [];
  try { hidden = JSON.parse(r.hidden_message_ids_json || "[]"); } catch { hidden = []; }
  return {
    id: String(r.id),
    scope: String(r.scope),
    sessionId: String(r.session_id),
    userId: String(r.user_id),
    targetMessageId: String(r.target_message_id),
    beforeSnapshotId: String(r.before_snapshot_id),
    targetSnapshotId: String(r.target_snapshot_id),
    hiddenMessageIds: hidden,
    createdAt: String(r.created_at),
    revertedAt: r.reverted_at ?? null,
  };
}

export class RollbackService extends Service {
  static inject = ["db", "http", "auth", "files", "audit"] as string[];

  constructor(ctx: Context) {
    super(ctx, "rollback");
    const http = ctx.http as HttpServer;

    http.get("/api/v1/chat/sessions/:id/rollbacks", async (rc) => {
      const user = await this.requireUser(rc);
      await this.assertChatOwner(user, rc.params.id);
      const rows = this.db.all<any>("SELECT * FROM rollback_points WHERE scope = 'chat' AND session_id = ? ORDER BY created_at DESC", rc.params.id);
      rc.sendJson(200, { rollbacks: rows.map(rowToRollback) });
    });

    http.post("/api/v1/chat/sessions/:id/messages/:messageId/rollback", async (rc) => {
      const user = await this.requireUser(rc);
      await this.assertChatOwner(user, rc.params.id);
      const target = this.db.get<any>("SELECT rowid AS _rid, * FROM chat_messages WHERE id = ? AND session_id = ? AND active = 1", rc.params.messageId, rc.params.id);
      if (!target) throw new HttpError(404, "MESSAGE_NOT_FOUND", "Message not found");
      if (target.role !== "assistant" && target.role !== "user") throw new HttpError(400, "NOT_ROLLBACKABLE_MESSAGE", "Only user or assistant messages can be rolled back");
      let targetSnapshotId: string | null = target.role === "assistant" ? (target.snapshot_id || null) : null;
      if (target.role === "assistant" && !targetSnapshotId) throw new HttpError(400, "NO_SNAPSHOT", "This reply has no workspace snapshot to restore");
      if (target.role === "user") {
        // Retracting a user message also hides its following assistant reply; use that reply's
        // pre-run snapshot so the workspace returns to the state before the turn ran.
        const nextAssistant = this.db.get<any>(
          "SELECT snapshot_id FROM chat_messages WHERE session_id = ? AND active = 1 AND role = 'assistant' AND rowid > ? AND snapshot_id IS NOT NULL AND snapshot_id != '' ORDER BY rowid ASC LIMIT 1",
          rc.params.id, target._rid,
        );
        targetSnapshotId = nextAssistant?.snapshot_id || null;
      }
      const files = this.files;
      await files.withWorkspaceLock(user.id, async () => {
        const before = await files.createSnapshot(user.id, `before rollback ${rc.params.messageId}`);
        const hiddenRows = this.db.all<any>("SELECT id FROM chat_messages WHERE session_id = ? AND active = 1 AND rowid >= ? ORDER BY rowid ASC", rc.params.id, target._rid);
        const hiddenIds = hiddenRows.map((r) => String(r.id));
        this.db.transaction(() => {
          for (const id of hiddenIds) this.db.run("UPDATE chat_messages SET active = 0 WHERE id = ?", id);
        });
        const restored = targetSnapshotId ? await files.restoreSnapshot(user.id, String(targetSnapshotId)) : null;
        const id = newId("rbk");
        const now = nowIso();
        this.db.run(
          "INSERT INTO rollback_points (id, scope, session_id, user_id, target_message_id, before_snapshot_id, target_snapshot_id, hidden_message_ids_json, created_at) VALUES (?, 'chat', ?, ?, ?, ?, ?, ?, ?)",
          id, rc.params.id, user.id, rc.params.messageId, before.id, targetSnapshotId || "", JSON.stringify(hiddenIds), now,
        );
        this.audit?.log(user, "chat.rollback", "chat_message", rc.params.messageId, { rollbackId: id, hidden: hiddenIds.length });
        rc.sendJson(201, {
          rollback: rowToRollback(this.db.get<any>("SELECT * FROM rollback_points WHERE id = ?", id)),
          hiddenMessageIds: hiddenIds,
          restored,
        });
      });
    });

    http.post("/api/v1/chat/sessions/:id/rollbacks/:rollbackId/restore", async (rc) => {
      const user = await this.requireUser(rc);
      await this.assertChatOwner(user, rc.params.id);
      const rb = this.db.get<any>("SELECT * FROM rollback_points WHERE id = ? AND scope = 'chat' AND session_id = ? AND user_id = ?", rc.params.rollbackId, rc.params.id, user.id);
      if (!rb) throw new HttpError(404, "ROLLBACK_NOT_FOUND", "Rollback point not found");
      if (rb.reverted_at) throw new HttpError(409, "ALREADY_RESTORED", "Rollback point already restored");
      await this.files.withWorkspaceLock(user.id, async () => {
        const restored = await this.files.restoreSnapshot(user.id, String(rb.before_snapshot_id));
        let hidden: string[] = [];
        try { hidden = JSON.parse(rb.hidden_message_ids_json || "[]"); } catch { hidden = []; }
        this.db.transaction(() => {
          for (const id of hidden) this.db.run("UPDATE chat_messages SET active = 1 WHERE id = ? AND session_id = ?", id, rc.params.id);
          this.db.run("UPDATE rollback_points SET reverted_at = ? WHERE id = ?", nowIso(), rb.id);
        });
        this.audit?.log(user, "chat.rollback.restore", "chat_message", rb.target_message_id, { rollbackId: rb.id });
        rc.sendJson(200, { rollback: rowToRollback(this.db.get<any>("SELECT * FROM rollback_points WHERE id = ?", rb.id)), restored });
      });
    });

    http.get("/api/v1/groups/:id/rollbacks", async (rc) => {
      const user = await this.requireUser(rc);
      this.assertGroupOwner(user, rc.params.id);
      const rows = this.db.all<any>("SELECT * FROM rollback_points WHERE scope = 'group' AND session_id = ? ORDER BY created_at DESC", rc.params.id);
      rc.sendJson(200, { rollbacks: rows.map(rowToRollback) });
    });

    http.post("/api/v1/groups/:id/messages/:messageId/rollback", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.assertGroupOwner(user, rc.params.id);
      const target = this.db.get<any>("SELECT rowid AS _rid, * FROM group_messages WHERE id = ? AND group_id = ? AND active = 1", rc.params.messageId, rc.params.id);
      if (!target) throw new HttpError(404, "MESSAGE_NOT_FOUND", "Message not found");
      if (target.sender_type !== "agent" && target.sender_type !== "user") throw new HttpError(400, "NOT_ROLLBACKABLE_MESSAGE", "Only user or agent messages can be rolled back");
      let targetSnapshotId: string | null = target.sender_type === "agent" ? (target.snapshot_id || null) : null;
      if (target.sender_type === "agent" && !targetSnapshotId) throw new HttpError(400, "NO_SNAPSHOT", "This reply has no workspace snapshot to restore");
      if (target.sender_type === "user") {
        const nextAgent = this.db.get<any>(
          "SELECT snapshot_id FROM group_messages WHERE group_id = ? AND active = 1 AND sender_type = 'agent' AND rowid > ? AND snapshot_id IS NOT NULL AND snapshot_id != '' ORDER BY rowid ASC LIMIT 1",
          rc.params.id, target._rid,
        );
        targetSnapshotId = nextAgent?.snapshot_id || null;
      }
      const ownerId = String(group.owner_user_id);
      await this.files.withWorkspaceLock(ownerId, async () => {
        const before = await this.files.createSnapshot(ownerId, `before group rollback ${rc.params.messageId}`);
        const hiddenRows = this.db.all<any>("SELECT id FROM group_messages WHERE group_id = ? AND active = 1 AND rowid >= ? ORDER BY rowid ASC", rc.params.id, target._rid);
        const hiddenIds = hiddenRows.map((r) => String(r.id));
        this.db.transaction(() => {
          for (const id of hiddenIds) this.db.run("UPDATE group_messages SET active = 0 WHERE id = ?", id);
        });
        const restored = targetSnapshotId ? await this.files.restoreSnapshot(ownerId, String(targetSnapshotId)) : null;
        const id = newId("rbk");
        this.db.run(
          "INSERT INTO rollback_points (id, scope, session_id, user_id, target_message_id, before_snapshot_id, target_snapshot_id, hidden_message_ids_json, created_at) VALUES (?, 'group', ?, ?, ?, ?, ?, ?, ?)",
          id, rc.params.id, user.id, rc.params.messageId, before.id, targetSnapshotId || "", JSON.stringify(hiddenIds), nowIso(),
        );
        this.audit?.log(user, "group.rollback", "group_message", rc.params.messageId, { rollbackId: id, hidden: hiddenIds.length });
        rc.sendJson(201, { rollback: rowToRollback(this.db.get<any>("SELECT * FROM rollback_points WHERE id = ?", id)), hiddenMessageIds: hiddenIds, restored });
      });
    });

    http.post("/api/v1/groups/:id/rollbacks/:rollbackId/restore", async (rc) => {
      const user = await this.requireUser(rc);
      const group = this.assertGroupOwner(user, rc.params.id);
      const rb = this.db.get<any>("SELECT * FROM rollback_points WHERE id = ? AND scope = 'group' AND session_id = ?", rc.params.rollbackId, rc.params.id);
      if (!rb) throw new HttpError(404, "ROLLBACK_NOT_FOUND", "Rollback point not found");
      if (rb.reverted_at) throw new HttpError(409, "ALREADY_RESTORED", "Rollback point already restored");
      const ownerId = String(group.owner_user_id);
      await this.files.withWorkspaceLock(ownerId, async () => {
        const restored = await this.files.restoreSnapshot(ownerId, String(rb.before_snapshot_id));
        let hidden: string[] = [];
        try { hidden = JSON.parse(rb.hidden_message_ids_json || "[]"); } catch { hidden = []; }
        this.db.transaction(() => {
          for (const id of hidden) this.db.run("UPDATE group_messages SET active = 1 WHERE id = ? AND group_id = ?", id, rc.params.id);
          this.db.run("UPDATE rollback_points SET reverted_at = ? WHERE id = ?", nowIso(), rb.id);
        });
        this.audit?.log(user, "group.rollback.restore", "group_message", rb.target_message_id, { rollbackId: rb.id });
        rc.sendJson(200, { rollback: rowToRollback(this.db.get<any>("SELECT * FROM rollback_points WHERE id = ?", rb.id)), restored });
      });
    });
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private get files(): FilesService {
    return (this.ctx as any).files as FilesService;
  }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }
  private async requireUser(rc: RouteContext): Promise<UserPublic> {
    return await ((this.ctx as any).auth as AuthLike).requireUser(rc);
  }
  private async assertChatOwner(user: UserPublic, sessionId: string): Promise<void> {
    const session = this.db.get<any>("SELECT id FROM chat_sessions WHERE id = ? AND user_id = ?", sessionId, user.id);
    if (!session) throw new HttpError(404, "SESSION_NOT_FOUND", "Chat session not found");
  }
  private assertGroupOwner(user: UserPublic, groupId: string): any {
    const group = this.db.get<any>("SELECT * FROM group_sessions WHERE id = ?", groupId);
    if (!group) throw new HttpError(404, "GROUP_NOT_FOUND", "Group not found");
    if (group.owner_user_id !== user.id) throw new HttpError(403, "FORBIDDEN", "Only group owner can rollback group messages");
    return group;
  }
}

export default RollbackService;
