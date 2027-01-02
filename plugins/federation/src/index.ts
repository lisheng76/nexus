import { Context, Service } from "@deepseek-ai/cordis";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { hostname, networkInterfaces } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import dgram from "node:dgram";
import { HttpError, NEXUS_VERSION, asString, isRecord, newId, nowIso, randomToken, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";
import { DEFAULT_REMOTE_TRANSFER_BYTES, formatSizeLimit, type AgentDefinition, type UserPublic } from "@nexus/contracts";
import type { AgentRunInput, AgentRunResult, AgentStreamEvent } from "@nexus/plugin-agents/adapters";

declare module "@deepseek-ai/cordis" {
  interface Context {
    federation: FederationService;
  }
}

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
  getUser(id: string): UserPublic | null;
  listUsers(): any[];
  createUser(input: any): Promise<UserPublic>;
  updateUser(id: string, patch: Record<string, unknown>, actor: UserPublic, opts?: { allowSelf?: boolean }): Promise<any>;
  resetPassword(id: string, password: unknown, actor: UserPublic): Promise<any>;
  deleteUser(id: string, actor: UserPublic, opts?: { allowSelf?: boolean }): void;
  setUserAgents(userId: string, agentIds: unknown, actor: UserPublic): string[];
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}
interface AgentsLike {
  listAll(): AgentDefinition[];
  getAgent(id: string): AgentDefinition | null;
  create(body: Record<string, unknown>, actor?: UserPublic | null): AgentDefinition;
  update(id: string, patch: Record<string, unknown>, actor?: UserPublic | null): AgentDefinition;
  delete(id: string): void;
  run(agent: AgentDefinition, input: AgentRunInput): Promise<AgentRunResult>;
}
interface FilesLike {
  transferForPeer(request: unknown): Promise<unknown>;
  openPreview(owner: string, name: string, draft: unknown, load: (asset: string) => Promise<{bytes: Buffer}>): {url: string; session: string};
  previewForPeer(entry: string, asset: string): Promise<any>;
  workspaceRoot(userId: string): string;
  hostListRootsForPeer(): Array<{ name: string; path: string }>;
  hostListForPeer(path: string): Promise<any>;
  hostReadTextForPeer(path: string): Promise<any>;
  hostReadBase64ForPeer(path: string): Promise<any>;
  hostArchiveBase64ForPeer(path: string): Promise<any>;
  hostWriteForPeer(path: string, content: string): Promise<any>;
  hostMkdirForPeer(path: string): Promise<any>;
  hostDeleteForPeer(path: string, recursive: boolean): Promise<any>;
  hostMoveForPeer(from: string, to: string): Promise<any>;
  hostUploadForPeer(path: string, dataBase64: string): Promise<any>;
  remoteTransferLimit(userId: string): number;
  saveTempUpload(stream: AsyncIterable<any>, limit: number, message: string): Promise<{ dir: string; file: string; size: number }>;
  transferTempToPeer(federation: any, deviceId: string, targetDir: string, localFile: string, name: string): Promise<any>;
  transferPeerToTemp(federation: any, deviceId: string, remotePath: string, maxBytes: number, message: string): Promise<{ dir: string; entry: string; name: string; isDir: boolean }>;
  sendTempDownload(rc: RouteContext, temp: { dir: string; entry: string; name: string; isDir: boolean }, maxBytes: number): Promise<void>;
}
interface RbacLike {
  availableAgents(user: UserPublic): AgentDefinition[];
  canUseAgent(user: UserPublic, agentId: string): boolean;
}
interface ProvidersLike {
  listGlobalProviderSecrets(): any[];
  upsertFederatedProvider(deviceId: string, p: any): void;
  removeFederatedProviders(deviceId: string, keepIds?: string[]): void;
}
interface McpLike {
  listSystemForPeer(): any[];
  upsertFederatedMcp(deviceId: string, deviceName: string, server: any): void;
  removeFederatedMcp(deviceId: string, keepIds?: string[]): void;
  callSystemForPeer(id: string, toolName: string, args: Record<string, unknown>): Promise<{ text: string }>;
}

type LocalDeviceRow = {
  device_id: string;
  name: string;
  token: string;
  token_hash: string;
  public_key: string;
  private_key: string;
  relay_url: string;
  created_at: string;
  updated_at: string;
};

type DeviceRow = {
  id: string;
  name: string;
  address: string;
  port: number;
  public_key: string;
  token: string;
  source: string;
  online: number;
  last_seen: string | null;
  observed_ip: string;
  relay_url: string;
  created_at: string;
  updated_at: string;
};

type Envelope = {
  v: 1;
  kind: string;
  id: string;
  from: string;
  to: string;
  ts: number;
  payload: string;
  signature: string;
};

type EmbeddedRelayDevice = {
  id: string;
  name: string;
  address: string;
  port: number;
  publicKey: string;
  tokenHash: string;
  observedIp: string;
  lastSeen: number;
};

const DEFAULT_RELAY_URL = "http://82.157.11.229:8090/";
const MAX_SYNC_FILE = 5 * 1024 * 1024;
const MAX_SYNC_TOTAL = 15 * 1024 * 1024;

function envMs(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}
const RELAY_ONLINE_MS = 30_000;
const RELAY_DEVICE_TTL_MS = envMs("NEXUS_RELAY_DEVICE_TTL_MS", 120_000);

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
function normalizeRelayUrl(raw: string): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  return s.endsWith("/") ? s : `${s}/`;
}
function safeSegment(value: string): string {
  return String(value || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "unknown";
}
function splitRemotePath(path: string) {
  const value = String(path || "");
  const idx = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  if (idx < 0) return { dir: "", name: value };
  let dir = value.slice(0, idx);
  if (!dir) dir = value[idx];
  else if (/^[A-Za-z]:$/.test(dir)) dir += value[idx];
  return { dir, name: value.slice(idx + 1) };
}
function safeRelativePath(raw: string): string {
  const norm = String(raw || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = norm.split("/").filter((p) => p && p !== "." && p !== "..");
  if (!parts.length) throw new HttpError(400, "VALIDATION_ERROR", "Invalid file path");
  return parts.join("/");
}
function lanAddress(): string {
  const env = process.env.NEXUS_PUBLIC_URL;
  if (env) return env.replace(/\/+$/, "");
  const port = Number(process.env.NEXUS_PORT || 8091);
  const ifaces = networkInterfaces();
  const ips: string[] = [];
  for (const list of Object.values(ifaces)) {
    for (const item of list || []) {
      if (item.family === "IPv4" && !item.internal && !item.address.startsWith("169.254.")) ips.push(item.address);
    }
  }
  const preferred = ips.find((ip) => /^10\./.test(ip)) || ips.find((ip) => /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) || ips.find((ip) => /^192\.168\./.test(ip));
  const ip = preferred || ips[0] || "";
  return `http://${ip || "127.0.0.1"}:${port}`;
}

export class FederationService extends Service {
  static inject = ["db", "http", "auth", "audit", "files", "agents", "friends", "rbac", "providers"] as string[];
  private localCache: LocalDeviceRow | null = null;
  private timers: NodeJS.Timeout[] = [];
  private udp: dgram.Socket | null = null;
  private relayOnline = false;
  private lastRelaySync = 0;
  private syncing = new Set<string>();
  private lastSyncAt = new Map<string, number>();
  private pendingRpc = new Map<string, { resolve: (v: any) => void; reject: (e: any) => void; timer: NodeJS.Timeout }>();
  private pendingRuns = new Map<string, { onEvent: (ev: AgentStreamEvent) => void; resolve: (v: AgentRunResult) => void; reject: (e: any) => void; timer: NodeJS.Timeout }>();
  private retryFriendAt = 0;
  private embeddedRelayDevices = new Map<string, EmbeddedRelayDevice>();
  private embeddedRelayInbox = new Map<string, Array<Record<string, unknown>>>();

  constructor(ctx: Context) {
    super(ctx, "federation");
    this.ensureLocalDevice();
    try {
      this.db.run("CREATE TABLE IF NOT EXISTS remote_file_shares (token TEXT PRIMARY KEY, device_id TEXT NOT NULL, path TEXT NOT NULL, created_at TEXT NOT NULL)");
      try { this.db.run("ALTER TABLE remote_file_shares ADD COLUMN max_bytes INTEGER"); } catch { /* already present */ }
    } catch { /* ignore */ }
    const http = ctx.http as HttpServer;
    this.registerRoutes(http);
    this.registerPeerRoutes(http);
    this.registerEmbeddedRelayRoutes(http);
    this.startLoops();
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private get auth(): AuthLike {
    return this.ctx.auth as unknown as AuthLike;
  }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }
  private get agents(): AgentsLike {
    return (this.ctx as any).agents as AgentsLike;
  }
  private get files(): FilesLike {
    return (this.ctx as any).files as FilesLike;
  }
  private get rbac(): RbacLike {
    return (this.ctx as any).rbac as RbacLike;
  }
  private get providers(): ProvidersLike {
    return (this.ctx as any).providers as ProvidersLike;
  }
  private get mcp(): McpLike | null {
    try { return ((this.ctx as any).get?.("mcp") || null) as McpLike | null; } catch { return null; }
  }
  private get settings(): any {
    try { return (this.ctx as any).get?.("settings") || null; } catch { return null; }
  }

  private ensureLocalDevice(): LocalDeviceRow {
    if (this.localCache) return this.localCache;
    let row = this.db.get<any>("SELECT * FROM local_device WHERE id = 1");
    if (!row) {
      const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const deviceId = `dev_${randomBytes(6).toString("hex")}`;
      const token = `nxdev_${randomToken(24)}`;
      const name = `${hostname()}-${deviceId.slice(-4)}`;
      const publicKey = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
      const privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      const relayEnv = process.env.NEXUS_RELAY_URL;
      const relayUrl = normalizeRelayUrl(relayEnv === undefined ? DEFAULT_RELAY_URL : relayEnv);
      const now = nowIso();
      this.db.run(
        "INSERT INTO local_device (id, device_id, name, token, token_hash, public_key, private_key, relay_url, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        deviceId, name, token, sha256Hex(token), publicKey, privateKey, relayUrl, now, now,
      );
      row = this.db.get<any>("SELECT * FROM local_device WHERE id = 1");
    }
    this.localCache = row as LocalDeviceRow;
    return this.localCache;
  }

  private get local(): LocalDeviceRow {
    return this.ensureLocalDevice();
  }

  private requireSuper(rc: RouteContext): Promise<UserPublic> {
    return (async () => {
      const user = await this.auth.requireUser(rc);
      if (user.role !== "superadmin") throw new HttpError(403, "FORBIDDEN", "Superadmin role required");
      return user;
    })();
  }

  private superadminUser(): UserPublic | null {
    const row = this.db.get<any>("SELECT * FROM users WHERE role = 'superadmin' AND status = 'active' ORDER BY created_at ASC LIMIT 1");
    if (!row) return null;
    return {
      id: String(row.id), username: String(row.username), displayName: String(row.display_name || row.username),
      role: "superadmin", status: "active", createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  private localInfo() {
    const l = this.local;
    const address = lanAddress();
    const port = Number(process.env.NEXUS_PORT || 8091);
    const invite = `nexus-device:${Buffer.from(JSON.stringify({ url: address, token: l.token })).toString("base64url")}`;
    return {
      id: l.device_id,
      name: l.name,
      token: l.token,
      relayUrl: l.relay_url,
      address,
      port,
      publicKey: l.public_key,
      invite,
      relayOnline: this.relayOnline,
    };
  }

  private registerRoutes(http: HttpServer): void {
    http.get("/api/v1/federation/info", async (rc) => {
      await this.requireSuper(rc);
      rc.sendJson(200, { device: this.localInfo(), devices: this.listDevices(true) });
    });

    http.put("/api/v1/federation/settings", async (rc) => {
      const actor = await this.requireSuper(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const sets: string[] = [];
      const params: any[] = [];
      if (body.name !== undefined) {
        const name = asString(body.name, "name", { min: 1, max: 120 });
        sets.push("name = ?"); params.push(name);
      }
      if (body.relayUrl !== undefined) {
        const url = normalizeRelayUrl(asString(body.relayUrl, "relayUrl", { max: 300 }));
        if (url) { try { new URL(url); } catch { throw new HttpError(400, "VALIDATION_ERROR", "Invalid relay URL"); } }
        sets.push("relay_url = ?"); params.push(url);
      }
      if (sets.length) {
        sets.push("updated_at = ?"); params.push(nowIso());
        this.db.run(`UPDATE local_device SET ${sets.join(", ")} WHERE id = 1`, ...params);
        this.localCache = null;
      }
      this.audit?.log(actor, "federation.settings.update", "device", this.local.device_id, { fields: Object.keys(body) });
      void this.tickRelay();
      rc.sendJson(200, { device: this.localInfo() });
    });

    http.post("/api/v1/federation/token/reset", async (rc) => {
      const actor = await this.requireSuper(rc);
      const token = `nxdev_${randomToken(24)}`;
      this.db.run("UPDATE local_device SET token = ?, token_hash = ?, updated_at = ? WHERE id = 1", token, sha256Hex(token), nowIso());
      this.localCache = null;
      this.audit?.log(actor, "federation.token.reset", "device", this.local.device_id);
      void this.tickRelay();
      rc.sendJson(200, { device: this.localInfo() });
    });

    http.get("/api/v1/federation/devices", async (rc) => {
      const user = await this.auth.requireUser(rc);
      const devices = this.listDevices(user.role === "superadmin");
      rc.sendJson(200, { devices });
    });

    http.post("/api/v1/federation/devices", async (rc) => {
      const actor = await this.requireSuper(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      let url = typeof body.url === "string" ? body.url.trim() : "";
      let token = typeof body.token === "string" ? body.token.trim() : "";
      if (typeof body.invite === "string" && body.invite.trim()) {
        const parsed = this.parseDeviceInvite(body.invite.trim());
        url = parsed.url; token = parsed.token;
      }
      if (!url || !token) throw new HttpError(400, "VALIDATION_ERROR", "url and token are required");
      url = url.replace(/\/+$/, "");
      let parsedUrl: URL;
      try { parsedUrl = new URL(url); } catch { throw new HttpError(400, "VALIDATION_ERROR", "Invalid device URL"); }
      let info: any;
      try {
        const res = await fetch(`${url}/api/v1/peer/info`, { headers: { "x-nexus-device-token": token }, signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        info = await res.json();
      } catch (e) {
        throw new HttpError(400, "DEVICE_UNREACHABLE", `无法连接目标设备或 Token 无效：${String((e as Error)?.message || e)}`);
      }
      if (!info?.id) throw new HttpError(400, "INVALID_DEVICE", "Target did not return device info");
      const now = nowIso();
      const existing = this.db.get<any>("SELECT * FROM devices WHERE id = ?", info.id);
      const port = Number(parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80)) || 8091;
      if (existing) {
        this.db.run(
          "UPDATE devices SET name = ?, address = ?, port = ?, public_key = ?, token = ?, source = 'manual', online = 1, last_seen = ?, updated_at = ? WHERE id = ?",
          String(info.name || existing.name || info.id), url, port, String(info.publicKey || existing.public_key || ""), token, now, now, info.id,
        );
      } else {
        this.db.run(
          "INSERT INTO devices (id, name, address, port, public_key, token, source, online, last_seen, observed_ip, relay_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'manual', 1, ?, '', '', ?, ?)",
          info.id, String(info.name || info.id), url, port, String(info.publicKey || ""), token, now, now, now,
        );
      }
      this.audit?.log(actor, "federation.device.add", "device", String(info.id), { url, source: "manual" });
      const dev = this.getDevice(String(info.id))!;
      void this.syncDeviceAgents(dev);
      rc.sendJson(201, { device: this.deviceView(dev, true) });
    });

    http.patch("/api/v1/federation/devices/:id", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      if (body.name !== undefined) {
        const name = asString(body.name, "name", { min: 1, max: 120 });
        this.db.run("UPDATE devices SET name = ?, updated_at = ? WHERE id = ?", name, nowIso(), dev.id);
      }
      this.audit?.log(actor, "federation.device.update", "device", dev.id);
      rc.sendJson(200, { device: this.deviceView(this.getDevice(dev.id)!, true) });
    });

    http.delete("/api/v1/federation/devices/:id", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      this.removeDeviceProxies(dev.id);
      this.db.run("DELETE FROM devices WHERE id = ?", dev.id);
      this.audit?.log(actor, "federation.device.delete", "device", dev.id);
      rc.sendNoContent();
    });

    http.post("/api/v1/federation/devices/:id/refresh", async (rc) => {
      await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      await this.syncDeviceAgents(dev);
      rc.sendJson(200, { device: this.deviceView(this.getDevice(dev.id)!, true) });
    });

    // ---- Superadmin remote device filesystem access ----
    const peerFsProxy = (method: string, suffix: string, mutating: boolean) => {
      const routePath = `/api/v1/federation/devices/:id/fs/${suffix}`;
      (this.ctx.http as HttpServer).route(method, routePath, async (rc) => {
        const actor = await this.requireSuper(rc);
        const dev = this.requireDevice(rc.params.id);
        const q = method === "GET" ? (rc.query.get("path") ? `?path=${encodeURIComponent(String(rc.query.get("path")))}` : "") : "";
        const body = method === "GET" ? undefined : await rc.readJson().catch(() => ({}));
        const data = await this.callPeer(dev, method, `/api/v1/peer/fs/${suffix}${q}`, body);
        if (mutating) {
          const target = String(body?.path || body?.from || "");
          this.audit?.log(actor, `federation.fs.${suffix}`, "device_file", `${dev.id}:${target}`, { deviceId: dev.id, path: target, ...(body?.to ? { to: body.to } : {}) });
        }
        rc.sendJson(200, data);
      });
    };
    peerFsProxy("GET", "roots", false);
    peerFsProxy("GET", "list", false);
    peerFsProxy("POST", "search", false);
    peerFsProxy("GET", "read", false);
    peerFsProxy("GET", "raw", false);
    peerFsProxy("GET", "archive", false);
    peerFsProxy("POST", "write", true);
    peerFsProxy("POST", "mkdir", true);
    peerFsProxy("POST", "delete", true);
    peerFsProxy("POST", "move", true);
    peerFsProxy("POST", "upload", true);

    http.post("/api/v1/federation/devices/:id/fs/upload-raw", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const target = String(rc.query.get("path") || "").trim();
      if (!target) throw new HttpError(400, "VALIDATION_ERROR", "path is required");
      const limit = this.files.remoteTransferLimit(actor.id);
      const message = `远程传输文件不能超过 ${formatSizeLimit(limit)}`;
      const declared = Number(rc.req.headers["content-length"] || 0);
      if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, "FILE_TOO_LARGE", message);
      const { dir, name } = splitRemotePath(target);
      if (!dir || !name) throw new HttpError(400, "INVALID_PATH", "Invalid remote path");
      const temp = await this.files.saveTempUpload(rc.req, limit, message);
      try {
        await this.files.transferTempToPeer(this, dev.id, dir, temp.file, name);
        this.audit?.log(actor, "federation.fs.upload", "device_file", `${dev.id}:${target}`, { deviceId: dev.id, path: target, size: temp.size });
        rc.sendJson(200, { ok: true, path: target, size: temp.size });
      } finally {
        await rm(temp.dir, { recursive: true, force: true }).catch(() => {});
      }
    });

    http.get("/api/v1/federation/devices/:id/fs/download", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const target = String(rc.query.get("path") || "").trim();
      if (!target) throw new HttpError(400, "VALIDATION_ERROR", "path is required");
      const limit = this.files.remoteTransferLimit(actor.id);
      const temp = await this.files.transferPeerToTemp(this, dev.id, target, limit, `远程传输文件不能超过 ${formatSizeLimit(limit)}`);
      this.audit?.log(actor, "federation.fs.download", "device_file", `${dev.id}:${target}`, { deviceId: dev.id, path: target });
      await this.files.sendTempDownload(rc, temp, limit);
    });

    http.post("/api/v1/federation/devices/:id/fs/preview", async rc => {
      const actor = await this.requireSuper(rc);
      const id = this.requireDevice(rc.params.id).id;
      const body = await rc.readJson();
      const entry = String(body?.path || "");
      const name = entry.split(/[\\/]/).pop() || "";
      const load = async (asset: string) => {
        const query = new URLSearchParams({ entry, asset });
        const data = await this.callPeer(this.requireDevice(id), "GET", `/api/v1/peer/fs/preview?${query}`);
        return { bytes: Buffer.from(data.dataBase64, "base64") };
      };
      // Fetch the entry while the caller can still see peer errors (offline,
      // old gateway, size limit), and avoid a second transfer on navigation.
      let initial: { bytes: Buffer } | undefined = await load(name);
      rc.sendJson(200, this.files.openPreview(actor.id, name, body?.draft, async asset => {
        if (asset === name && initial) {
          const page = initial;
          initial = undefined;
          return page;
        }
        return load(asset);
      }));
    });

    http.post("/api/v1/federation/devices/:id/fs/share", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const path = String(body.path || "").trim();
      if (!path) throw new HttpError(400, "VALIDATION_ERROR", "path is required");
      const limit = this.files.remoteTransferLimit(actor.id);
      const existing = this.db.get<any>("SELECT token FROM remote_file_shares WHERE device_id = ? AND path = ?", dev.id, path);
      let token = existing?.token ? String(existing.token) : "";
      if (!token) {
        token = randomToken(18);
        this.db.run("INSERT INTO remote_file_shares (token, device_id, path, created_at, max_bytes) VALUES (?, ?, ?, ?, ?)", token, dev.id, path, nowIso(), limit);
      } else {
        this.db.run("UPDATE remote_file_shares SET max_bytes = ? WHERE token = ?", limit, token);
      }
      this.audit?.log(actor, "federation.fs.share", "device_file", `${dev.id}:${path}`, { deviceId: dev.id, path });
      rc.sendJson(200, { token, shareUrl: `/api/v1/share/remote-file/${token}` });
    });
    http.get("/api/v1/share/remote-file/:token", async (rc) => {
      const token = String(rc.params.token || "").trim();
      const row = token ? this.db.get<any>("SELECT * FROM remote_file_shares WHERE token = ?", token) : null;
      if (!row) throw new HttpError(404, "SHARE_NOT_FOUND", "Share link not found");
      const dev = this.getDevice(String(row.device_id));
      if (!dev) throw new HttpError(404, "DEVICE_NOT_FOUND", "Device not found");
      const limit = Number(row.max_bytes) > 0 ? Number(row.max_bytes) : DEFAULT_REMOTE_TRANSFER_BYTES;
      const temp = await this.files.transferPeerToTemp(this, dev.id, String(row.path), limit, `远程传输文件不能超过 ${formatSizeLimit(limit)}`);
      await this.files.sendTempDownload(rc, temp, limit);
    });

    http.get("/api/v1/federation/devices/:id/agents", async (rc) => {
      await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const res = await this.callPeer(dev, "GET", "/api/v1/peer/agents");
      rc.sendJson(200, { device: this.deviceView(dev, true), agents: Array.isArray(res?.agents) ? res.agents : [] });
    });

    http.post("/api/v1/federation/devices/:id/agents", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const res = await this.callPeer(dev, "POST", "/api/v1/peer/agents", body);
      await this.syncDeviceAgents(dev);
      this.audit?.log(actor, "federation.remote_agent.create", "agent", String(res?.agent?.id || ""), { deviceId: dev.id });
      rc.sendJson(201, res);
    });

    http.patch("/api/v1/federation/devices/:id/agents/:agentId", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const res = await this.callPeer(dev, "PATCH", `/api/v1/peer/agents/${encodeURIComponent(rc.params.agentId)}`, body);
      await this.syncDeviceAgents(dev);
      this.audit?.log(actor, "federation.remote_agent.update", "agent", rc.params.agentId, { deviceId: dev.id, fields: Object.keys(body) });
      rc.sendJson(200, res);
    });

    http.delete("/api/v1/federation/devices/:id/agents/:agentId", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      await this.callPeer(dev, "DELETE", `/api/v1/peer/agents/${encodeURIComponent(rc.params.agentId)}`);
      await this.syncDeviceAgents(dev);
      this.audit?.log(actor, "federation.remote_agent.delete", "agent", rc.params.agentId, { deviceId: dev.id });
      rc.sendNoContent();
    });

    http.get("/api/v1/federation/devices/:id/providers", async (rc) => {
      await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const res = await this.callPeer(dev, "GET", "/api/v1/peer/providers");
      rc.sendJson(200, { providers: Array.isArray(res?.providers) ? res.providers : [] });
    });

    // ---------- Cross-device user management (superadmin) ----------
    http.get("/api/v1/federation/users", async (rc) => {
      await this.requireSuper(rc);
      const localId = this.local.device_id;
      const localName = this.local.name;
      const localUsers = this.auth.listUsers().map((u: any) => ({
        ...u, deviceId: localId, deviceName: localName, remote: false,
      }));
      const rows = this.db.all<DeviceRow>("SELECT * FROM devices ORDER BY name ASC, id ASC");
      const devices = [
        { id: localId, name: localName, online: true, local: true },
        ...rows.map((d) => ({ id: d.id, name: d.name || d.id, online: Number(d.online) !== 0, local: false })),
      ];
      const targets = rows.filter((d) => Number(d.online) !== 0);
      const results = await Promise.allSettled(targets.map(async (dev) => {
        const res = await this.callPeer(dev, "GET", "/api/v1/peer/users");
        return (Array.isArray(res?.users) ? res.users : []).map((u: any) => ({
          ...u, deviceId: dev.id, deviceName: dev.name || dev.id, remote: true,
        }));
      }));
      const remoteUsers = results.flatMap((r) => r.status === "fulfilled" ? r.value : []);
      rc.sendJson(200, { users: [...localUsers, ...remoteUsers], devices });
    });
    http.post("/api/v1/federation/devices/:id/users", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const res = await this.callPeer(dev, "POST", "/api/v1/peer/users", body);
      this.audit?.log(actor, "federation.remote_user.create", "user", String(res?.user?.id || ""), { deviceId: dev.id, username: res?.user?.username });
      rc.sendJson(201, res);
    });
    http.patch("/api/v1/federation/devices/:id/users/:userId", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const res = await this.callPeer(dev, "PATCH", `/api/v1/peer/users/${encodeURIComponent(rc.params.userId)}`, body);
      this.audit?.log(actor, "federation.remote_user.update", "user", rc.params.userId, { deviceId: dev.id, fields: Object.keys(body) });
      rc.sendJson(200, res);
    });
    http.post("/api/v1/federation/devices/:id/users/:userId/reset-password", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const res = await this.callPeer(dev, "POST", `/api/v1/peer/users/${encodeURIComponent(rc.params.userId)}/reset-password`, body);
      this.audit?.log(actor, "federation.remote_user.password.reset", "user", rc.params.userId, { deviceId: dev.id });
      rc.sendJson(200, res);
    });
    http.delete("/api/v1/federation/devices/:id/users/:userId", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      await this.callPeer(dev, "DELETE", `/api/v1/peer/users/${encodeURIComponent(rc.params.userId)}`);
      this.audit?.log(actor, "federation.remote_user.delete", "user", rc.params.userId, { deviceId: dev.id });
      rc.sendNoContent();
    });
    http.put("/api/v1/federation/devices/:id/users/:userId/agents", async (rc) => {
      const actor = await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const res = await this.callPeer(dev, "PUT", `/api/v1/peer/users/${encodeURIComponent(rc.params.userId)}/agents`, body);
      this.audit?.log(actor, "federation.remote_user.agents.update", "user", rc.params.userId, { deviceId: dev.id, agentIds: res?.agentIds || [] });
      rc.sendJson(200, res);
    });
    http.get("/api/v1/federation/devices/:id/user-agents", async (rc) => {
      await this.requireSuper(rc);
      const dev = this.requireDevice(rc.params.id);
      const res = await this.callPeer(dev, "GET", "/api/v1/peer/all-agents");
      rc.sendJson(200, { agents: Array.isArray(res?.agents) ? res.agents : [] });
    });
  }

  private registerPeerRoutes(http: HttpServer): void {
    const wrap = (method: string, path: string, handler: (rc: RouteContext, fromId: string, body: any) => Promise<void> | void) => {
      http.route(method, path, async (rc) => {
        const body = method === "GET" || method === "DELETE" ? undefined : await rc.readJson().catch(() => ({}));
        const fromId = await this.verifyPeerHttp(rc, method, body);
        await handler(rc, fromId, body);
      });
    };
    wrap("GET", "/api/v1/peer/info", (rc) => {
      rc.sendJson(200, this.peerInfo());
    });
    wrap("GET", "/api/v1/peer/agents", (rc) => {
      rc.sendJson(200, this.peerListAgents());
    });
    wrap("POST", "/api/v1/peer/agents", (rc, _fromId, body) => {
      rc.sendJson(201, this.peerCreateAgent(body));
    });
    wrap("PATCH", "/api/v1/peer/agents/:id", (rc, _fromId, body) => {
      rc.sendJson(200, this.peerUpdateAgent(rc.params.id, body));
    });
    wrap("DELETE", "/api/v1/peer/agents/:id", (rc) => {
      this.peerDeleteAgent(rc.params.id);
      rc.sendNoContent();
    });
    wrap("GET", "/api/v1/peer/providers", (rc) => {
      rc.sendJson(200, this.peerProviders());
    });
    wrap("GET", "/api/v1/peer/global-providers", (rc) => {
      rc.sendJson(200, { providers: this.providers.listGlobalProviderSecrets() });
    });
    wrap("GET", "/api/v1/peer/search-defaults", (rc) => {
      const settings = this.settings;
      rc.sendJson(200, settings?.getGlobalSearchDefaults ? settings.getGlobalSearchDefaults() : {});
    });
    wrap("POST", "/api/v1/peer/search-defaults", (rc, _fromId, body) => {
      const settings = this.settings;
      const ok = !!(settings?.applyGlobalSearchDefaults && settings.applyGlobalSearchDefaults(body || {}));
      rc.sendJson(200, { ok });
    });
    wrap("GET", "/api/v1/peer/mcp/servers", (rc) => {
      const mcp = this.mcp;
      rc.sendJson(200, { servers: mcp ? mcp.listSystemForPeer() : [] });
    });
    wrap("POST", "/api/v1/peer/mcp/call", async (rc, _fromId, body) => {
      const mcp = this.mcp;
      if (!mcp) throw new HttpError(503, "MCP_UNAVAILABLE", "MCP service unavailable");
      const id = String(body?.id || "").trim();
      const tool = String(body?.tool || "").trim();
      const args = isRecord(body?.args) ? body.args : {};
      if (!id || !tool) throw new HttpError(400, "VALIDATION_ERROR", "id and tool are required");
      rc.sendJson(200, await mcp.callSystemForPeer(id, tool, args));
    });
    wrap("POST", "/api/v1/peer/agents/:id/run", async (rc, fromId, body) => {
      rc.res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
      const write = (obj: unknown) => { try { rc.res.write(`${JSON.stringify(obj)}\n`); } catch { /* ignore */ } };
      try {
        const result = await this.peerRunAgent(fromId, rc.params.id, body || {}, (ev) => write(ev));
        write({ type: "result", result });
      } catch (e) {
        write({ type: "result", result: { nativeSessionId: null, text: "", thinking: "", stopReason: "error", error: String((e as Error)?.message || e) } });
      }
      rc.res.end();
    });
    wrap("POST", "/api/v1/peer/fs/push", async (rc, fromId, body) => {
      await this.peerFsPush(fromId, body);
      rc.sendJson(200, { ok: true });
    });
    wrap("GET", "/api/v1/peer/fs/pull", async (rc, fromId) => {
      rc.sendJson(200, await this.peerFsPull(fromId, String(rc.query.get("workspaceId") || "")));
    });
    wrap("GET", "/api/v1/peer/fs/roots", (rc) => {
      rc.sendJson(200, { roots: this.files.hostListRootsForPeer() });
    });
    wrap("GET", "/api/v1/peer/fs/list", async (rc) => {
      rc.sendJson(200, await this.files.hostListForPeer(String(rc.query.get("path") || "")));
    });
    wrap("GET", "/api/v1/peer/fs/read", async (rc) => {
      rc.sendJson(200, await this.files.hostReadTextForPeer(String(rc.query.get("path") || "")));
    });
    wrap("POST", "/api/v1/peer/fs/search", async (rc, fromId, body) => {
      rc.sendJson(200, await this.files.searchForPeer(body, fromId));
    });
    wrap("POST", "/api/v1/peer/fs/transfer", async (rc, _fromId, body) => {
      rc.sendJson(200, await this.files.transferForPeer(body));
    });
    wrap("GET", "/api/v1/peer/fs/preview", async rc => {
      rc.sendJson(200, await this.files.previewForPeer(rc.query.get("entry") || "", rc.query.get("asset") || ""));
    });
    wrap("GET", "/api/v1/peer/fs/raw", async (rc) => {
      rc.sendJson(200, await this.files.hostReadBase64ForPeer(String(rc.query.get("path") || "")));
    });
    wrap("GET", "/api/v1/peer/fs/archive", async (rc) => {
      rc.sendJson(200, await this.files.hostArchiveBase64ForPeer(String(rc.query.get("path") || "")));
    });
    wrap("POST", "/api/v1/peer/fs/write", async (rc, _fromId, body) => {
      rc.sendJson(200, await this.files.hostWriteForPeer(String(body?.path || ""), String(body?.content || "")));
    });
    wrap("POST", "/api/v1/peer/fs/mkdir", async (rc, _fromId, body) => {
      rc.sendJson(200, await this.files.hostMkdirForPeer(String(body?.path || "")));
    });
    wrap("POST", "/api/v1/peer/fs/delete", async (rc, _fromId, body) => {
      rc.sendJson(200, await this.files.hostDeleteForPeer(String(body?.path || ""), !!body?.recursive));
    });
    wrap("POST", "/api/v1/peer/fs/move", async (rc, _fromId, body) => {
      rc.sendJson(200, await this.files.hostMoveForPeer(String(body?.from || ""), String(body?.to || "")));
    });
    wrap("POST", "/api/v1/peer/fs/upload", async (rc, _fromId, body) => {
      rc.sendJson(200, await this.files.hostUploadForPeer(String(body?.path || ""), String(body?.dataBase64 || "")));
    });
    wrap("GET", "/api/v1/peer/users/search", (rc) => {
      const q = String(rc.query.get("q") || "").trim().toLowerCase();
      const rows = this.db.all<any>("SELECT * FROM users WHERE status = 'active' ORDER BY username LIMIT 200");
      const users = rows.filter((r) => !q || String(r.username).toLowerCase().includes(q) || String(r.display_name || "").toLowerCase().includes(q))
        .slice(0, 30)
        .map((r) => ({ id: String(r.id), username: String(r.username), displayName: String(r.display_name || r.username), role: String(r.role) }));
      rc.sendJson(200, { users });
    });
    wrap("POST", "/api/v1/peer/friends/request", (rc, fromId, body) => {
      rc.sendJson(200, this.peerReceiveFriendRequest(fromId, body));
    });
    wrap("POST", "/api/v1/peer/friends/respond", (rc, fromId, body) => {
      rc.sendJson(200, this.peerReceiveFriendResponse(fromId, body));
    });
    wrap("POST", "/api/v1/peer/friends/remove", (rc, fromId, body) => {
      rc.sendJson(200, this.peerRemoveFriend(fromId, body));
    });
    wrap("POST", "/api/v1/peer/friends/invite-accept", (rc, fromId, body) => {
      rc.sendJson(200, this.peerAcceptFriendInvite(fromId, body));
    });
    wrap("GET", "/api/v1/peer/friends/:userId/agents", (rc) => {
      rc.sendJson(200, this.peerFriendAgents(rc.params.userId));
    });
    wrap("GET", "/api/v1/peer/users", (rc) => {
      rc.sendJson(200, this.peerListUsers());
    });
    wrap("POST", "/api/v1/peer/users", async (rc, fromId, body) => {
      rc.sendJson(201, await this.peerCreateUser(fromId, body));
    });
    wrap("GET", "/api/v1/peer/all-agents", (rc) => {
      rc.sendJson(200, { agents: this.agents.listAll() });
    });
    wrap("PATCH", "/api/v1/peer/users/:id", async (rc, fromId, body) => {
      rc.sendJson(200, await this.peerUpdateUser(fromId, rc.params.id, body));
    });
    wrap("POST", "/api/v1/peer/users/:id/reset-password", async (rc, fromId, body) => {
      rc.sendJson(200, await this.peerResetUserPassword(fromId, rc.params.id, body));
    });
    wrap("DELETE", "/api/v1/peer/users/:id", (rc, fromId) => {
      this.peerDeleteUser(fromId, rc.params.id);
      rc.sendNoContent();
    });
    wrap("PUT", "/api/v1/peer/users/:id/agents", (rc, fromId, body) => {
      rc.sendJson(200, this.peerSetUserAgents(fromId, rc.params.id, body));
    });
  }

  /** Optional built-in relay endpoints so any Nexus instance can act as a relay hub. */
  private registerEmbeddedRelayRoutes(http: HttpServer): void {
    const relayHealth = (rc: RouteContext) => {
      const now = Date.now();
      this.pruneEmbeddedRelay(now);
      rc.sendJson(200, {
        ok: true, name: "nexus-relay", version: NEXUS_VERSION,
        devices: this.embeddedRelayDevices.size,
        online: Array.from(this.embeddedRelayDevices.values()).filter((d) => now - d.lastSeen <= RELAY_ONLINE_MS).length,
      });
    };
    http.get("/health", relayHealth);
    http.get("/relay/health", relayHealth);
    http.post("/api/register", async (rc) => {
      const body = await rc.readJson().catch(() => ({}));
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const id = String(body.deviceId || "").trim();
      const name = String(body.name || id).slice(0, 120);
      const address = String(body.address || "").slice(0, 300);
      const port = Number(body.port) || 8091;
      const publicKey = String(body.publicKey || "").slice(0, 4000);
      const token = String(body.token || "");
      if (!/^[a-zA-Z0-9_-]{4,120}$/.test(id) || token.length < 8 || !publicKey) {
        throw new HttpError(400, "VALIDATION_ERROR", "deviceId, token and publicKey are required");
      }
      this.embeddedRelayDevices.set(id, {
        id, name, address, port, publicKey, tokenHash: sha256Hex(token),
        observedIp: String(rc.ip || "").replace(/^::ffff:/, ""), lastSeen: Date.now(),
      });
      rc.sendJson(200, { ok: true, deviceId: id, observedIp: rc.ip, relayTime: new Date().toISOString() });
    });
    http.post("/api/heartbeat", async (rc) => {
      const body = await rc.readJson().catch(() => ({}));
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const id = String(body.deviceId || "");
      const dev = this.embeddedRelayDevices.get(id);
      if (!dev || !safeEqual(sha256Hex(String(body.token || "")), dev.tokenHash)) throw new HttpError(401, "UNAUTHORIZED", "Unknown device or invalid token");
      if (body.address !== undefined) dev.address = String(body.address || "").slice(0, 300);
      if (body.name !== undefined) dev.name = String(body.name || id).slice(0, 120);
      dev.lastSeen = Date.now();
      rc.sendJson(200, { ok: true });
    });
    http.get("/api/devices", (rc) => {
      this.pruneEmbeddedRelay();
      const id = String(rc.query.get("deviceId") || "");
      const token = String(rc.query.get("token") || "");
      const dev = this.embeddedRelayDevices.get(id);
      if (!dev || !safeEqual(sha256Hex(token), dev.tokenHash)) throw new HttpError(401, "UNAUTHORIZED", "Unknown device or invalid token");
      dev.lastSeen = Date.now();
      const now = Date.now();
      const requesterIp = String(rc.ip || "").replace(/^::ffff:/, "");
      const devices = Array.from(this.embeddedRelayDevices.values()).filter((d) => d.id !== id).map((d) => ({
        id: d.id, name: d.name, address: d.address, port: d.port, publicKey: d.publicKey,
        observedIp: d.observedIp || requesterIp, online: now - d.lastSeen <= RELAY_ONLINE_MS,
        lastSeen: new Date(d.lastSeen).toISOString(),
        directCandidates: [d.address, d.observedIp ? `http://${d.observedIp}:${d.port || 8091}` : ""].filter(Boolean),
      }));
      rc.sendJson(200, { devices });
    });
    http.post("/api/forward", async (rc) => {
      const body = await rc.readJson().catch(() => ({}));
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const fromId = String(rc.req.headers["x-device-id"] || body.from || "");
      const token = String(rc.req.headers["x-device-token"] || body.token || "");
      const from = this.embeddedRelayDevices.get(fromId);
      if (!from || !safeEqual(sha256Hex(token), from.tokenHash)) throw new HttpError(401, "UNAUTHORIZED", "Unknown device or invalid token");
      from.lastSeen = Date.now();
      const to = String(body.to || "").trim();
      const envelope = body.envelope;
      if (!to || !envelope || typeof envelope !== "object") throw new HttpError(400, "VALIDATION_ERROR", "to and envelope are required");
      const delivered = this.embeddedRelayDevices.has(to);
      if (delivered) {
        const queue = this.embeddedRelayInbox.get(to) || [];
        queue.push(envelope as Record<string, unknown>);
        while (queue.length > 200) queue.shift();
        this.embeddedRelayInbox.set(to, queue);
      }
      rc.sendJson(200, { ok: true, delivered });
    });
    http.get("/api/inbox", (rc) => {
      const id = String(rc.query.get("deviceId") || "");
      const token = String(rc.query.get("token") || "");
      const dev = this.embeddedRelayDevices.get(id);
      if (!dev || !safeEqual(sha256Hex(token), dev.tokenHash)) throw new HttpError(401, "UNAUTHORIZED", "Unknown device or invalid token");
      dev.lastSeen = Date.now();
      const messages = this.embeddedRelayInbox.get(id) || [];
      this.embeddedRelayInbox.delete(id);
      rc.sendJson(200, { messages });
    });
  }

  private pruneEmbeddedRelay(now = Date.now()): void {
    for (const [id, dev] of this.embeddedRelayDevices) {
      if (now - dev.lastSeen <= RELAY_DEVICE_TTL_MS) continue;
      this.embeddedRelayDevices.delete(id);
      this.embeddedRelayInbox.delete(id);
    }
  }

  private cleanupStaleLanDevices(): void {
    try {
      const cutoff = new Date(Date.now() - 60_000).toISOString();
      const stale = this.db.all<any>("SELECT id FROM devices WHERE source = 'lan' AND (last_seen IS NULL OR last_seen < ?)", cutoff);
      for (const row of stale) {
        const id = String(row.id);
        this.removeDeviceProxies(id);
        this.db.run("DELETE FROM devices WHERE id = ?", id);
      }
    } catch { /* ignore */ }
  }

  // ---------- Device views / discovery ----------
  private getDevice(id: string): DeviceRow | null {
    return (this.db.get<any>("SELECT * FROM devices WHERE id = ?", id) as DeviceRow | undefined) || null;
  }
  private requireDevice(id: string): DeviceRow {
    const dev = this.getDevice(id);
    if (!dev) throw new HttpError(404, "DEVICE_NOT_FOUND", "Device not found");
    return dev;
  }
  private deviceView(d: DeviceRow, full = false) {
    const base: Record<string, unknown> = {
      id: d.id,
      name: d.name || d.id,
      address: d.address,
      port: d.port,
      source: d.source,
      online: Number(d.online) !== 0,
      lastSeen: d.last_seen,
      observedIp: d.observed_ip,
    };
    if (full) {
      base.publicKey = d.public_key;
      base.token = d.token;
      base.relayUrl = d.relay_url;
    }
    return base;
  }
  private listDevices(full = false) {
    return this.db.all<any>("SELECT * FROM devices ORDER BY online DESC, name ASC, id ASC").map((d: DeviceRow) => this.deviceView(d, full));
  }
  private parseDeviceInvite(input: string): { url: string; token: string } {
    let raw = input.trim();
    if (raw.startsWith("nexus-device:")) raw = raw.slice("nexus-device:".length);
    try {
      const text = Buffer.from(raw, "base64url").toString("utf8");
      const obj = JSON.parse(text);
      if (obj && typeof obj.url === "string" && typeof obj.token === "string") return { url: obj.url, token: obj.token };
    } catch { /* try raw JSON */ }
    try {
      const obj = JSON.parse(input);
      if (obj && typeof obj.url === "string" && typeof obj.token === "string") return { url: obj.url, token: obj.token };
    } catch { /* ignore */ }
    throw new HttpError(400, "VALIDATION_ERROR", "无效的设备邀请串");
  }
  private upsertDevice(input: { id: string; name?: string; address?: string; port?: number; publicKey?: string; source: string; online?: boolean; observedIp?: string; relayUrl?: string; token?: string; lastSeen?: string }) {
    const now = nowIso();
    const seenAt = input.lastSeen || now;
    const existing = this.getDevice(input.id);
    if (existing) {
      const online = input.online === undefined ? existing.online : input.online ? 1 : 0;
      this.db.run(
        "UPDATE devices SET name = ?, address = ?, port = ?, public_key = ?, online = ?, last_seen = ?, observed_ip = ?, relay_url = ?, token = ?, updated_at = ? WHERE id = ?",
        input.name || existing.name || input.id,
        input.address || existing.address,
        input.port || existing.port || 8091,
        input.publicKey || existing.public_key || "",
        online,
        seenAt,
        input.observedIp !== undefined ? input.observedIp : existing.observed_ip,
        input.relayUrl !== undefined ? input.relayUrl : existing.relay_url,
        input.token || existing.token || "",
        now,
        input.id,
      );
    } else {
      this.db.run(
        "INSERT INTO devices (id, name, address, port, public_key, token, source, online, last_seen, observed_ip, relay_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        input.id, input.name || input.id, input.address || "", input.port || 8091, input.publicKey || "", input.token || "", input.source,
        input.online === false ? 0 : 1, seenAt, input.observedIp || "", input.relayUrl || "", now, now,
      );
    }
  }

  // ---------- Crypto / relay ----------
  private deriveKey(peerPublicKeyPem: string): Buffer {
    const secret = diffieHellman({
      privateKey: createPrivateKey(this.local.private_key),
      publicKey: createPublicKey(peerPublicKeyPem),
    });
    return createHash("sha256").update(secret).digest();
  }
  private encryptFor(peerPublicKeyPem: string, obj: unknown): string {
    const key = this.deriveKey(peerPublicKeyPem);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(obj), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.from(JSON.stringify({ iv: iv.toString("base64"), tag: tag.toString("base64"), data: data.toString("base64") })).toString("base64");
  }
  private decryptFrom(peerPublicKeyPem: string, payload: string): any {
    const key = this.deriveKey(peerPublicKeyPem);
    const parsed = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parsed.iv, "base64"));
    decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
    const data = Buffer.concat([decipher.update(Buffer.from(parsed.data, "base64")), decipher.final()]);
    return JSON.parse(data.toString("utf8"));
  }
  private signEnvelope(from: string, to: string, kind: string, id: string, ts: number, payload: string): string {
    const data = `${from}|${to}|${kind}|${id}|${ts}|${payload}`;
    return sign("sha256", Buffer.from(data), createPrivateKey(this.local.private_key)).toString("base64");
  }
  private verifyEnvelope(env: Envelope, peerPublicKeyPem: string): boolean {
    const data = `${env.from}|${env.to}|${env.kind}|${env.id}|${env.ts}|${env.payload}`;
    try {
      return verify("sha256", Buffer.from(data), createPublicKey(peerPublicKeyPem), Buffer.from(env.signature, "base64"));
    } catch { return false; }
  }
  private async relayUrl(path: string): Promise<string> {
    return `${normalizeRelayUrl(this.local.relay_url)}${path.replace(/^\/+/, "")}`;
  }
  private async relayPost(path: string, body: unknown): Promise<any> {
    if (!this.local.relay_url) throw new Error("Relay URL not configured");
    const res = await fetch(await this.relayUrl(path), {
      method: "POST",
      headers: { "content-type": "application/json", "x-device-id": this.local.device_id, "x-device-token": this.local.token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`Relay HTTP ${res.status}`);
    return await res.json();
  }
  private async relayGet(path: string): Promise<any> {
    if (!this.local.relay_url) throw new Error("Relay URL not configured");
    const url = new URL(await this.relayUrl(path));
    url.searchParams.set("deviceId", this.local.device_id);
    url.searchParams.set("token", this.local.token);
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`Relay HTTP ${res.status}`);
    return await res.json();
  }

  private startLoops(): void {
    const tick = () => { void this.tickRelay(); };
    const inbox = () => { void this.pollInbox(); };
    const friends = () => { void this.retryPendingFriendRequests(); };
    const t1 = setInterval(tick, 2000); t1.unref?.();
    const t2 = setInterval(inbox, 500); t2.unref?.();
    const t3 = setInterval(friends, 4000); t3.unref?.();
    const t4 = setInterval(() => this.cleanupStaleLanDevices(), 10000); t4.unref?.();
    const t5 = setInterval(() => this.pruneEmbeddedRelay(), 15_000); t5.unref?.();
    this.timers.push(t1, t2, t3, t4, t5);
    setTimeout(tick, 200).unref?.();
    setTimeout(inbox, 300).unref?.();
    this.startLanDiscovery();
  }

  private async tickRelay(): Promise<void> {
    if (!this.local.relay_url) { this.relayOnline = false; return; }
    try {
      const address = lanAddress();
      const port = Number(process.env.NEXUS_PORT || 8091);
      await this.relayPost("/api/register", {
        deviceId: this.local.device_id,
        name: this.local.name,
        address,
        port,
        publicKey: this.local.public_key,
        token: this.local.token,
      });
      const res = await this.relayGet("/api/devices");
      this.relayOnline = true;
      const seen = new Set<string>();
      for (const d of res?.devices || []) {
        const id = String(d.id || ""); if (!id || id === this.local.device_id) continue;
        seen.add(id);
        const address = String(d.address || (d.observedIp ? `http://${d.observedIp}:${d.port || 8091}` : ""));
        const existing = this.getDevice(id);
        const parsedSeen = typeof d.lastSeen === "string" ? Date.parse(d.lastSeen) : NaN;
        const lastSeen = Number.isFinite(parsedSeen) ? new Date(parsedSeen).toISOString() : nowIso();
        this.upsertDevice({
          id, name: String(d.name || id), address: existing?.source === "manual" && existing.address ? existing.address : address,
          port: Number(d.port || 8091), publicKey: String(d.publicKey || ""), source: existing?.source === "manual" ? "manual" : "relay",
          online: !!d.online, observedIp: String(d.observedIp || ""), relayUrl: this.local.relay_url,
          token: existing?.token || "", lastSeen,
        });
        const dev = this.getDevice(id);
        if (dev && Number(dev.online) !== 0 && this.canUseRelay(dev)) {
          const last = this.lastSyncAt.get(id) || 0;
          if (Date.now() - last > 6000) { this.lastSyncAt.set(id, Date.now()); void this.syncDeviceAgents(dev); }
        }
      }
      for (const row of this.db.all<any>("SELECT * FROM devices WHERE source = 'relay'")) {
        if (!seen.has(String(row.id)) && Number(row.online) !== 0) {
          this.db.run("UPDATE devices SET online = 0, updated_at = ? WHERE id = ?", nowIso(), row.id);
          this.setProxiesEnabled(String(row.id), false);
        }
      }
      const staleCutoff = new Date(Date.now() - RELAY_DEVICE_TTL_MS).toISOString();
      const staleDevices = this.db.all<any>("SELECT id FROM devices WHERE source = 'relay' AND online = 0 AND (last_seen IS NULL OR last_seen < ?)", staleCutoff);
      for (const row of staleDevices) {
        const id = String(row.id);
        this.removeDeviceProxies(id);
        this.db.run("DELETE FROM devices WHERE id = ?", id);
        this.lastSyncAt.delete(id);
      }
    } catch {
      this.relayOnline = false;
    }
  }
  private canUseRelay(dev: DeviceRow): boolean { return !!dev.public_key; }

  private async ensureDevicePublicKey(deviceId: string): Promise<string> {
    const existing = this.getDevice(deviceId);
    if (existing?.public_key) return existing.public_key;
    await this.tickRelay();
    const refreshed = this.getDevice(deviceId);
    return refreshed?.public_key || "";
  }

  private async sendEnvelope(deviceId: string, kind: string, id: string, payload: unknown): Promise<void> {
    const dev = this.getDevice(deviceId);
    if (!dev) throw new HttpError(404, "DEVICE_NOT_FOUND", "Device not found");
    const publicKey = dev.public_key || await this.ensureDevicePublicKey(deviceId);
    if (!publicKey) throw new HttpError(503, "DEVICE_OFFLINE", "Device public key unavailable");
    const ts = Date.now();
    const encrypted = this.encryptFor(publicKey, payload);
    const env: Envelope = {
      v: 1, kind, id, from: this.local.device_id, to: deviceId, ts, payload: encrypted,
      signature: this.signEnvelope(this.local.device_id, deviceId, kind, id, ts, encrypted),
    };
    await this.relayPost("/api/forward", { to: deviceId, envelope: env });
  }

  private async pollInbox(): Promise<void> {
    if (!this.local.relay_url) return;
    try {
      const res = await this.relayGet("/api/inbox");
      const messages = Array.isArray(res?.messages) ? res.messages : [];
      for (const env of messages) {
        try { await this.handleEnvelope(env as Envelope); } catch { /* ignore malformed envelope */ }
      }
    } catch { /* relay offline */ }
  }

  private async handleEnvelope(env: Envelope): Promise<void> {
    if (!env || env.to !== this.local.device_id || !env.from) return;
    const publicKey = await this.ensureDevicePublicKey(env.from);
    if (!publicKey || !this.verifyEnvelope(env, publicKey)) return;
    const payload = this.decryptFrom(publicKey, env.payload);
    if (env.kind === "rpc_request") {
      const method = String(payload?.method || "GET").toUpperCase();
      const path = String(payload?.path || "/");
      const body = payload?.body;
      let status = 200; let responseBody: any = {};
      try {
        responseBody = await this.dispatchPeerRpc(env.from, method, path, body);
      } catch (e) {
        status = e instanceof HttpError ? e.status : 500;
        responseBody = { error: { code: e instanceof HttpError ? e.code : "PEER_ERROR", message: String((e as Error)?.message || e) } };
      }
      await this.sendEnvelope(env.from, "rpc_response", env.id, { status, body: responseBody });
      return;
    }
    if (env.kind === "rpc_response") {
      const pending = this.pendingRpc.get(env.id);
      if (!pending) return;
      this.pendingRpc.delete(env.id); clearTimeout(pending.timer);
      const status = Number(payload?.status || 500);
      if (status >= 400) {
        const err = payload?.body?.error || {};
        pending.reject(new HttpError(status, String(err.code || "PEER_ERROR"), String(err.message || `HTTP ${status}`)));
      } else pending.resolve(payload?.body);
      return;
    }
    if (env.kind === "run_request") {
      const id = env.id;
      const agentId = String(payload?.agentId || "");
      const body = payload?.body || {};
      const sendEvent = async (ev: AgentStreamEvent) => { try { await this.sendEnvelope(env.from, "run_event", id, { event: ev }); } catch { /* ignore */ } };
      let result: AgentRunResult;
      try {
        result = await this.peerRunAgent(env.from, agentId, body, (ev) => { void sendEvent(ev); });
      } catch (e) {
        result = { nativeSessionId: null, text: "", thinking: "", stopReason: "error", error: String((e as Error)?.message || e) };
      }
      try { await this.sendEnvelope(env.from, "run_result", id, { result }); } catch { /* ignore */ }
      return;
    }
    if (env.kind === "run_event") {
      const pending = this.pendingRuns.get(env.id);
      if (pending && payload?.event) pending.onEvent(payload.event as AgentStreamEvent);
      return;
    }
    if (env.kind === "run_result") {
      const pending = this.pendingRuns.get(env.id);
      if (!pending) return;
      this.pendingRuns.delete(env.id); clearTimeout(pending.timer);
      pending.resolve(payload?.result as AgentRunResult);
    }
  }

  private async dispatchPeerRpc(fromId: string, method: string, path: string, body: any): Promise<any> {
    const url = new URL(path, "http://peer.local");
    const p = url.pathname;
    if (method === "GET" && p === "/api/v1/peer/info") return this.peerInfo();
    if (method === "GET" && p === "/api/v1/peer/agents") return this.peerListAgents();
    if (method === "POST" && p === "/api/v1/peer/agents") return this.peerCreateAgent(body);
    let m = /^\/api\/v1\/peer\/agents\/([^/]+)$/.exec(p);
    if (m && method === "PATCH") return this.peerUpdateAgent(decodeURIComponent(m[1]), body);
    if (m && method === "DELETE") { this.peerDeleteAgent(decodeURIComponent(m[1])); return { ok: true }; }
    if (method === "GET" && p === "/api/v1/peer/providers") return this.peerProviders();
    if (method === "GET" && p === "/api/v1/peer/global-providers") return { providers: this.providers.listGlobalProviderSecrets() };
    if (method === "GET" && p === "/api/v1/peer/search-defaults") {
      const settings = this.settings;
      return settings?.getGlobalSearchDefaults ? settings.getGlobalSearchDefaults() : {};
    }
    if (method === "POST" && p === "/api/v1/peer/search-defaults") {
      const settings = this.settings;
      return { ok: !!(settings?.applyGlobalSearchDefaults && settings.applyGlobalSearchDefaults(body || {})) };
    }
    if (method === "GET" && p === "/api/v1/peer/mcp/servers") return { servers: this.mcp ? this.mcp.listSystemForPeer() : [] };
    if (method === "POST" && p === "/api/v1/peer/mcp/call") {
      const mcp = this.mcp;
      if (!mcp) throw new HttpError(503, "MCP_UNAVAILABLE", "MCP service unavailable");
      const id = String(body?.id || "").trim();
      const tool = String(body?.tool || "").trim();
      const args = isRecord(body?.args) ? body.args : {};
      if (!id || !tool) throw new HttpError(400, "VALIDATION_ERROR", "id and tool are required");
      return await mcp.callSystemForPeer(id, tool, args);
    }
    if (method === "GET" && p === "/api/v1/peer/fs/roots") return { roots: this.files.hostListRootsForPeer() };
    if (method === "GET" && p === "/api/v1/peer/fs/list") return await this.files.hostListForPeer(String(url.searchParams.get("path") || ""));
    if (method === "GET" && p === "/api/v1/peer/fs/read") return await this.files.hostReadTextForPeer(String(url.searchParams.get("path") || ""));
    if (method === "POST" && p === "/api/v1/peer/fs/search") return await this.files.searchForPeer(body, fromId);
    if (method === "POST" && p === "/api/v1/peer/fs/transfer") return await this.files.transferForPeer(body);
    if (method === "GET" && p === "/api/v1/peer/fs/preview") return await this.files.previewForPeer(url.searchParams.get("entry") || "", url.searchParams.get("asset") || "");
    if (method === "GET" && p === "/api/v1/peer/fs/raw") return await this.files.hostReadBase64ForPeer(String(url.searchParams.get("path") || ""));
    if (method === "GET" && p === "/api/v1/peer/fs/archive") return await this.files.hostArchiveBase64ForPeer(String(url.searchParams.get("path") || ""));
    if (method === "POST" && p === "/api/v1/peer/fs/write") return await this.files.hostWriteForPeer(String(body?.path || ""), String(body?.content || ""));
    if (method === "POST" && p === "/api/v1/peer/fs/mkdir") return await this.files.hostMkdirForPeer(String(body?.path || ""));
    if (method === "POST" && p === "/api/v1/peer/fs/delete") return await this.files.hostDeleteForPeer(String(body?.path || ""), !!body?.recursive);
    if (method === "POST" && p === "/api/v1/peer/fs/move") return await this.files.hostMoveForPeer(String(body?.from || ""), String(body?.to || ""));
    if (method === "POST" && p === "/api/v1/peer/fs/upload") return await this.files.hostUploadForPeer(String(body?.path || ""), String(body?.dataBase64 || ""));
    if (method === "POST" && p === "/api/v1/peer/fs/push") { await this.peerFsPush(fromId, body); return { ok: true }; }
    if (method === "GET" && p === "/api/v1/peer/fs/pull") return await this.peerFsPull(fromId, String(url.searchParams.get("workspaceId") || ""));
    if (method === "GET" && p === "/api/v1/peer/users/search") {
      const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
      const rows = this.db.all<any>("SELECT * FROM users WHERE status = 'active' ORDER BY username LIMIT 200");
      return { users: rows.filter((r) => !q || String(r.username).toLowerCase().includes(q) || String(r.display_name || "").toLowerCase().includes(q)).slice(0, 30).map((r) => ({ id: String(r.id), username: String(r.username), displayName: String(r.display_name || r.username), role: String(r.role) })) };
    }
    if (method === "POST" && p === "/api/v1/peer/friends/request") return this.peerReceiveFriendRequest(fromId, body);
    if (method === "POST" && p === "/api/v1/peer/friends/respond") return this.peerReceiveFriendResponse(fromId, body);
    if (method === "POST" && p === "/api/v1/peer/friends/remove") return this.peerRemoveFriend(fromId, body);
    if (method === "POST" && p === "/api/v1/peer/friends/invite-accept") return this.peerAcceptFriendInvite(fromId, body);
    m = /^\/api\/v1\/peer\/friends\/([^/]+)\/agents$/.exec(p);
    if (m && method === "GET") return this.peerFriendAgents(decodeURIComponent(m[1]));
    if (method === "GET" && p === "/api/v1/peer/users") return this.peerListUsers();
    if (method === "POST" && p === "/api/v1/peer/users") return await this.peerCreateUser(fromId, body);
    if (method === "GET" && p === "/api/v1/peer/all-agents") return { agents: this.agents.listAll() };
    m = /^\/api\/v1\/peer\/users\/([^/]+)\/agents$/.exec(p);
    if (m && method === "PUT") return this.peerSetUserAgents(fromId, decodeURIComponent(m[1]), body);
    m = /^\/api\/v1\/peer\/users\/([^/]+)\/reset-password$/.exec(p);
    if (m && method === "POST") return await this.peerResetUserPassword(fromId, decodeURIComponent(m[1]), body);
    m = /^\/api\/v1\/peer\/users\/([^/]+)$/.exec(p);
    if (m && method === "PATCH") return await this.peerUpdateUser(fromId, decodeURIComponent(m[1]), body);
    if (m && method === "DELETE") { this.peerDeleteUser(fromId, decodeURIComponent(m[1])); return { ok: true }; }
    throw new HttpError(404, "PEER_ROUTE_NOT_FOUND", `Unknown peer route: ${method} ${p}`);
  }

  // ---------- Peer HTTP auth + calls ----------
  private async verifyPeerHttp(rc: RouteContext, method: string, body: any): Promise<string> {
    const headers = rc.req.headers;
    const token = String(headers["x-nexus-device-token"] || "");
    const deviceId = String(headers["x-nexus-device-id"] || "").trim();
    if (token && safeEqual(token, this.local.token)) return deviceId || "manual";
    const publicKey = Buffer.from(String(headers["x-nexus-public-key"] || ""), "base64").toString("utf8");
    const ts = Number(headers["x-nexus-timestamp"] || 0);
    const signature = String(headers["x-nexus-signature"] || "");
    if (deviceId && publicKey && signature && Math.abs(Date.now() - ts) < 5 * 60_000) {
      const path = String(rc.req.url || "/");
      const bodyText = body === undefined ? "" : JSON.stringify(body);
      const data = `${method.toUpperCase()}\n${path}\n${ts}\n${sha256Hex(bodyText)}`;
      try {
        if (!verify("sha256", Buffer.from(data), createPublicKey(publicKey), Buffer.from(signature, "base64"))) {
          throw new HttpError(401, "INVALID_DEVICE_SIGNATURE", "Device signature invalid");
        }
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(401, "INVALID_DEVICE_SIGNATURE", "Device signature invalid");
      }
      const known = this.getDevice(deviceId);
      if (known?.public_key && known.public_key !== publicKey) throw new HttpError(401, "DEVICE_KEY_MISMATCH", "Device public key mismatch");
      return deviceId;
    }
    throw new HttpError(401, "PEER_UNAUTHORIZED", "Device authentication required");
  }

  private peerHeaders(method: string, path: string, body: any, targetToken = ""): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (targetToken) headers["x-nexus-device-token"] = targetToken;
    const ts = Date.now();
    const bodyText = body === undefined ? "" : JSON.stringify(body);
    const data = `${method.toUpperCase()}\n${path}\n${ts}\n${sha256Hex(bodyText)}`;
    const signature = sign("sha256", Buffer.from(data), createPrivateKey(this.local.private_key)).toString("base64");
    headers["x-nexus-device-id"] = this.local.device_id;
    headers["x-nexus-public-key"] = Buffer.from(this.local.public_key).toString("base64");
    headers["x-nexus-timestamp"] = String(ts);
    headers["x-nexus-signature"] = signature;
    return headers;
  }

  private directUrls(dev: DeviceRow): string[] {
    const urls: string[] = [];
    if (dev.address) urls.push(dev.address.replace(/\/+$/, ""));
    if (dev.observed_ip) urls.push(`http://${dev.observed_ip}:${dev.port || 8091}`);
    return Array.from(new Set(urls.filter(Boolean)));
  }

  // Remember a working relay briefly when a mobile network cannot reach LAN addresses.
  private fileRelayUntil = new Map<string, number>();

  async callPeer(deviceOrId: DeviceRow | string, method: string, path: string, body?: unknown): Promise<any> {
    const dev = typeof deviceOrId === "string" ? this.requireDevice(deviceOrId) : deviceOrId;
    const m = method.toUpperCase();
    const bodyText = body === undefined ? undefined : JSON.stringify(body);
    let lastError: unknown = null;
    const fileRequest = path.startsWith("/api/v1/peer/fs/");
    const canRelay = fileRequest && this.relayOnline && !!dev.public_key;
    const useRelay = canRelay && (this.fileRelayUntil.get(dev.id) || 0) > Date.now();
    const browsing = m === "GET" && /^\/api\/v1\/peer\/fs\/(roots|list)(\?|$)/.test(path);
    for (const base of useRelay ? [] : this.directUrls(dev)) {
      try {
        const res = await fetch(`${base}${path}`, {
          method: m,
          headers: this.peerHeaders(m, path, body, dev.token || ""),
          body: bodyText,
          signal: AbortSignal.timeout(canRelay && browsing ? 1200 : 20000),
        });
        const text = await res.text();
        let data: any = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        if (!res.ok) {
          const err = data?.error || {};
          throw new HttpError(res.status, String(err.code || "PEER_ERROR"), String(err.message || `HTTP ${res.status}`));
        }
        if (fileRequest) this.fileRelayUntil.delete(dev.id);
        return data;
      } catch (e) {
        if (e instanceof HttpError) {
          // A valid HTTP response from the peer means direct transport worked; do not mask it with relay.
          throw e;
        }
        lastError = e;
      }
    }
    if (this.relayOnline || this.local.relay_url) {
      const id = newId("rpc");
      const result = await new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => { this.pendingRpc.delete(id); reject(new HttpError(504, "DEVICE_TIMEOUT", "Device response timeout")); }, 15000);
        timer.unref?.();
        this.pendingRpc.set(id, { resolve, reject, timer });
        void this.sendEnvelope(dev.id, "rpc_request", id, { method: m, path, body: body ?? null }).catch((e) => {
          clearTimeout(timer); this.pendingRpc.delete(id);
          reject(new HttpError(503, "DEVICE_OFFLINE", `无法连接设备：${String((lastError as Error)?.message || (e as Error)?.message || e)}`));
        });
      }).catch(error => {
        if (useRelay) this.fileRelayUntil.delete(dev.id);
        throw error;
      });
      if (canRelay && !useRelay && lastError) this.fileRelayUntil.set(dev.id, Date.now() + 60000);
      return result;
    }
    throw new HttpError(503, "DEVICE_OFFLINE", `无法连接设备：${String((lastError as Error)?.message || "offline")}`);
  }

  private async callPeerRun(dev: DeviceRow, agentId: string, body: Record<string, unknown>, onEvent: (ev: AgentStreamEvent) => void, signal?: AbortSignal): Promise<AgentRunResult> {
    const path = `/api/v1/peer/agents/${encodeURIComponent(agentId)}/run`;
    const payload = { ...body, fromDeviceId: this.local.device_id };
    const bodyText = JSON.stringify(payload);
    let lastError: unknown = null;
    for (const base of this.directUrls(dev)) {
      try {
        const res = await fetch(`${base}${path}`, {
          method: "POST",
          headers: this.peerHeaders("POST", path, payload, dev.token || ""),
          body: bodyText,
          signal: signal || AbortSignal.timeout(300000),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          let err: any = {};
          try { err = JSON.parse(text)?.error || {}; } catch { /* ignore */ }
          throw new HttpError(res.status, String(err.code || "PEER_ERROR"), String(err.message || `HTTP ${res.status}`));
        }
        const reader = res.body?.getReader();
        if (!reader) throw new Error("No response stream");
        const decoder = new TextDecoder();
        let buffer = ""; let result: AgentRunResult | null = null;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, idx).trim(); buffer = buffer.slice(idx + 1);
            if (!line) continue;
            let obj: any; try { obj = JSON.parse(line); } catch { continue; }
            if (obj.type === "result") result = obj.result as AgentRunResult;
            else onEvent(obj as AgentStreamEvent);
          }
        }
        if (buffer.trim()) {
          try {
            const obj = JSON.parse(buffer.trim());
            if (obj.type === "result") result = obj.result;
          } catch { /* ignore */ }
        }
        if (result) return result;
        return { nativeSessionId: null, text: "", thinking: "", stopReason: "error", error: "远程设备未返回结果" };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        lastError = new Error(`${String(e)}${(e as any)?.cause ? `: ${String((e as any).cause)}` : ""}`);
      }
    }
    // Relay streaming fallback.
    const id = newId("run");
    return await new Promise<AgentRunResult>((resolve, reject) => {
      const timer = setTimeout(() => { this.pendingRuns.delete(id); reject(new HttpError(504, "DEVICE_TIMEOUT", "Remote agent run timeout")); }, 300000);
      timer.unref?.();
      this.pendingRuns.set(id, { onEvent, resolve, reject, timer });
      void this.sendEnvelope(dev.id, "run_request", id, { agentId, body: payload }).catch((e) => {
        clearTimeout(timer); this.pendingRuns.delete(id);
        reject(new HttpError(503, "DEVICE_OFFLINE", `无法连接设备：${String((lastError as Error)?.message || (e as Error)?.message || e)}`));
      });
    });
  }

  // ---------- Peer server methods ----------
  private peerInfo() {
    const l = this.local;
    return {
      id: l.device_id,
      name: l.name,
      publicKey: l.public_key,
      address: lanAddress(),
      port: Number(process.env.NEXUS_PORT || 8091),
    };
  }
  private isProxyAgent(a: AgentDefinition): boolean {
    return typeof a.config?.federationDeviceId === "string" && !!a.config.federationDeviceId;
  }
  private peerListAgents() {
    const list = this.agents.listAll().filter((a) => !this.isProxyAgent(a));
    return { agents: list };
  }
  private peerCreateAgent(body: any) {
    const actor = this.superadminUser();
    if (!actor) throw new HttpError(500, "NO_SUPERADMIN", "Local superadmin missing");
    const agent = this.agents.create(isRecord(body) ? body : {}, actor);
    return { agent };
  }
  private peerUpdateAgent(id: string, body: any) {
    const actor = this.superadminUser();
    if (!actor) throw new HttpError(500, "NO_SUPERADMIN", "Local superadmin missing");
    const existing = this.agents.getAgent(id);
    if (!existing) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found");
    if (this.isProxyAgent(existing)) throw new HttpError(403, "FORBIDDEN", "Cannot modify proxy agent");
    return { agent: this.agents.update(id, isRecord(body) ? body : {}, actor) };
  }
  private peerDeleteAgent(id: string) {
    const existing = this.agents.getAgent(id);
    if (!existing) throw new HttpError(404, "AGENT_NOT_FOUND", "Agent not found");
    if (this.isProxyAgent(existing)) throw new HttpError(403, "FORBIDDEN", "Cannot delete proxy agent");
    this.agents.delete(id);
  }
  private peerActor(): UserPublic {
    const actor = this.superadminUser();
    if (!actor) throw new HttpError(500, "NO_SUPERADMIN", "Local superadmin missing");
    return actor;
  }
  private peerListUsers() {
    return { users: this.auth.listUsers() };
  }
  private async peerCreateUser(fromId: string, body: any) {
    const actor = this.peerActor();
    const input = isRecord(body) ? body : {};
    const user = await this.auth.createUser(input);
    this.audit?.log(actor, "federation.peer_user.create", "user", user.id, { fromDeviceId: fromId, username: user.username, role: user.role });
    return { user: { ...user, agentIds: [] } };
  }
  private async peerUpdateUser(fromId: string, id: string, body: any) {
    const actor = this.peerActor();
    const user = await this.auth.updateUser(id, isRecord(body) ? body : {}, actor, { allowSelf: true });
    this.audit?.log(actor, "federation.peer_user.update", "user", id, { fromDeviceId: fromId, fields: Object.keys(isRecord(body) ? body : {}).filter((k) => k !== "password") });
    return { user };
  }
  private async peerResetUserPassword(fromId: string, id: string, body: any) {
    const actor = this.peerActor();
    const user = await this.auth.resetPassword(id, isRecord(body) ? body.password : undefined, actor);
    this.audit?.log(actor, "federation.peer_user.password.reset", "user", id, { fromDeviceId: fromId });
    return { user };
  }
  private peerDeleteUser(fromId: string, id: string) {
    const actor = this.peerActor();
    this.auth.deleteUser(id, actor, { allowSelf: true });
    this.audit?.log(actor, "federation.peer_user.delete", "user", id, { fromDeviceId: fromId });
  }
  private peerSetUserAgents(fromId: string, id: string, body: any) {
    const actor = this.peerActor();
    const agentIds = this.auth.setUserAgents(id, isRecord(body) ? body.agentIds : [], actor);
    this.audit?.log(actor, "federation.peer_user.agents.update", "user", id, { fromDeviceId: fromId, agentIds });
    return { userId: id, agentIds };
  }
  private peerProviders() {
    const rows = this.db.all<any>("SELECT id, name, kind, models_json, default_model, scope, enabled, federation_device_id FROM llm_providers ORDER BY scope DESC, name ASC");
    const providers = rows.map((r) => {
      let models: string[] = [];
      try { models = JSON.parse(r.models_json || "[]"); } catch { models = []; }
      const fedId = String(r.federation_device_id || "");
      const dev = fedId ? this.getDevice(fedId) : null;
      return {
        id: String(r.id), name: String(r.name), kind: String(r.kind || "openai-compatible"), models,
        defaultModel: String(r.default_model || ""), scope: String(r.scope || "user"), enabled: Number(r.enabled) !== 0,
        federationDeviceId: fedId, ...(dev ? { deviceName: dev.name || dev.id } : {}),
      };
    });
    return { providers };
  }
  private async peerRunAgent(fromId: string, agentId: string, body: any, onEvent: (ev: AgentStreamEvent) => void): Promise<AgentRunResult> {
    const agent = this.agents.getAgent(agentId);
    const fail = (error: string): AgentRunResult => ({ nativeSessionId: body?.nativeSessionId || null, text: "", thinking: "", stopReason: "error", error });
    if (!agent) return fail(`远程智能体不存在：${agentId}`);
    if (!agent.enabled) return fail(`远程智能体已禁用：${agent.name || agentId}`);
    if (this.isProxyAgent(agent)) return fail("不允许递归调用跨设备代理智能体");
    const workspaceId = typeof body?.workspaceId === "string" ? body.workspaceId : "";
    const cwd = this.federationWorkspaceDir(fromId, workspaceId);
    await mkdir(cwd, { recursive: true });
    const history = Array.isArray(body?.history) ? body.history.filter((h: any) => h && (h.role === "user" || h.role === "assistant") && typeof h.content === "string") : [];
    return await this.agents.run(agent, {
      audience: "peer",
      prompt: String(body?.prompt || ""),
      cwd,
      nativeSessionId: typeof body?.nativeSessionId === "string" ? body.nativeSessionId : null,
      history,
      onEvent,
    });
  }

  // ---------- Federation workspaces / file sync ----------
  federationWorkspaceDir(deviceId: string, workspaceId = ""): string {
    const base = join(this.db.dataDir, "federation-workspaces", safeSegment(deviceId));
    return workspaceId ? join(base, safeSegment(workspaceId)) : base;
  }
  private async collectDirFiles(root: string, maxTotal = MAX_SYNC_TOTAL): Promise<Array<{ path: string; dataBase64: string }>> {
    const out: Array<{ path: string; dataBase64: string }> = [];
    if (!root || !existsSync(root)) return out;
    let total = 0;
    const walk = async (dir: string) => {
      let entries: any[] = [];
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (ent.name === ".git" || ent.name === "node_modules" || ent.name === ".nexus") continue;
        const abs = join(dir, ent.name);
        if (ent.isDirectory()) { await walk(abs); continue; }
        if (!ent.isFile()) continue;
        let st: any; try { st = await stat(abs); } catch { continue; }
        if (!st.isFile() || st.size > MAX_SYNC_FILE || total + st.size > maxTotal) continue;
        try {
          const buf = await readFile(abs);
          total += buf.length;
          out.push({ path: relative(root, abs).split(sep).join("/"), dataBase64: buf.toString("base64") });
        } catch { /* ignore */ }
      }
    };
    await walk(root);
    return out;
  }
  private async peerFsPush(fromId: string, body: any): Promise<void> {
    const workspaceId = typeof body?.workspaceId === "string" ? body.workspaceId : "";
    const root = this.federationWorkspaceDir(fromId, workspaceId);
    await mkdir(root, { recursive: true });
    const files = Array.isArray(body?.files) ? body.files : [];
    let total = 0;
    for (const f of files) {
      if (!f || typeof f.path !== "string" || typeof f.dataBase64 !== "string") continue;
      const rel = safeRelativePath(f.path);
      const abs = resolve(root, rel.split("/").join(sep));
      if (!(abs === root || abs.startsWith(root + sep))) continue;
      const buf = Buffer.from(f.dataBase64.replace(/^data:[^,]*,/, ""), "base64");
      if (buf.length > MAX_SYNC_FILE || total + buf.length > MAX_SYNC_TOTAL * 2) continue;
      total += buf.length;
      await mkdir(dirname(abs), { recursive: true });
      if (f.append) await appendFile(abs, buf);
      else await writeFile(abs, buf);
    }
  }
  private async peerFsPull(fromId: string, workspaceId = ""): Promise<{ files: Array<{ path: string; dataBase64: string }> }> {
    const root = this.federationWorkspaceDir(fromId, workspaceId);
    return { files: await this.collectDirFiles(root) };
  }

  private async syncWorkspaceToRemote(dev: DeviceRow, localCwd: string, syncFiles?: string[], workspaceId = ""): Promise<Map<string, string>> {
    const before = new Map<string, string>();
    if (!localCwd || !existsSync(localCwd)) return before;
    const allFiles = await this.collectDirFiles(localCwd);
    for (const f of allFiles) {
      try { before.set(f.path, sha256Hex(Buffer.from(f.dataBase64, "base64"))); } catch { /* ignore */ }
    }
    // Sync only files referenced by the trigger message (plus generated files returned by pull).
    let files = allFiles;
    if (syncFiles !== undefined) {
      const wanted = new Set(syncFiles.map((p) => String(p || "").replace(/\\/g, "/").replace(/^\/+/, "")));
      files = wanted.size ? allFiles.filter((f) => wanted.has(f.path)) : [];
    }
    // Send in small batches/chunks so it works within the 4MB JSON body limit and over slow links.
    const CHUNK = 512 * 1024;
    const MAX_BATCH_CHARS = 1400 * 1024;
    let batch: Array<{ path: string; dataBase64: string; append: boolean }> = [];
    let batchChars = 0;
    const flush = async () => {
      if (!batch.length) return;
      await this.callPeer(dev, "POST", "/api/v1/peer/fs/push", { files: batch, workspaceId });
      batch = []; batchChars = 0;
    };
    for (const f of files) {
      const buf = Buffer.from(f.dataBase64, "base64");
      if (buf.length <= CHUNK) {
        const item = { path: f.path, dataBase64: f.dataBase64, append: false };
        if (batchChars + item.dataBase64.length > MAX_BATCH_CHARS) await flush();
        batch.push(item); batchChars += item.dataBase64.length;
      } else {
        for (let offset = 0; offset < buf.length; offset += CHUNK) {
          const part = buf.subarray(offset, Math.min(buf.length, offset + CHUNK)).toString("base64");
          const item = { path: f.path, dataBase64: part, append: offset > 0 };
          if (batchChars + item.dataBase64.length > MAX_BATCH_CHARS) await flush();
          batch.push(item); batchChars += item.dataBase64.length;
        }
      }
      if (batchChars >= MAX_BATCH_CHARS) await flush();
    }
    await flush();
    return before;
  }
  private async pullWorkspaceFromRemote(dev: DeviceRow, localCwd: string, before: Map<string, string>, workspaceId = ""): Promise<void> {
    if (!localCwd) return;
    const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    const res = await this.callPeer(dev, "GET", `/api/v1/peer/fs/pull${qs}`);
    const files = Array.isArray(res?.files) ? res.files : [];
    for (const f of files) {
      if (!f || typeof f.path !== "string" || typeof f.dataBase64 !== "string") continue;
      let rel: string;
      try { rel = safeRelativePath(f.path); } catch { continue; }
      const abs = resolve(localCwd, rel.split("/").join(sep));
      if (!(abs === resolve(localCwd) || abs.startsWith(resolve(localCwd) + sep))) continue;
      const buf = Buffer.from(f.dataBase64.replace(/^data:[^,]*,/, ""), "base64");
      const hash = sha256Hex(buf);
      const beforeHash = before.get(rel);
      let targetAbs = abs;
      if (existsSync(abs)) {
        try {
          const currentHash = sha256Hex(await readFile(abs));
          if (currentHash === hash) continue;
          if (currentHash !== hash && (beforeHash === undefined || currentHash !== beforeHash)) {
            targetAbs = `${abs}.conflict-${safeSegment(dev.id)}`;
          }
        } catch { /* ignore */ }
      }
      await mkdir(dirname(targetAbs), { recursive: true });
      await writeFile(targetAbs, buf);
    }
  }

  async runRemoteAgentById(deviceId: string, remoteAgentId: string, input: AgentRunInput, customInstruction = ""): Promise<AgentRunResult> {
    const dev = this.getDevice(deviceId);
    if (!dev) return { nativeSessionId: input.nativeSessionId || null, text: "", thinking: "", stopReason: "error", error: `设备不存在：${deviceId}` };
    const runInput: AgentRunInput = customInstruction
      ? { ...input, prompt: `${input.prompt}\n\n[用户自定义指令]\n${customInstruction}` }
      : input;
    const workspaceId = runInput.workspaceId || "default";
    try {
      const before = await this.syncWorkspaceToRemote(dev, runInput.cwd, runInput.syncFiles, workspaceId);
      const result = await this.callPeerRun(dev, remoteAgentId, {
        prompt: runInput.prompt,
        nativeSessionId: runInput.nativeSessionId ?? null,
        history: runInput.history || [],
        workspaceId,
      }, runInput.onEvent, runInput.signal);
      try { await this.pullWorkspaceFromRemote(dev, runInput.cwd, before, workspaceId); } catch { /* file pull failure should not hide answer */ }
      return result;
    } catch (e) {
      return {
        nativeSessionId: input.nativeSessionId || null, text: "", thinking: "",
        stopReason: input.signal?.aborted ? "aborted" : "error", error: String((e as Error)?.message || e),
      };
    }
  }

  // ---------- Remote agent proxy sync ----------
  private proxyId(deviceId: string, agentId: string): string {
    return `federation:${deviceId}:${agentId}`;
  }
  private setProxiesEnabled(deviceId: string, enabled: boolean): void {
    const rows = this.db.all<any>("SELECT * FROM agents WHERE config_json LIKE '%\"federationDeviceId\"%'");
    for (const r of rows) {
      let cfg: any = {};
      try { cfg = JSON.parse(r.config_json || "{}"); } catch { cfg = {}; }
      if (cfg.federationDeviceId === deviceId) {
        this.db.run("UPDATE agents SET enabled = ?, updated_at = ? WHERE id = ?", enabled ? 1 : 0, nowIso(), r.id);
      }
    }
  }
  private removeDeviceProxies(deviceId: string): void {
    try { this.providers.removeFederatedProviders(deviceId); } catch { /* ignore */ }
    try { this.mcp?.removeFederatedMcp(deviceId); } catch { /* ignore */ }
    const rows = this.db.all<any>("SELECT * FROM agents WHERE config_json LIKE '%\"federationDeviceId\"%'");
    for (const r of rows) {
      let cfg: any = {};
      try { cfg = JSON.parse(r.config_json || "{}"); } catch { cfg = {}; }
      if (cfg.federationDeviceId !== deviceId) continue;
      const id = String(r.id);
      const chatRefs = Number(this.db.get<any>("SELECT COUNT(*) AS c FROM chat_sessions WHERE agent_id = ?", id)?.c || 0);
      const groupRefs = Number(this.db.get<any>("SELECT COUNT(*) AS c FROM group_members WHERE member_type = 'agent' AND member_id = ?", id)?.c || 0);
      if (chatRefs || groupRefs) {
        this.db.run("UPDATE agents SET enabled = 0, updated_at = ? WHERE id = ?", nowIso(), id);
      } else {
        this.db.run("DELETE FROM agents WHERE id = ?", id);
      }
    }
  }
  async syncDeviceAgents(device: DeviceRow): Promise<void> {
    if (this.syncing.has(device.id)) return;
    this.syncing.add(device.id);
    try {
      const res = await this.callPeer(device, "GET", "/api/v1/peer/agents");
      const list: any[] = Array.isArray(res?.agents) ? res.agents : [];
      const keep = new Set<string>();
      const now = nowIso();
      for (const a of list) {
        if (!a || typeof a.id !== "string" || !a.id) continue;
        const id = this.proxyId(device.id, a.id);
        keep.add(id);
        const cfg = { federationDeviceId: device.id, federationAgentId: a.id, remoteKind: a.kind || "local", remoteScope: a.scope || "system" };
        const existing = this.db.get<any>("SELECT id FROM agents WHERE id = ?", id);
        if (existing) {
          this.db.run(
            "UPDATE agents SET name = ?, description = ?, kind = 'remote', scope = 'system', owner_user_id = NULL, enabled = ?, config_json = ?, updated_at = ? WHERE id = ?",
            String(a.name || a.id), String(a.description || ""), a.enabled ? 1 : 0, JSON.stringify(cfg), now, id,
          );
        } else {
          this.db.run(
            "INSERT INTO agents (id, name, description, kind, scope, owner_user_id, enabled, config_json, created_at, updated_at) VALUES (?, ?, ?, 'remote', 'system', NULL, ?, ?, ?, ?)",
            id, String(a.name || a.id), String(a.description || ""), a.enabled ? 1 : 0, JSON.stringify(cfg), now, now,
          );
        }
      }
      const proxies = this.db.all<any>("SELECT * FROM agents WHERE config_json LIKE '%\"federationDeviceId\"%'");
      for (const r of proxies) {
        let cfg: any = {};
        try { cfg = JSON.parse(r.config_json || "{}"); } catch { cfg = {}; }
        if (cfg.federationDeviceId !== device.id || keep.has(String(r.id))) continue;
        const id = String(r.id);
        const chatRefs = Number(this.db.get<any>("SELECT COUNT(*) AS c FROM chat_sessions WHERE agent_id = ?", id)?.c || 0);
        const groupRefs = Number(this.db.get<any>("SELECT COUNT(*) AS c FROM group_members WHERE member_type = 'agent' AND member_id = ?", id)?.c || 0);
        if (chatRefs || groupRefs) this.db.run("UPDATE agents SET enabled = 0, updated_at = ? WHERE id = ?", now, id);
        else this.db.run("DELETE FROM agents WHERE id = ?", id);
      }
      try { await this.syncDeviceProviders(device); } catch { /* older peer or transient failure */ }
      try { await this.syncDeviceMcp(device); } catch { /* older peer or transient failure */ }
      try { await this.syncDeviceSearchDefaults(device); } catch { /* older peer or transient failure */ }
      this.db.run("UPDATE devices SET online = 1, last_seen = ?, updated_at = ? WHERE id = ?", now, now, device.id);
    } catch {
      // leave proxies as-is; offline marking is handled by relay presence
    } finally {
      this.syncing.delete(device.id);
    }
  }

  private async syncDeviceProviders(device: DeviceRow): Promise<void> {
    const res = await this.callPeer(device, "GET", "/api/v1/peer/global-providers");
    const list: any[] = Array.isArray(res?.providers) ? res.providers : [];
    const keep: string[] = [];
    for (const p of list) {
      if (!p || typeof p.id !== "string" || !p.id.trim()) continue;
      this.providers.upsertFederatedProvider(device.id, p);
      keep.push(p.id.trim());
    }
    this.providers.removeFederatedProviders(device.id, keep);
  }

  private async syncDeviceMcp(device: DeviceRow): Promise<void> {
    const mcp = this.mcp;
    if (!mcp) return;
    const res = await this.callPeer(device, "GET", "/api/v1/peer/mcp/servers");
    const list: any[] = Array.isArray(res?.servers) ? res.servers : [];
    const keep: string[] = [];
    for (const s of list) {
      if (!s || typeof s.id !== "string" || !s.id.trim()) continue;
      mcp.upsertFederatedMcp(device.id, device.name || device.id, s);
      keep.push(s.id.trim());
    }
    mcp.removeFederatedMcp(device.id, keep);
  }

  private async syncDeviceSearchDefaults(device: DeviceRow): Promise<void> {
    const settings = this.settings;
    if (!settings?.getGlobalSearchDefaults || !settings?.applyGlobalSearchDefaults) return;
    const remote = await this.callPeer(device, "GET", "/api/v1/peer/search-defaults");
    const local = settings.getGlobalSearchDefaults();
    const remoteAt = typeof remote?.updatedAt === "string" ? remote.updatedAt : "";
    const localAt = typeof local?.updatedAt === "string" ? local.updatedAt : "";
    if (remoteAt && remoteAt > localAt) { settings.applyGlobalSearchDefaults(remote); return; }
    if (localAt && localAt > remoteAt) await this.callPeer(device, "POST", "/api/v1/peer/search-defaults", local);
  }

  async syncDevicesNow(): Promise<void> {
    const rows = this.db.all<DeviceRow>("SELECT * FROM devices WHERE online != 0");
    await Promise.allSettled(rows.map(async (dev) => {
      if (!this.canUseRelay(dev) && !dev.address) return;
      await this.syncDeviceAgents(dev);
    }));
  }

  async callRemoteMcpTool(deviceId: string, serverId: string, toolName: string, args: Record<string, unknown>): Promise<string> {
    const res = await this.callPeer(deviceId, "POST", "/api/v1/peer/mcp/call", { id: serverId, tool: toolName, args });
    const text = typeof res?.text === "string" ? res.text : "";
    if (!text.trim()) throw new Error("MCP 未返回内容");
    return text;
  }

  // ---------- Remote management helpers (used by routes/RPC) ----------
  async remoteProviders(deviceId: string) {
    const dev = this.requireDevice(deviceId);
    return await this.callPeer(dev, "GET", "/api/v1/peer/providers");
  }

  // ---------- LAN UDP discovery ----------
  private startLanDiscovery(): void {
    if (process.env.NEXUS_DISCOVERY_DISABLED === "1" || process.env.NEXUS_DISCOVERY_DISABLED === "true") return;
    try {
      const port = Number(process.env.NEXUS_DISCOVERY_PORT || 40964);
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.udp = socket;
      socket.on("error", () => { /* ignore LAN discovery errors */ });
      socket.on("message", (msg) => {
        try {
          const data = JSON.parse(msg.toString("utf8"));
          if (!data || data.nexus !== "federation" || !data.deviceId || data.deviceId === this.local.device_id) return;
          const id = String(data.deviceId);
          const existing = this.getDevice(id);
          if (existing && (existing.source === "manual" || existing.source === "relay")) {
            this.db.run(
              "UPDATE devices SET online = 1, last_seen = ?, public_key = CASE WHEN public_key = '' THEN ? ELSE public_key END, updated_at = ? WHERE id = ?",
              nowIso(), String(data.publicKey || ""), nowIso(), id,
            );
          } else {
            this.upsertDevice({
              id, name: String(data.name || id), address: String(data.address || ""),
              port: Number(data.port || 8091), publicKey: String(data.publicKey || ""), source: "lan", online: true,
            });
          }
          const dev = this.getDevice(id);
          if (dev && data.publicKey) {
            const last = this.lastSyncAt.get(dev.id) || 0;
            if (Date.now() - last > 6000) { this.lastSyncAt.set(dev.id, Date.now()); void this.syncDeviceAgents(dev); }
          }
        } catch { /* ignore */ }
      });
      socket.bind(port, () => {
        try { socket.setBroadcast(true); } catch { /* ignore */ }
      });
      socket.unref();
      const announce = () => {
        try {
          const portNum = Number(process.env.NEXUS_PORT || 8091);
          const payload = Buffer.from(JSON.stringify({
            nexus: "federation", deviceId: this.local.device_id, name: this.local.name,
            address: lanAddress(), port: portNum, publicKey: this.local.public_key,
          }));
          socket.send(payload, port, "255.255.255.255", () => { /* ignore */ });
          socket.send(payload, port, "127.0.0.1", () => { /* ignore */ });
        } catch { /* ignore */ }
      };
      const t = setInterval(announce, 5000); t.unref?.();
      this.timers.push(t);
      setTimeout(announce, 500).unref?.();
    } catch { /* ignore */ }
  }

  // ---------- Cross-device friends ----------
  private remoteFriendView(row: any, deviceName = "") {
    return {
      id: `remote:${row.device_id}:${row.user_id}`,
      deviceId: row.device_id,
      deviceName,
      userId: row.user_id,
      username: row.username || row.user_id,
      displayName: row.display_name || row.username || row.user_id,
      remote: true,
      role: "user",
      status: "active",
    };
  }
  listRemoteFriends() {
    const rows = this.db.all<any>("SELECT * FROM remote_friends ORDER BY created_at DESC");
    return rows.map((r) => {
      const dev = this.getDevice(String(r.device_id));
      return this.remoteFriendView(r, String(dev?.name || r.device_id));
    });
  }
  isRemoteFriend(deviceId: string, userId: string): boolean {
    return !!this.db.get<any>("SELECT 1 AS ok FROM remote_friends WHERE device_id = ? AND user_id = ?", deviceId, userId);
  }
  parseRemoteFriendId(id: string): { deviceId: string; userId: string } | null {
    const m = /^remote:([^:]+):(.+)$/.exec(String(id || ""));
    if (!m) return null;
    return { deviceId: decodeURIComponent(m[1]), userId: decodeURIComponent(m[2]) };
  }
  async searchRemoteUsers(deviceId: string, q: string) {
    const dev = this.requireDevice(deviceId);
    const res = await this.callPeer(dev, "GET", `/api/v1/peer/users/search?q=${encodeURIComponent(q || "")}`);
    const users = Array.isArray(res?.users) ? res.users : [];
    return users.map((u: any) => ({ ...u, deviceId: dev.id, deviceName: dev.name, friend: this.isRemoteFriend(dev.id, String(u.id)) }));
  }
  private friendRequestView(row: any) {
    const dev = this.getDevice(String(row.device_id));
    const fromUser = { id: row.from_user_id, username: row.from_username || row.from_user_id, displayName: row.from_display_name || row.from_username || row.from_user_id };
    const toUser = { id: row.to_user_id, username: row.to_username || row.to_user_id, displayName: row.to_display_name || row.to_username || row.to_user_id };
    return {
      id: row.id, status: row.status, message: row.message, createdAt: row.created_at, respondedAt: row.responded_at || null,
      deviceId: row.device_id, deviceName: dev?.name || row.device_id, remote: true, direction: row.direction,
      fromUserId: row.from_user_id, toUserId: row.to_user_id, fromUser, toUser,
    };
  }
  listRemoteFriendRequests() {
    const rows = this.db.all<any>("SELECT * FROM remote_friend_requests ORDER BY created_at DESC");
    const incoming = rows.filter((r) => r.direction === "in" && r.status === "pending").map((r) => this.friendRequestView(r));
    const outgoing = rows.filter((r) => r.direction === "out" && r.status === "pending").map((r) => this.friendRequestView(r));
    return { incoming, outgoing };
  }
  private async deliverFriendRequest(row: any): Promise<void> {
    const dev = this.getDevice(String(row.device_id));
    if (!dev) return;
    await this.callPeer(dev, "POST", "/api/v1/peer/friends/request", {
      requestId: row.id,
      deviceId: this.local.device_id,
      fromUserId: row.from_user_id,
      fromUsername: row.from_username,
      fromDisplayName: row.from_display_name,
      toUserId: row.to_user_id,
      toUsername: row.to_username,
      toDisplayName: row.to_display_name,
      message: row.message,
    });
  }
  async sendRemoteFriendRequest(actor: UserPublic, input: { deviceId: string; userId: string; username?: string; displayName?: string; message?: string }) {
    const dev = this.requireDevice(input.deviceId);
    if (!input.userId) throw new HttpError(400, "VALIDATION_ERROR", "userId is required");
    if (this.isRemoteFriend(dev.id, input.userId)) throw new HttpError(409, "ALREADY_FRIENDS", "Already friends");
    const existing = this.db.get<any>("SELECT * FROM remote_friend_requests WHERE device_id = ? AND from_user_id = ? AND to_user_id = ? AND status = 'pending'", dev.id, actor.id, input.userId);
    if (existing) return this.friendRequestView(existing);
    const id = newId("rfr");
    const now = nowIso();
    const message = typeof input.message === "string" ? input.message.slice(0, 200) : "";
    this.db.run(
      "INSERT INTO remote_friend_requests (id, device_id, from_user_id, from_username, from_display_name, to_user_id, to_username, to_display_name, direction, status, message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'out', 'pending', ?, ?)",
      id, dev.id, actor.id, actor.username, actor.displayName, input.userId, input.username || input.userId, input.displayName || input.username || input.userId, message, now,
    );
    const row = this.db.get<any>("SELECT * FROM remote_friend_requests WHERE id = ?", id);
    try { await this.deliverFriendRequest(row); } catch { /* queued for retry */ }
    this.audit?.log(actor, "friend.remote.request.create", "user", input.userId, { deviceId: dev.id, requestId: id });
    return this.friendRequestView(row);
  }
  private peerReceiveFriendRequest(fromDeviceId: string, body: any) {
    if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
    const toUserId = String(body.toUserId || "");
    const target = this.auth.getUser(toUserId);
    if (!target) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
    const requestId = String(body.requestId || newId("rfr"));
    const existing = this.db.get<any>("SELECT id FROM remote_friend_requests WHERE id = ?", requestId);
    if (!existing) {
      this.db.run(
        "INSERT INTO remote_friend_requests (id, device_id, from_user_id, from_username, from_display_name, to_user_id, to_username, to_display_name, direction, status, message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in', 'pending', ?, ?)",
        requestId, fromDeviceId, String(body.fromUserId || ""), String(body.fromUsername || ""), String(body.fromDisplayName || ""),
        toUserId, target.username, target.displayName, String(body.message || "").slice(0, 200), nowIso(),
      );
    }
    return { ok: true, requestId };
  }
  async respondRemoteFriendRequest(actor: UserPublic, requestId: string, accept: boolean) {
    const row = this.db.get<any>("SELECT * FROM remote_friend_requests WHERE id = ? AND direction = 'in'", requestId);
    if (!row) throw new HttpError(404, "REQUEST_NOT_FOUND", "Remote friend request not found");
    if (row.to_user_id !== actor.id) throw new HttpError(403, "FORBIDDEN", "Not your friend request");
    if (row.status !== "pending") throw new HttpError(409, "ALREADY_RESPONDED", "Friend request already handled");
    const now = nowIso();
    this.db.run("UPDATE remote_friend_requests SET status = ?, responded_at = ? WHERE id = ?", accept ? "accepted" : "rejected", now, row.id);
    if (accept) {
      this.db.run(
        "INSERT OR IGNORE INTO remote_friends (device_id, user_id, username, display_name, created_at) VALUES (?, ?, ?, ?, ?)",
        row.device_id, row.from_user_id, row.from_username || row.from_user_id, row.from_display_name || row.from_username || row.from_user_id, now,
      );
    }
    const dev = this.getDevice(String(row.device_id));
    if (dev) {
      try {
        await this.callPeer(dev, "POST", "/api/v1/peer/friends/respond", {
          requestId: row.id, accept, deviceId: this.local.device_id, userId: actor.id, username: actor.username, displayName: actor.displayName,
        });
      } catch { /* peer may be offline; state already updated locally */ }
    }
    this.audit?.log(actor, accept ? "friend.remote.request.accept" : "friend.remote.request.reject", "user", String(row.from_user_id), { deviceId: row.device_id, requestId: row.id });
    return this.friendRequestView(this.db.get<any>("SELECT * FROM remote_friend_requests WHERE id = ?", row.id));
  }
  private peerReceiveFriendResponse(fromDeviceId: string, body: any) {
    if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
    const requestId = String(body.requestId || "");
    const row = this.db.get<any>("SELECT * FROM remote_friend_requests WHERE id = ? AND direction = 'out'", requestId);
    if (!row) return { ok: true, ignored: true };
    const accept = !!body.accept;
    const now = nowIso();
    this.db.run("UPDATE remote_friend_requests SET status = ?, responded_at = ? WHERE id = ?", accept ? "accepted" : "rejected", now, row.id);
    if (accept) {
      const userId = String(body.userId || row.to_user_id);
      this.db.run(
        "INSERT OR IGNORE INTO remote_friends (device_id, user_id, username, display_name, created_at) VALUES (?, ?, ?, ?, ?)",
        fromDeviceId, userId, String(body.username || row.to_username || userId), String(body.displayName || row.to_display_name || body.username || userId), now,
      );
    }
    return { ok: true };
  }
  async removeRemoteFriend(actor: UserPublic, remoteId: string) {
    const parsed = this.parseRemoteFriendId(remoteId);
    if (!parsed) throw new HttpError(400, "VALIDATION_ERROR", "Invalid remote friend id");
    this.db.run("DELETE FROM remote_friends WHERE device_id = ? AND user_id = ?", parsed.deviceId, parsed.userId);
    const dev = this.getDevice(parsed.deviceId);
    if (dev) {
      try { await this.callPeer(dev, "POST", "/api/v1/peer/friends/remove", { deviceId: this.local.device_id, userId: actor.id }); } catch { /* ignore */ }
    }
    this.audit?.log(actor, "friend.remote.remove", "user", parsed.userId, { deviceId: parsed.deviceId });
  }
  private peerRemoveFriend(fromDeviceId: string, body: any) {
    const userId = String(body?.userId || "");
    if (userId) this.db.run("DELETE FROM remote_friends WHERE device_id = ? AND user_id = ?", fromDeviceId, userId);
    return { ok: true };
  }
  createRemoteFriendInvite(actor: UserPublic) {
    const code = randomToken(9).replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || randomToken(6);
    const id = newId("rfi");
    const now = nowIso();
    this.db.run(
      "INSERT INTO remote_friend_invites (id, owner_user_id, device_id, code, created_at) VALUES (?, ?, ?, ?, ?)",
      id, actor.id, this.local.device_id, code, now,
    );
    const invite = `nexus-friend:${Buffer.from(JSON.stringify({ deviceId: this.local.device_id, code, url: lanAddress() })).toString("base64url")}`;
    this.audit?.log(actor, "friend.remote.invite.create", "invite", id);
    return { id, code, invite, deviceId: this.local.device_id, createdAt: now };
  }
  listRemoteFriendInvites(actor: UserPublic) {
    return this.db.all<any>("SELECT * FROM remote_friend_invites WHERE owner_user_id = ? ORDER BY created_at DESC", actor.id).map((r) => ({
      id: r.id, code: r.code, deviceId: r.device_id, usedAt: r.used_at || null, createdAt: r.created_at,
    }));
  }
  private parseFriendInvite(input: string): { deviceId: string; code: string; url?: string } {
    let raw = String(input || "").trim();
    if (raw.startsWith("nexus-friend:")) raw = raw.slice("nexus-friend:".length);
    try {
      const obj = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
      if (obj?.deviceId && obj?.code) return { deviceId: String(obj.deviceId), code: String(obj.code), url: typeof obj.url === "string" ? obj.url : undefined };
    } catch { /* ignore */ }
    const idx = raw.indexOf(":");
    if (idx > 0) return { deviceId: raw.slice(0, idx), code: raw.slice(idx + 1) };
    throw new HttpError(400, "VALIDATION_ERROR", "无效的好友邀请串");
  }
  async acceptRemoteFriendInvite(actor: UserPublic, input: string) {
    const parsed = this.parseFriendInvite(input);
    let dev = this.getDevice(parsed.deviceId);
    if (!dev && parsed.url) {
      this.upsertDevice({ id: parsed.deviceId, name: parsed.deviceId, address: parsed.url.replace(/\/+$/, ""), source: "manual", online: true });
      dev = this.getDevice(parsed.deviceId);
    }
    if (!dev) throw new HttpError(404, "DEVICE_NOT_FOUND", "Invite device is not connected");
    const res = await this.callPeer(dev, "POST", "/api/v1/peer/friends/invite-accept", {
      code: parsed.code, deviceId: this.local.device_id, userId: actor.id, username: actor.username, displayName: actor.displayName,
    });
    const owner = res?.user || {};
    const ownerId = String(owner.id || "");
    if (!ownerId) throw new HttpError(400, "INVALID_INVITE", "Invite owner missing");
    this.db.run(
      "INSERT OR IGNORE INTO remote_friends (device_id, user_id, username, display_name, created_at) VALUES (?, ?, ?, ?, ?)",
      dev.id, ownerId, String(owner.username || ownerId), String(owner.displayName || owner.username || ownerId), nowIso(),
    );
    this.audit?.log(actor, "friend.remote.invite.accept", "user", ownerId, { deviceId: dev.id });
    return { friend: this.remoteFriendView({ device_id: dev.id, user_id: ownerId, username: owner.username, display_name: owner.displayName }, dev.name) };
  }
  private peerAcceptFriendInvite(fromDeviceId: string, body: any) {
    const code = String(body?.code || "").trim();
    const inv = this.db.get<any>("SELECT * FROM remote_friend_invites WHERE code = ?", code);
    if (!inv) throw new HttpError(404, "INVITE_NOT_FOUND", "Invite code not found");
    if (inv.used_at) throw new HttpError(410, "INVITE_USED", "Invite code already used");
    const owner = this.auth.getUser(String(inv.owner_user_id));
    if (!owner) throw new HttpError(404, "USER_NOT_FOUND", "Invite owner missing");
    const now = nowIso();
    this.db.run("UPDATE remote_friend_invites SET used_at = ? WHERE id = ?", now, inv.id);
    this.db.run(
      "INSERT OR IGNORE INTO remote_friends (device_id, user_id, username, display_name, created_at) VALUES (?, ?, ?, ?, ?)",
      fromDeviceId, String(body.userId || ""), String(body.username || body.userId || ""), String(body.displayName || body.username || body.userId || ""), now,
    );
    return { ok: true, user: { id: owner.id, username: owner.username, displayName: owner.displayName } };
  }
  private peerFriendAgents(userId: string) {
    const user = this.auth.getUser(userId);
    if (!user) throw new HttpError(404, "USER_NOT_FOUND", "User not found");
    const agents = this.rbac.availableAgents(user).map((a) => ({
      ...a,
      owned: a.scope === "user" && a.ownerUserId === userId,
      source: a.scope === "user" && a.ownerUserId === userId ? "owned" : "shared",
    }));
    return { friend: { id: user.id, username: user.username, displayName: user.displayName }, agents };
  }
  async getRemoteFriendAgents(actor: UserPublic, remoteId: string) {
    const parsed = this.parseRemoteFriendId(remoteId);
    if (!parsed) throw new HttpError(400, "VALIDATION_ERROR", "Invalid remote friend id");
    if (!this.isRemoteFriend(parsed.deviceId, parsed.userId)) throw new HttpError(403, "NOT_FRIENDS", "只能查看好友的智能体");
    const dev = this.requireDevice(parsed.deviceId);
    const res = await this.callPeer(dev, "GET", `/api/v1/peer/friends/${encodeURIComponent(parsed.userId)}/agents`);
    return { ...res, device: this.deviceView(dev, true) };
  }
  private async retryPendingFriendRequests(): Promise<void> {
    if (Date.now() - this.retryFriendAt < 4000) return;
    this.retryFriendAt = Date.now();
    const rows = this.db.all<any>("SELECT * FROM remote_friend_requests WHERE direction = 'out' AND status = 'pending'");
    for (const row of rows) {
      const dev = this.getDevice(String(row.device_id));
      if (!dev) continue;
      if (dev.source === "relay" && Number(dev.online) === 0 && !this.relayOnline) continue;
      try { await this.deliverFriendRequest(row); } catch { /* retry later */ }
    }
  }

  // Expose helper for agents plugin remote friend validation/run.
  async validateRemoteFriendAgent(actor: UserPublic, deviceId: string, remoteUserId: string, remoteAgentId: string): Promise<void> {
    if (!this.isRemoteFriend(deviceId, remoteUserId)) throw new HttpError(400, "NOT_FRIENDS", "只能选择好友的智能体");
    const res = await this.getRemoteFriendAgents(actor, `remote:${deviceId}:${remoteUserId}`);
    const target = (res.agents || []).find((a: any) => a.id === remoteAgentId);
    if (!target) throw new HttpError(400, "REMOTE_AGENT_NOT_FOUND", "所选好友的智能体不存在");
    if (!target.enabled) throw new HttpError(400, "REMOTE_AGENT_DISABLED", "所选好友的智能体已禁用");
  }
}

export default FederationService;
