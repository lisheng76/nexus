import type { IncomingMessage } from "node:http";
import { Algorithm, hash, verify } from "@node-rs/argon2";
import { Context, Service } from "@deepseek-ai/cordis";
import type { ApiTokenPublic, Role, UserPublic, UserStatus, UserWithGrants } from "@nexus/contracts";
import {
  HttpError,
  asString,
  isRecord,
  newId,
  nowIso,
  randomToken,
  safeEqual,
  sanitizeUser,
  sha256Hex,
  type HttpServer,
  type RouteContext,
} from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

declare module "@deepseek-ai/cordis" {
  interface Context {
    auth: AuthService;
  }
}

interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}

export interface AuthConfig {
  adminUser?: string;
  adminPassword?: string;
}

const SESSION_COOKIE = "nexus_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;

async function hashPassword(password: string): Promise<string> {
  return hash(password, { algorithm: Algorithm.Argon2id });
}

async function verifyPassword(stored: string, password: string): Promise<boolean> {
  try {
    return await verify(stored, password);
  } catch {
    return false;
  }
}

export class AuthService extends Service {
  static inject = ["db", "http"] as string[];

  constructor(ctx: Context, config: AuthConfig = {}) {
    super(ctx, "auth");
    const http = ctx.http as HttpServer;
    this.registerRoutes(http);
    this.bootstrapAdmin(config).catch((err) => {
      ctx.logger.error("Failed to bootstrap admin: %s", err?.stack || err);
    });
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }

  private auditLog(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail: Record<string, unknown> = {}): void {
    try {
      this.db.run(
        "INSERT INTO audit_log (actor_user_id, actor_username, action, target_type, target_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        actor?.id || null,
        actor?.username || null,
        action,
        targetType,
        targetId,
        JSON.stringify(detail),
        nowIso(),
      );
    } catch {
      /* audit logging must not fail the request */
    }
  }

  private async bootstrapAdmin(config: AuthConfig): Promise<void> {
    const existing = this.db.get<any>("SELECT id FROM users WHERE role = 'superadmin' LIMIT 1");
    if (existing) return;
    const username = String(config.adminUser || process.env.NEXUS_ADMIN_USER || "admin").trim();
    let password = String(config.adminPassword || process.env.NEXUS_ADMIN_PASSWORD || "");
    let generated = false;
    if (!password) {
      password = randomToken(12);
      generated = true;
    }
    const user = await this.createUser({ username, password, displayName: username === "admin" ? "Administrator" : username, role: "superadmin", status: "active" });
    if (generated) {
      this.ctx.logger.warn("Created superadmin %s with generated password: %s", username, password);
    } else {
      this.ctx.logger.info("Created bootstrap superadmin %s", username);
    }
    this.auditLog(null, "system.bootstrap_admin", "user", user.id, { username });
  }

  hasAdmin(): boolean {
    return !!this.db.get<any>("SELECT id FROM users WHERE role = 'superadmin' LIMIT 1");
  }

  getSettingBool(key: string, fallback: boolean): boolean {
    const row = this.db.get<any>("SELECT value FROM settings WHERE key = ?", key);
    if (!row) return fallback;
    return row.value === "true" || row.value === "1";
  }

  async createUser(input: { username: unknown; password: unknown; displayName?: unknown; role?: unknown; status?: unknown; canRunCommands?: unknown }): Promise<UserPublic> {
    const username = asString(input.username, "username", { min: 3, max: 32, pattern: USERNAME_RE });
    const password = asString(input.password, "password", { min: 8, max: 200 });
    const displayName = input.displayName === undefined || input.displayName === null || input.displayName === ""
      ? username
      : asString(input.displayName, "displayName", { max: 80 });
    const role: Role = input.role === "superadmin" ? "superadmin" : input.role === "admin" ? "admin" : "user";
    if (input.role !== undefined && input.role !== "user" && input.role !== "superadmin" && input.role !== "admin") {
      throw new HttpError(400, "VALIDATION_ERROR", "role must be user, admin or superadmin");
    }
    if (input.canRunCommands !== undefined && typeof input.canRunCommands !== "boolean") {
      throw new HttpError(400, "VALIDATION_ERROR", "canRunCommands must be a boolean");
    }
    const canRunCommands = input.canRunCommands === true;
    const status: UserStatus = input.status === "disabled" ? "disabled" : "active";
    const dup = this.db.get<any>("SELECT id FROM users WHERE username = ? COLLATE NOCASE", username);
    if (dup) throw new HttpError(409, "USERNAME_TAKEN", "Username is already taken");
    const id = newId("usr");
    const now = nowIso();
    const passwordHash = await hashPassword(password);
    this.db.run(
      "INSERT INTO users (id, username, display_name, password_hash, role, status, can_run_commands, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, username, displayName, passwordHash, role, status, canRunCommands ? 1 : 0, now, now,
    );
    // li agent is the built-in default agent on every Nexus system.
    try {
      this.db.run("INSERT OR IGNORE INTO agent_grants (user_id, agent_id, granted_by, created_at) VALUES (?, 'li', NULL, ?)", id, now);
    } catch { /* best-effort */ }
    return sanitizeUser(this.db.get<any>("SELECT * FROM users WHERE id = ?", id));
  }

  listUsers(): UserWithGrants[] {
    const rows = this.db.all<any>("SELECT * FROM users ORDER BY created_at ASC");
    return rows.map((row) => {
      const grants = this.db.all<any>("SELECT agent_id FROM agent_grants WHERE user_id = ? ORDER BY agent_id", row.id);
      return { ...sanitizeUser(row), agentIds: grants.map((g) => String(g.agent_id)) };
    });
  }

  getUser(id: string): UserPublic | null {
    const row = this.db.get<any>("SELECT * FROM users WHERE id = ?", id);
    return row ? sanitizeUser(row) : null;
  }

  getUserWithGrants(id: string): UserWithGrants | null {
    const row = this.db.get<any>("SELECT * FROM users WHERE id = ?", id);
    if (!row) return null;
    const grants = this.db.all<any>("SELECT agent_id FROM agent_grants WHERE user_id = ? ORDER BY agent_id", row.id);
    return { ...sanitizeUser(row), agentIds: grants.map((g) => String(g.agent_id)) };
  }

  async updateUser(id: string, patch: Record<string, unknown>, actor: UserPublic, opts?: { allowSelf?: boolean }): Promise<UserWithGrants> {
    const row = this.db.get<any>("SELECT * FROM users WHERE id = ?", id);
    if (!row) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
    const sets: string[] = [];
    const params: any[] = [];
    if (patch.displayName !== undefined) {
      sets.push("display_name = ?");
      params.push(asString(patch.displayName, "displayName", { max: 80 }) || row.username);
    }
    if (patch.role !== undefined) {
      if (patch.role !== "user" && patch.role !== "superadmin" && patch.role !== "admin") throw new HttpError(400, "VALIDATION_ERROR", "role must be user, admin or superadmin");
      if (!opts?.allowSelf && id === actor.id && patch.role !== "superadmin") throw new HttpError(400, "CANNOT_DEMOTE_SELF", "You cannot demote yourself");
      if (patch.role !== "superadmin" && row.role === "superadmin") {
        const count = this.db.get<any>("SELECT COUNT(*) AS c FROM users WHERE role = 'superadmin' AND status = 'active'");
        if (Number(count?.c || 0) <= 1) throw new HttpError(400, "LAST_ADMIN", "Cannot remove the last superadmin");
      }
      sets.push("role = ?");
      params.push(patch.role);
    }
    if (patch.canRunCommands !== undefined) {
      if (actor.role !== "superadmin") throw new HttpError(403, "FORBIDDEN", "Only superadmin can change command permission");
      if (typeof patch.canRunCommands !== "boolean") throw new HttpError(400, "VALIDATION_ERROR", "canRunCommands must be a boolean");
      sets.push("can_run_commands = ?");
      params.push(patch.canRunCommands ? 1 : 0);
    }
    if (patch.status !== undefined) {
      if (patch.status !== "active" && patch.status !== "disabled") throw new HttpError(400, "VALIDATION_ERROR", "status must be active or disabled");
      if (!opts?.allowSelf && id === actor.id && patch.status !== "active") throw new HttpError(400, "CANNOT_DISABLE_SELF", "You cannot disable yourself");
      if (patch.status !== "active" && row.role === "superadmin") {
        const count = this.db.get<any>("SELECT COUNT(*) AS c FROM users WHERE role = 'superadmin' AND status = 'active'");
        if (Number(count?.c || 0) <= 1) throw new HttpError(400, "LAST_ADMIN", "Cannot disable the last active superadmin");
      }
      sets.push("status = ?");
      params.push(patch.status);
      if (patch.status !== "active") {
        this.db.run("DELETE FROM sessions WHERE user_id = ?", id);
      }
    }
    if (patch.password !== undefined) {
      const password = asString(patch.password, "password", { min: 8, max: 200 });
      sets.push("password_hash = ?");
      params.push(await hashPassword(password));
      this.db.run("DELETE FROM sessions WHERE user_id = ?", id);
    }
    if (sets.length) {
      sets.push("updated_at = ?");
      params.push(nowIso(), id);
      this.db.run(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`, ...params);
    }
    return this.getUserWithGrants(id)!;
  }

  async resetPassword(id: string, passwordRaw: unknown, actor: UserPublic): Promise<UserWithGrants> {
    const row = this.db.get<any>("SELECT * FROM users WHERE id = ?", id);
    if (!row) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
    if (actor.role !== "superadmin" && !(actor.role === "admin" && row.role === "user")) {
      throw new HttpError(403, "FORBIDDEN", "Admin can only reset local regular user passwords");
    }
    const password = asString(passwordRaw, "password", { min: 8, max: 200 });
    this.db.run("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", await hashPassword(password), nowIso(), id);
    this.db.run("DELETE FROM sessions WHERE user_id = ?", id);
    return this.getUserWithGrants(id)!;
  }

  async updateOwnProfile(user: UserPublic, patch: Record<string, unknown>): Promise<UserPublic> {
    const row = this.db.get<any>("SELECT * FROM users WHERE id = ?", user.id);
    if (!row) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
    const sets: string[] = [];
    const params: any[] = [];
    if (patch.displayName !== undefined) {
      sets.push("display_name = ?");
      params.push(asString(patch.displayName, "displayName", { max: 80 }) || row.username);
    }
    if (patch.newPassword !== undefined) {
      const currentPassword = asString(patch.currentPassword, "currentPassword", { min: 1, max: 200 });
      const ok = await verifyPassword(String(row.password_hash), currentPassword);
      if (!ok) throw new HttpError(400, "INVALID_CURRENT_PASSWORD", "Current password is incorrect");
      const newPassword = asString(patch.newPassword, "newPassword", { min: 8, max: 200 });
      sets.push("password_hash = ?");
      params.push(await hashPassword(newPassword));
    }
    if (sets.length) {
      sets.push("updated_at = ?");
      params.push(nowIso(), user.id);
      this.db.run(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`, ...params);
    }
    return this.getUser(user.id)!;
  }

  deleteUser(id: string, actor: UserPublic, opts?: { allowSelf?: boolean }): void {
    const row = this.db.get<any>("SELECT * FROM users WHERE id = ?", id);
    if (!row) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
    if (!opts?.allowSelf && id === actor.id) throw new HttpError(400, "CANNOT_DELETE_SELF", "You cannot delete yourself");
    if (row.role === "superadmin") {
      const count = this.db.get<any>("SELECT COUNT(*) AS c FROM users WHERE role = 'superadmin'");
      if (Number(count?.c || 0) <= 1) throw new HttpError(400, "LAST_ADMIN", "Cannot delete the last superadmin");
    }
    this.db.run("DELETE FROM users WHERE id = ?", id);
  }

  setUserAgents(userId: string, agentIds: unknown, actor: UserPublic): string[] {
    const target = this.getUser(userId);
    if (!target) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
    if (!Array.isArray(agentIds)) throw new HttpError(400, "VALIDATION_ERROR", "agentIds must be an array");
    const ids = Array.from(new Set(agentIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())));
    if (actor.role === "admin" && target.role !== "user") throw new HttpError(403, "FORBIDDEN", "管理员只能给普通用户授权智能体");
    const rbac = (this.ctx as any).get?.("rbac") as { canUseAgent?: (user: UserPublic, agentId: string) => boolean } | undefined;
    for (const agentId of ids) {
      const exists = this.db.get<any>("SELECT id FROM agents WHERE id = ?", agentId);
      if (!exists) throw new HttpError(400, "UNKNOWN_AGENT", `Unknown agent: ${agentId}`);
      if (actor.role === "admin" && rbac?.canUseAgent && !rbac.canUseAgent(actor, agentId)) {
        throw new HttpError(403, "AGENT_FORBIDDEN", `管理员只能授权自己可用的智能体：${agentId}`);
      }
    }
    const now = nowIso();
    this.db.transaction(() => {
      this.db.run("DELETE FROM agent_grants WHERE user_id = ?", userId);
      for (const agentId of ids) {
        this.db.run("INSERT INTO agent_grants (user_id, agent_id, granted_by, created_at) VALUES (?, ?, ?, ?)", userId, agentId, actor.id, now);
      }
    });
    return ids;
  }

  async login(usernameRaw: unknown, passwordRaw: unknown, meta: { ip?: string; userAgent?: string }): Promise<{ token: string; user: UserPublic }> {
    const username = asString(usernameRaw, "username", { min: 1, max: 64 });
    const password = asString(passwordRaw, "password", { min: 1, max: 200 });
    const row = this.db.get<any>("SELECT * FROM users WHERE username = ? COLLATE NOCASE", username);
    const ok = row ? await verifyPassword(String(row.password_hash), password) : false;
    if (!row || !ok) throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid username or password");
    if (row.status !== "active") throw new HttpError(403, "ACCOUNT_DISABLED", "Account is disabled");
    const now = nowIso();
    const token = randomToken(32);
    const sessionId = newId("ses");
    const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
    this.db.run(
      "INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)",
      sessionId, row.id, sha256Hex(token), now, expires, meta.ip || null, meta.userAgent || null,
    );
    this.db.run("UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?", now, now, row.id);
    return { token, user: sanitizeUser({ ...row, last_login_at: now, updated_at: now }) };
  }

  async register(input: { username: unknown; password: unknown; displayName?: unknown }): Promise<{ user: UserPublic; pendingApproval: boolean }> {
    if (!this.getSettingBool("registrationEnabled", false)) {
      throw new HttpError(403, "REGISTRATION_DISABLED", "User registration is disabled");
    }
    const requiresApproval = this.getSettingBool("registrationRequiresApproval", false);
    const user = await this.createUser({
      username: input.username,
      password: input.password,
      displayName: input.displayName,
      role: "user",
      status: requiresApproval ? "disabled" : "active",
    });
    return { user, pendingApproval: requiresApproval };
  }

  createSession(user: UserPublic, meta: { ip?: string; userAgent?: string }): string {
    const token = randomToken(32);
    const now = nowIso();
    const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
    this.db.run(
      "INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)",
      newId("ses"), user.id, sha256Hex(token), now, expires, meta.ip || null, meta.userAgent || null,
    );
    return token;
  }

  destroySessionByToken(token: string): void {
    if (!token) return;
    this.db.run("DELETE FROM sessions WHERE token_hash = ?", sha256Hex(token));
  }

  authenticate(req: IncomingMessage): UserPublic | null {
    const cookieHeader = String(req.headers.cookie || "");
    let cookieToken = "";
    for (const part of cookieHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx < 0) continue;
      if (part.slice(0, idx).trim() === SESSION_COOKIE) {
        try {
          cookieToken = decodeURIComponent(part.slice(idx + 1).trim());
        } catch {
          cookieToken = part.slice(idx + 1).trim();
        }
      }
    }
    const auth = String(req.headers.authorization || "");
    const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    if (bearer.startsWith("nx_")) {
      const row = this.db.get<any>(
        "SELECT t.id AS token_id, t.expires_at AS token_expires, u.* FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?",
        sha256Hex(bearer),
      );
      if (!row) return null;
      if (row.token_expires && new Date(row.token_expires).getTime() <= Date.now()) return null;
      if (row.status !== "active") return null;
      this.db.run("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", nowIso(), row.token_id);
      return sanitizeUser(row);
    }
    if (cookieToken) {
      const row = this.db.get<any>(
        "SELECT s.expires_at AS session_expires, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
        sha256Hex(cookieToken),
      );
      if (!row) return null;
      if (new Date(row.session_expires).getTime() <= Date.now()) {
        this.db.run("DELETE FROM sessions WHERE token_hash = ?", sha256Hex(cookieToken));
        return null;
      }
      if (row.status !== "active") return null;
      return sanitizeUser(row);
    }
    return null;
  }

  async requireUser(rc: RouteContext): Promise<UserPublic> {
    const user = this.authenticate(rc.req);
    if (!user) throw new HttpError(401, "UNAUTHENTICATED", "Authentication required");
    return user;
  }

  async requireAdmin(rc: RouteContext): Promise<UserPublic> {
    const user = await this.requireUser(rc);
    if (user.role !== "superadmin") throw new HttpError(403, "FORBIDDEN", "Superadmin role required");
    return user;
  }

  async requireManager(rc: RouteContext): Promise<UserPublic> {
    const user = await this.requireUser(rc);
    if (user.role !== "superadmin" && user.role !== "admin") throw new HttpError(403, "FORBIDDEN", "Admin role required");
    return user;
  }

  listApiTokens(userId: string): ApiTokenPublic[] {
    return this.db.all<any>("SELECT * FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC", userId).map((r) => ({
      id: String(r.id),
      userId: String(r.user_id),
      name: String(r.name),
      prefix: String(r.prefix),
      createdAt: String(r.created_at),
      lastUsedAt: r.last_used_at ?? null,
      expiresAt: r.expires_at ?? null,
    }));
  }

  createApiToken(userId: string, nameRaw: unknown): { token: string; record: ApiTokenPublic } {
    const name = asString(nameRaw, "name", { min: 1, max: 80 });
    const token = `nx_${randomToken(24)}`;
    const id = newId("tok");
    const prefix = token.slice(0, 12);
    const now = nowIso();
    this.db.run(
      "INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      id, userId, name, prefix, sha256Hex(token), now,
    );
    const row = this.db.get<any>("SELECT * FROM api_tokens WHERE id = ?", id);
    return {
      token,
      record: {
        id, userId, name, prefix,
        createdAt: String(row.created_at),
        lastUsedAt: row.last_used_at ?? null,
        expiresAt: row.expires_at ?? null,
      },
    };
  }

  deleteApiToken(userId: string, tokenId: string): void {
    const result = this.db.run("DELETE FROM api_tokens WHERE id = ? AND user_id = ?", tokenId, userId);
    if (result.changes === 0) throw new HttpError(404, "TOKEN_NOT_FOUND", "API token not found");
  }

  private setSessionCookie(rc: RouteContext, token: string): void {
    rc.setCookie(SESSION_COOKIE, token, { maxAge: SESSION_TTL_MS / 1000, httpOnly: true, sameSite: "Lax", path: "/" });
  }

  private registerRoutes(http: HttpServer): void {
    http.get("/api/v1/auth/setup", (rc) => {
      rc.sendJson(200, {
        needsSetup: !this.hasAdmin(),
        registrationEnabled: this.getSettingBool("registrationEnabled", false),
        registrationRequiresApproval: this.getSettingBool("registrationRequiresApproval", false),
      });
    });

    http.post("/api/v1/auth/login", async (rc) => {
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const { token, user } = await this.login(body.username, body.password, { ip: rc.ip, userAgent: String(rc.req.headers["user-agent"] || "") });
      this.setSessionCookie(rc, token);
      rc.sendJson(200, { user });
    });

    http.post("/api/v1/auth/register", async (rc) => {
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const { user, pendingApproval } = await this.register({ username: body.username, password: body.password, displayName: body.displayName });
      if (!pendingApproval) {
        const token = this.createSession(user, { ip: rc.ip, userAgent: String(rc.req.headers["user-agent"] || "") });
        this.setSessionCookie(rc, token);
      }
      rc.sendJson(201, { user, pendingApproval });
    });

    http.post("/api/v1/auth/logout", (rc) => {
      const token = rc.getCookie(SESSION_COOKIE);
      if (token) this.destroySessionByToken(token);
      rc.clearCookie(SESSION_COOKIE);
      rc.sendJson(200, { ok: true });
    });

    http.get("/api/v1/auth/me", async (rc) => {
      const user = await this.requireUser(rc);
      rc.sendJson(200, { user, isAdmin: user.role === "superadmin" });
    });

    http.get("/api/v1/auth/tokens", async (rc) => {
      const user = await this.requireUser(rc);
      rc.sendJson(200, { tokens: this.listApiTokens(user.id) });
    });

    http.put("/api/v1/settings/profile", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const updated = await this.updateOwnProfile(user, body);
      this.auditLog(user, "user.profile.update", "user", user.id);
      rc.sendJson(200, { user: updated });
    });

    http.post("/api/v1/auth/tokens", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      const { token, record } = this.createApiToken(user.id, isRecord(body) ? body.name : undefined);
      this.auditLog(user, "token.create", "api_token", record.id, { name: record.name });
      rc.sendJson(201, { token, record });
    });

    http.delete("/api/v1/auth/tokens/:id", async (rc) => {
      const user = await this.requireUser(rc);
      this.deleteApiToken(user.id, rc.params.id);
      this.auditLog(user, "token.delete", "api_token", rc.params.id);
      rc.sendNoContent();
    });

    http.get("/api/v1/users", async (rc) => {
      await this.requireManager(rc);
      let deviceId = "";
      let deviceName = "";
      try {
        const row = this.db.get<any>("SELECT device_id, name FROM local_device WHERE id = 1");
        deviceId = String(row?.device_id || "");
        deviceName = String(row?.name || "");
      } catch { /* federation plugin not ready */ }
      rc.sendJson(200, {
        users: this.listUsers().map((u) => ({ ...u, deviceId, deviceName, remote: false })),
      });
    });

    http.post("/api/v1/users", async (rc) => {
      const actor = await this.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const user = await this.createUser({ username: body.username, password: body.password, displayName: body.displayName, role: body.role, status: body.status, canRunCommands: body.canRunCommands });
      this.auditLog(actor, "user.create", "user", user.id, { username: user.username, role: user.role });
      rc.sendJson(201, { user: this.getUserWithGrants(user.id) || user });
    });

    http.patch("/api/v1/users/:id", async (rc) => {
      const actor = await this.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const user = await this.updateUser(rc.params.id, body, actor);
      this.auditLog(actor, "user.update", "user", user.id, { fields: Object.keys(body).filter((k) => k !== "password") });
      rc.sendJson(200, { user });
    });

    http.post("/api/v1/users/:id/reset-password", async (rc) => {
      const actor = await this.requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const user = await this.resetPassword(rc.params.id, body.password, actor);
      this.auditLog(actor, "user.password.reset", "user", user.id, {});
      rc.sendJson(200, { user });
    });

    http.delete("/api/v1/users/:id", async (rc) => {
      const actor = await this.requireAdmin(rc);
      this.deleteUser(rc.params.id, actor);
      this.auditLog(actor, "user.delete", "user", rc.params.id);
      rc.sendNoContent();
    });

    http.get("/api/v1/users/:id/agents", async (rc) => {
      await this.requireManager(rc);
      const target = this.getUserWithGrants(rc.params.id);
      if (!target) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
      rc.sendJson(200, { userId: target.id, agentIds: target.agentIds });
    });

    http.put("/api/v1/users/:id/agents", async (rc) => {
      const actor = await this.requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const agentIds = this.setUserAgents(rc.params.id, body.agentIds, actor);
      this.auditLog(actor, "user.agents.update", "user", rc.params.id, { agentIds });
      rc.sendJson(200, { userId: rc.params.id, agentIds });
    });
  }
}

export default AuthService;
