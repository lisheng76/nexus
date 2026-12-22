import { Context, Service } from "@deepseek-ai/cordis";
import type { UserPublic } from "@nexus/contracts";
import { HttpError, asString, isRecord, newId, nowIso, randomToken, sanitizeUser, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

declare module "@deepseek-ai/cordis" {
  interface Context {
    friends: FriendsService;
  }
}

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}

export class FriendsService extends Service {
  static inject = ["db", "http", "auth", "audit"] as string[];

  constructor(ctx: Context) {
    super(ctx, "friends");
    const http = ctx.http as HttpServer;
    http.get("/api/v1/friends", async (rc) => {
      const user = await this.requireUser(rc);
      rc.sendJson(200, this.overview(user.id));
    });
    http.get("/api/v1/friends/search", async (rc) => {
      const user = await this.requireUser(rc);
      const q = String(rc.query.get("q") || "").trim().toLowerCase();
      const rows = this.db.all<any>("SELECT * FROM users WHERE id != ? AND status = 'active' ORDER BY username LIMIT 100", user.id);
      const matched = rows.filter((r) => !q || String(r.username).toLowerCase().includes(q) || String(r.display_name || "").toLowerCase().includes(q));
      rc.sendJson(200, {
        users: matched.slice(0, 30).map((r) => ({ ...sanitizeUser(r), friend: this.areFriends(user.id, String(r.id)) })),
      });
    });
    http.post("/api/v1/friends/requests", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      let target: any;
      if (typeof body.userId === "string" && body.userId.trim()) {
        target = this.db.get<any>("SELECT * FROM users WHERE id = ?", body.userId.trim());
      } else if (typeof body.username === "string" && body.username.trim()) {
        target = this.db.get<any>("SELECT * FROM users WHERE username = ? COLLATE NOCASE", body.username.trim());
      } else {
        throw new HttpError(400, "VALIDATION_ERROR", "username or userId is required");
      }
      if (!target) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
      if (target.id === user.id) throw new HttpError(400, "SELF_FRIEND", "Cannot add yourself as a friend");
      if (this.areFriends(user.id, target.id)) throw new HttpError(409, "ALREADY_FRIENDS", "Already friends");
      const existing = this.db.get<any>(
        "SELECT * FROM friend_requests WHERE status = 'pending' AND ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?))",
        user.id, target.id, target.id, user.id,
      );
      if (existing) throw new HttpError(409, "REQUEST_EXISTS", existing.from_user_id === user.id ? "Friend request already sent" : "This user already sent you a friend request");
      const id = newId("frq");
      const now = nowIso();
      const message = typeof body.message === "string" ? body.message.slice(0, 200) : "";
      this.db.run("INSERT INTO friend_requests (id, from_user_id, to_user_id, status, message, created_at) VALUES (?, ?, ?, 'pending', ?, ?)", id, user.id, target.id, message, now);
      this.audit?.log(user, "friend.request.create", "user", String(target.id), { requestId: id });
      rc.sendJson(201, { request: this.getRequest(id) });
    });
    http.post("/api/v1/friends/requests/:id/respond", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body) || typeof body.accept !== "boolean") throw new HttpError(400, "VALIDATION_ERROR", "accept boolean required");
      const req = this.db.get<any>("SELECT * FROM friend_requests WHERE id = ?", rc.params.id);
      if (!req) throw new HttpError(404, "REQUEST_NOT_FOUND", "Friend request not found");
      if (req.to_user_id !== user.id) throw new HttpError(403, "FORBIDDEN", "Not your friend request");
      if (req.status !== "pending") throw new HttpError(409, "ALREADY_RESPONDED", "Friend request already handled");
      const now = nowIso();
      this.db.transaction(() => {
        this.db.run("UPDATE friend_requests SET status = ?, responded_at = ? WHERE id = ?", body.accept ? "accepted" : "rejected", now, req.id);
        if (body.accept) {
          this.db.run("INSERT OR IGNORE INTO friendships (user_id, friend_user_id, created_at) VALUES (?, ?, ?)", req.from_user_id, req.to_user_id, now);
          this.db.run("INSERT OR IGNORE INTO friendships (user_id, friend_user_id, created_at) VALUES (?, ?, ?)", req.to_user_id, req.from_user_id, now);
        }
      });
      this.audit?.log(user, body.accept ? "friend.request.accept" : "friend.request.reject", "user", String(req.from_user_id), { requestId: req.id });
      rc.sendJson(200, { request: this.getRequest(req.id) });
    });
    http.delete("/api/v1/friends/:userId", async (rc) => {
      const user = await this.requireUser(rc);
      const targetId = rc.params.userId;
      if (targetId.startsWith("remote:")) {
        const fed = (this.ctx as any).get?.("federation");
        if (!fed) throw new HttpError(503, "FEDERATION_UNAVAILABLE", "Device federation unavailable");
        await fed.removeRemoteFriend(user, targetId);
        rc.sendNoContent();
        return;
      }
      this.db.run("DELETE FROM friendships WHERE (user_id = ? AND friend_user_id = ?) OR (user_id = ? AND friend_user_id = ?)", user.id, targetId, targetId, user.id);
      this.audit?.log(user, "friend.remove", "user", targetId);
      rc.sendNoContent();
    });
    http.get("/api/v1/friends/remote/search", async (rc) => {
      const user = await this.requireUser(rc);
      const deviceId = String(rc.query.get("deviceId") || "").trim();
      const q = String(rc.query.get("q") || "").trim();
      if (!deviceId) throw new HttpError(400, "VALIDATION_ERROR", "deviceId is required");
      const fed = (this.ctx as any).get?.("federation");
      if (!fed) throw new HttpError(503, "FEDERATION_UNAVAILABLE", "Device federation unavailable");
      rc.sendJson(200, { users: await fed.searchRemoteUsers(deviceId, q), self: user });
    });
    http.post("/api/v1/friends/remote/requests", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const fed = (this.ctx as any).get?.("federation");
      if (!fed) throw new HttpError(503, "FEDERATION_UNAVAILABLE", "Device federation unavailable");
      const request = await fed.sendRemoteFriendRequest(user, {
        deviceId: String(body.deviceId || ""), userId: String(body.userId || ""), username: typeof body.username === "string" ? body.username : undefined,
        displayName: typeof body.displayName === "string" ? body.displayName : undefined, message: typeof body.message === "string" ? body.message : undefined,
      });
      rc.sendJson(201, { request });
    });
    http.post("/api/v1/friends/remote/requests/:id/respond", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body) || typeof body.accept !== "boolean") throw new HttpError(400, "VALIDATION_ERROR", "accept boolean required");
      const fed = (this.ctx as any).get?.("federation");
      if (!fed) throw new HttpError(503, "FEDERATION_UNAVAILABLE", "Device federation unavailable");
      const request = await fed.respondRemoteFriendRequest(user, rc.params.id, body.accept);
      rc.sendJson(200, { request });
    });
    http.post("/api/v1/friends/remote/invites", async (rc) => {
      const user = await this.requireUser(rc);
      const fed = (this.ctx as any).get?.("federation");
      if (!fed) throw new HttpError(503, "FEDERATION_UNAVAILABLE", "Device federation unavailable");
      rc.sendJson(201, { invite: fed.createRemoteFriendInvite(user) });
    });
    http.get("/api/v1/friends/remote/invites", async (rc) => {
      const user = await this.requireUser(rc);
      const fed = (this.ctx as any).get?.("federation");
      if (!fed) throw new HttpError(503, "FEDERATION_UNAVAILABLE", "Device federation unavailable");
      rc.sendJson(200, { invites: fed.listRemoteFriendInvites(user) });
    });
    http.post("/api/v1/friends/remote/invites/accept", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body) || typeof body.invite !== "string") throw new HttpError(400, "VALIDATION_ERROR", "invite string required");
      const fed = (this.ctx as any).get?.("federation");
      if (!fed) throw new HttpError(503, "FEDERATION_UNAVAILABLE", "Device federation unavailable");
      rc.sendJson(200, await fed.acceptRemoteFriendInvite(user, body.invite));
    });
    http.post("/api/v1/friends/invites", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson().catch(() => ({}));
      const maxUses = isRecord(body) && typeof body.maxUses === "number" && body.maxUses > 0 ? Math.floor(body.maxUses) : null;
      const expiresInHours = isRecord(body) && typeof body.expiresInHours === "number" && body.expiresInHours > 0 ? body.expiresInHours : null;
      const id = newId("inv");
      const code = randomToken(9).replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || randomToken(6);
      const now = nowIso();
      const expiresAt = expiresInHours ? new Date(Date.now() + expiresInHours * 3600_000).toISOString() : null;
      this.db.run("INSERT INTO invite_links (id, owner_user_id, code, max_uses, uses, expires_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)", id, user.id, code, maxUses, expiresAt, now);
      rc.sendJson(201, { invite: { id, code, maxUses, uses: 0, expiresAt, createdAt: now } });
    });
    http.get("/api/v1/friends/invites", async (rc) => {
      const user = await this.requireUser(rc);
      const rows = this.db.all<any>("SELECT * FROM invite_links WHERE owner_user_id = ? ORDER BY created_at DESC", user.id);
      rc.sendJson(200, { invites: rows.map((r) => ({ id: r.id, code: r.code, maxUses: r.max_uses, uses: r.uses, expiresAt: r.expires_at, createdAt: r.created_at })) });
    });
    http.post("/api/v1/friends/invites/:code/accept", async (rc) => {
      const user = await this.requireUser(rc);
      const inv = this.db.get<any>("SELECT * FROM invite_links WHERE code = ?", rc.params.code);
      if (!inv) throw new HttpError(404, "INVITE_NOT_FOUND", "Invite code not found");
      if (inv.owner_user_id === user.id) throw new HttpError(400, "SELF_INVITE", "Cannot accept your own invite");
      if (inv.expires_at && new Date(inv.expires_at).getTime() <= Date.now()) throw new HttpError(410, "INVITE_EXPIRED", "Invite code expired");
      if (inv.max_uses !== null && Number(inv.uses) >= Number(inv.max_uses)) throw new HttpError(410, "INVITE_EXHAUSTED", "Invite code has no uses left");
      const now = nowIso();
      this.db.transaction(() => {
        this.db.run("INSERT OR IGNORE INTO friendships (user_id, friend_user_id, created_at) VALUES (?, ?, ?)", inv.owner_user_id, user.id, now);
        this.db.run("INSERT OR IGNORE INTO friendships (user_id, friend_user_id, created_at) VALUES (?, ?, ?)", user.id, inv.owner_user_id, now);
        this.db.run("UPDATE invite_links SET uses = uses + 1 WHERE id = ?", inv.id);
      });
      this.audit?.log(user, "friend.invite.accept", "user", String(inv.owner_user_id), { inviteId: inv.id });
      rc.sendJson(200, { friend: this.userPublic(String(inv.owner_user_id)) });
    });
    http.get("/api/v1/channel-contacts", async (rc) => {
      const user = await this.requireUser(rc);
      const rows = this.db.all<any>("SELECT * FROM channel_contacts WHERE owner_user_id = ? ORDER BY created_at DESC", user.id);
      rc.sendJson(200, {
        contacts: rows.map((r) => ({
          id: r.id, channel: r.channel, channelId: r.channel_id, externalId: r.external_id, displayName: r.display_name, linkedUserId: r.linked_user_id, createdAt: r.created_at,
        })),
      });
    });
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }
  private async requireUser(rc: RouteContext): Promise<UserPublic> {
    return await ((this.ctx as any).auth as AuthLike).requireUser(rc);
  }

  areFriends(a: string, b: string): boolean {
    return !!this.db.get<any>("SELECT 1 AS ok FROM friendships WHERE user_id = ? AND friend_user_id = ?", a, b);
  }

  userPublic(id: string): UserPublic | null {
    const row = this.db.get<any>("SELECT * FROM users WHERE id = ?", id);
    return row ? sanitizeUser(row) : null;
  }

  private getRequest(id: string) {
    const r = this.db.get<any>("SELECT * FROM friend_requests WHERE id = ?", id);
    if (!r) return null;
    return {
      id: r.id,
      fromUserId: r.from_user_id,
      toUserId: r.to_user_id,
      status: r.status,
      message: r.message,
      createdAt: r.created_at,
      respondedAt: r.responded_at ?? null,
      fromUser: this.userPublic(r.from_user_id),
      toUser: this.userPublic(r.to_user_id),
    };
  }

  overview(userId: string) {
    const friendRows = this.db.all<any>(
      "SELECT u.* FROM friendships f JOIN users u ON u.id = f.friend_user_id WHERE f.user_id = ? ORDER BY u.username",
      userId,
    );
    const incoming = this.db.all<any>("SELECT id FROM friend_requests WHERE to_user_id = ? AND status = 'pending' ORDER BY created_at DESC", userId).map((r) => this.getRequest(r.id));
    const outgoing = this.db.all<any>("SELECT id FROM friend_requests WHERE from_user_id = ? AND status = 'pending' ORDER BY created_at DESC", userId).map((r) => this.getRequest(r.id));
    const invites = this.db.all<any>("SELECT * FROM invite_links WHERE owner_user_id = ? ORDER BY created_at DESC", userId).map((r) => ({
      id: r.id, code: r.code, maxUses: r.max_uses, uses: r.uses, expiresAt: r.expires_at, createdAt: r.created_at,
    }));
    const fed = (this.ctx as any).get?.("federation") as {
      listRemoteFriends?: () => any[];
      listRemoteFriendRequests?: () => { incoming: any[]; outgoing: any[] };
      listRemoteFriendInvites?: (actor: UserPublic) => any[];
    } | undefined;
    const actor = this.userPublic(userId);
    const remoteFriends = fed?.listRemoteFriends ? fed.listRemoteFriends() : [];
    const remoteReqs = fed?.listRemoteFriendRequests ? fed.listRemoteFriendRequests() : { incoming: [], outgoing: [] };
    const remoteInvites = fed?.listRemoteFriendInvites && actor ? fed.listRemoteFriendInvites(actor) : [];
    return {
      friends: [...friendRows.map(sanitizeUser), ...remoteFriends],
      incoming: [...incoming, ...remoteReqs.incoming],
      outgoing: [...outgoing, ...remoteReqs.outgoing],
      invites,
      remoteInvites,
    };
  }
}

export default FriendsService;
