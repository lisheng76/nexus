import type { IncomingMessage } from "node:http";
import { readFile } from "node:fs/promises";
import { Context, Service } from "@deepseek-ai/cordis";
import type { UserPublic } from "@nexus/contracts";
import { HttpError, asString, isRecord, newId, nowIso, safeEqual, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

interface AuthLike {
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
  requireManager(rc: RouteContext): Promise<UserPublic>;
}
interface IncomingFile {
  path: string;
  name: string;
  mime: string;
  size: number;
}

interface GroupsLike {
  submitExternalMessage(
    groupId: string,
    contact: { id: string; name: string },
    text: string,
    channelId?: string,
    options?: { trigger?: "auto" | "mentioned" | "never"; files?: IncomingFile[] },
  ): { message: any; queued: boolean; runId?: string };
  onMessage(listener: (groupId: string, message: any) => void): () => void;
  onGroupEvent?(listener: (groupId: string, type: string, payload: Record<string, unknown>) => void): () => void;
}

const PROVIDERS = new Set(["generic", "qq", "wecom", "wechat"]);

function parseJson(s: string | null | undefined): Record<string, any> {
  try {
    const v = JSON.parse(s || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function xmlTag(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))\\s*</${tag}>`, "i");
  const m = re.exec(xml);
  return m ? String(m[1] ?? m[2] ?? "").trim() : "";
}

async function readRaw(req: IncomingMessage, limit = 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Webhook payload too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** WeChat inbound files are base64-encoded in the webhook JSON; allow up to 40MB. */
async function readJsonLarge(req: IncomingMessage, limit = 40 * 1024 * 1024): Promise<any> {
  const raw = await readRaw(req, limit);
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

/** Agent replies are Markdown; WeChat messages are plain text. */
function markdownToPlainText(input: string): string {
  let t = String(input || "").replace(/\r\n?/g, "\n");
  t = t.replace(/```[a-zA-Z0-9_+-]*\n?([\s\S]*?)```/g, (_m, code) => String(code || "").trim());
  t = t.replace(/`([^`\n]+)`/g, "$1");
  t = t.replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_m, alt, url) => (alt ? `${alt} (${url})` : String(url)));
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, "$1 ($2)");
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  t = t.replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, "");
  t = t.replace(/^\s*\|(.*)\|\s*$/gm, (_m, row) => String(row).split("|").map((c) => c.trim()).filter(Boolean).join(" | "));
  t = t.replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/__([^_\n]+)__/g, "$1");
  t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1$2").replace(/(^|[^_])_([^_\n]+)_/g, "$1$2");
  t = t.replace(/^\s*>\s?/gm, "");
  t = t.replace(/^\s*[-*+]\s+/gm, "• ");
  t = t.replace(/\n{3,}/g, "\n\n").trim();
  return t;
}

function splitTextChunks(text: string, max = 1500): string[] {
  const s = String(text || "").trim();
  if (!s) return [];
  if (s.length <= max) return [s];
  const out: string[] = [];
  let rest = s;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf("。", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.5) cut = max;
    const piece = rest.slice(0, cut).trim();
    if (piece) out.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export class ChannelsService extends Service {
  static inject = ["db", "http", "auth", "groups", "files"] as string[];

  private wechatForwarded = new Set<string>();
  private wechatTextSent = new Set<string>();
  private wechatFilesSent = new Set<string>();
  private wechatRosterSent = new Set<string>();

  constructor(ctx: Context) {
    super(ctx, "channels");
    const http = ctx.http as HttpServer;
    const groups = (ctx as any).groups as GroupsLike;

    http.get("/api/v1/channels", async (rc) => {
      await this.requireManager(rc);
      const rows = this.db.all<any>("SELECT * FROM channel_configs ORDER BY created_at ASC");
      rc.sendJson(200, {
        channels: rows.map((r) => ({
          id: r.id, name: r.name, provider: r.provider, enabled: Number(r.enabled) !== 0,
          token: r.token, tokenSet: !!r.token, config: parseJson(r.config_json), createdAt: r.created_at, updatedAt: r.updated_at,
          bindings: this.db.all<any>("SELECT external_group_id, group_id, created_at FROM channel_group_bindings WHERE channel_id = ?", r.id).map((b) => ({ externalGroupId: b.external_group_id, groupId: b.group_id, createdAt: b.created_at })),
        })),
      });
    });

    http.post("/api/v1/channels", async (rc) => {
      await this.requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const name = asString(body.name, "name", { min: 1, max: 80 });
      const provider = typeof body.provider === "string" && PROVIDERS.has(body.provider) ? body.provider : "generic";
      let token = typeof body.token === "string" ? body.token.trim() : "";
      // WeChat channels are called back by the bridge: give them a webhook token automatically.
      if (provider === "wechat" && !token) token = newId("wxt");
      const config = isRecord(body.config) ? body.config : {};
      const enabled = body.enabled === undefined ? true : !!body.enabled;
      const id = newId("chn");
      const now = nowIso();
      this.db.run(
        "INSERT INTO channel_configs (id, name, provider, enabled, token, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id, name, provider, enabled ? 1 : 0, token, JSON.stringify(config), now, now,
      );
      rc.sendJson(201, { channel: this.publicChannel(id) });
    });

    http.patch("/api/v1/channels/:id", async (rc) => {
      await this.requireManager(rc);
      const row = this.requireChannel(rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const sets: string[] = [];
      const params: any[] = [];
      if (body.name !== undefined) { sets.push("name = ?"); params.push(asString(body.name, "name", { min: 1, max: 80 })); }
      if (body.enabled !== undefined) { sets.push("enabled = ?"); params.push(body.enabled ? 1 : 0); }
      if (body.token !== undefined) { sets.push("token = ?"); params.push(typeof body.token === "string" ? body.token.trim() : ""); }
      if (body.config !== undefined) {
        if (!isRecord(body.config)) throw new HttpError(400, "VALIDATION_ERROR", "config must be an object");
        sets.push("config_json = ?");
        params.push(JSON.stringify(body.config));
      }
      if (sets.length) {
        sets.push("updated_at = ?");
        params.push(nowIso(), rc.params.id);
        this.db.run(`UPDATE channel_configs SET ${sets.join(", ")} WHERE id = ?`, ...params);
      }
      const updated = this.requireChannel(rc.params.id);
      // Keep the bridge's callback URLs in sync when a WeChat channel's address/token changes.
      if (row.provider === "wechat" && (body.config !== undefined || body.token !== undefined)) {
        const bindings = this.db.all<any>("SELECT external_group_id FROM channel_group_bindings WHERE channel_id = ?", row.id);
        for (const b of bindings) {
          try { await this.registerWechatBinding(updated, String(b.external_group_id)); } catch { /* bridge may be offline; UI can re-bind */ }
        }
      }
      rc.sendJson(200, { channel: this.publicChannel(rc.params.id) });
    });

    http.delete("/api/v1/channels/:id", async (rc) => {
      await this.requireManager(rc);
      const ch = this.db.get<any>("SELECT * FROM channel_configs WHERE id = ?", rc.params.id);
      if (!ch) throw new HttpError(404, "CHANNEL_NOT_FOUND", "Channel not found");
      if (ch.provider === "wechat") {
        const bindings = this.db.all<any>("SELECT external_group_id FROM channel_group_bindings WHERE channel_id = ?", ch.id);
        for (const b of bindings) await this.unregisterWechatBinding(ch, String(b.external_group_id));
      }
      this.db.run("DELETE FROM channel_configs WHERE id = ?", rc.params.id);
      rc.sendNoContent();
    });

    http.post("/api/v1/channels/:id/bindings", async (rc) => {
      await this.requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const externalGroupId = asString(body.externalGroupId, "externalGroupId", { min: 1, max: 200 });
      const groupId = asString(body.groupId, "groupId", { min: 1, max: 100 });
      const ch = this.db.get<any>("SELECT * FROM channel_configs WHERE id = ?", rc.params.id);
      if (!ch) throw new HttpError(404, "CHANNEL_NOT_FOUND", "Channel not found");
      const group = this.db.get<any>("SELECT id FROM group_sessions WHERE id = ?", groupId);
      if (!group) throw new HttpError(404, "GROUP_NOT_FOUND", "Group not found");
      if (ch.provider === "wechat") {
        await this.registerWechatBinding(ch, externalGroupId);
        if (externalGroupId.endsWith("@chatroom")) {
          const groupTitle = String(this.db.get<any>("SELECT title FROM group_sessions WHERE id = ?", groupId)?.title || "");
          await this.sendWechatIntro(ch, externalGroupId, groupId, groupTitle);
        }
      }
      this.db.run(
        "INSERT INTO channel_group_bindings (channel_id, external_group_id, group_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(channel_id, external_group_id) DO UPDATE SET group_id = excluded.group_id",
        rc.params.id, externalGroupId, groupId, nowIso(),
      );
      rc.sendJson(201, { binding: { externalGroupId, groupId } });
    });

    http.delete("/api/v1/channels/:channelId/bindings/:externalGroupId", async (rc) => {
      await this.requireManager(rc);
      const ch = this.db.get<any>("SELECT * FROM channel_configs WHERE id = ?", rc.params.channelId);
      if (ch?.provider === "wechat") await this.unregisterWechatBinding(ch, rc.params.externalGroupId);
      this.db.run("DELETE FROM channel_group_bindings WHERE channel_id = ? AND external_group_id = ?", rc.params.channelId, rc.params.externalGroupId);
      rc.sendNoContent();
    });

    // ---- Personal WeChat bridge proxy (the bridge runs on a Windows host with WeChat + WeChatFerry) ----
    http.get("/api/v1/channels/:id/wechat/status", async (rc) => {
      await this.requireManager(rc);
      const ch = this.requireWechatChannel(rc.params.id);
      try {
        const st = await this.bridgeCall(ch, "GET", "/status", undefined, 15000);
        rc.sendJson(200, { bridgeReachable: true, loggedIn: !!st.loggedIn, account: st.account || null, wechatRunning: !!st.wechatRunning });
      } catch (e) {
        rc.sendJson(200, { bridgeReachable: false, loggedIn: false, account: null, error: String((e as Error)?.message || e) });
      }
    });

    http.get("/api/v1/channels/:id/wechat/qrcode", async (rc) => {
      await this.requireManager(rc);
      const ch = this.requireWechatChannel(rc.params.id);
      try {
        const q = await this.bridgeCall(ch, "GET", "/qrcode", undefined, 30000);
        rc.sendJson(200, { bridgeReachable: true, loggedIn: !!q.loggedIn, account: q.account || null, qrDataUrl: q.qrDataUrl || "", capturedAt: q.capturedAt || null });
      } catch (e) {
        rc.sendJson(200, { bridgeReachable: false, loggedIn: false, account: null, qrDataUrl: "", error: String((e as Error)?.message || e) });
      }
    });

    http.post("/api/v1/channels/:id/wechat/logout", async (rc) => {
      await this.requireManager(rc);
      const ch = this.requireWechatChannel(rc.params.id);
      const r = await this.bridgeCall(ch, "POST", "/logout", {}, 15000);
      rc.sendJson(200, { ok: true, ...(isRecord(r) ? r : {}) });
    });

    http.get("/api/v1/channels/:id/wechat/groups", async (rc) => {
      await this.requireManager(rc);
      const ch = this.requireWechatChannel(rc.params.id);
      try {
        const g = await this.bridgeCall(ch, "GET", "/groups", undefined, 20000);
        rc.sendJson(200, { bridgeReachable: true, groups: Array.isArray(g.groups) ? g.groups : [] });
      } catch (e) {
        rc.sendJson(200, { bridgeReachable: false, groups: [], error: String((e as Error)?.message || e) });
      }
    });

    http.post("/api/v1/channels/:id/wechat/enter-group", async (rc) => {
      await this.requireManager(rc);
      const ch = this.requireWechatChannel(rc.params.id);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const groupId = asString(body.groupId, "groupId", { min: 1, max: 100 });
      const group = this.db.get<any>("SELECT id, title FROM group_sessions WHERE id = ?", groupId);
      if (!group) throw new HttpError(404, "GROUP_NOT_FOUND", "Group not found");
      const name = String(group.title || "Nexus群聊").trim() || "Nexus群聊";
      // Reuse a WeChat group with the same name if it already exists; otherwise create one.
      let wechatGroup: { id: string; name: string } | null = null;
      try {
        const list = await this.bridgeCall(ch, "GET", "/groups", undefined, 60000);
        const existing = (Array.isArray(list?.groups) ? list.groups : []).find((g: any) => String(g?.name || "").trim() === name);
        if (existing && existing.id) wechatGroup = { id: String(existing.id), name };
      } catch { /* ignore: create below */ }
      if (!wechatGroup) {
        const created = await this.bridgeCall(ch, "POST", "/create-group", { name }, 90000);
        if (!created?.id) throw new HttpError(502, "BRIDGE_ERROR", "微信桥接未返回新群 ID");
        wechatGroup = { id: String(created.id), name: String(created.name || name) };
      }
      await this.registerWechatBinding(ch, wechatGroup.id);
      this.db.run(
        "INSERT INTO channel_group_bindings (channel_id, external_group_id, group_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(channel_id, external_group_id) DO UPDATE SET group_id = excluded.group_id",
        ch.id, wechatGroup.id, groupId, nowIso(),
      );
      await this.sendWechatIntro(ch, wechatGroup.id, groupId, name);
      rc.sendJson(201, { wechatGroup, binding: { externalGroupId: wechatGroup.id, groupId } });
    });

    http.post("/api/v1/channels/:id/webhook", async (rc) => {
      const ch = this.db.get<any>("SELECT * FROM channel_configs WHERE id = ?", rc.params.id);
      if (!ch || Number(ch.enabled) === 0) throw new HttpError(404, "CHANNEL_NOT_FOUND", "Channel not found or disabled");
      if (ch.token) {
        const supplied = rc.query.get("token") || String(rc.req.headers["x-nexus-token"] || "") || String(rc.req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
        if (!supplied || !safeEqual(supplied, String(ch.token))) throw new HttpError(401, "INVALID_CHANNEL_TOKEN", "Invalid channel token");
      }
      const cfg = parseJson(ch.config_json);
      let externalId = "";
      let senderName = "";
      let content = "";
      let externalGroupId = "";
      let trigger: "auto" | "mentioned" | "never" = "auto";
      let incomingFiles: Array<{ name: string; mime: string; dataBase64: string }> = [];
      if (ch.provider === "wechat") {
        const body = await readJsonLarge(rc.req).catch(() => null);
        if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON body required");
        externalId = String(body.externalId || "").trim();
        senderName = String(body.senderName || externalId).trim();
        content = String(body.content || "").trim();
        externalGroupId = String(body.externalGroupId || "").trim();
        if (Array.isArray(body.files)) {
          incomingFiles = body.files.filter(isRecord).map((f: any) => ({
            name: String(f.name || "file.bin"),
            mime: String(f.mime || "application/octet-stream"),
            dataBase64: String(f.dataBase64 || ""),
          })).filter((f) => !!f.dataBase64).slice(0, 5);
        }
        if (body.trigger === "never") trigger = "never";
        else if (body.trigger === "auto" || body.atBot === true) trigger = "auto";
        else trigger = "mentioned";
      } else if (ch.provider === "wecom") {
        const xml = await readRaw(rc.req);
        content = xmlTag(xml, "Content");
        externalId = xmlTag(xml, "FromUserName");
        senderName = externalId;
        externalGroupId = xmlTag(xml, "ChatId") || String(cfg.defaultGroupId || "default");
      } else if (ch.provider === "qq") {
        const body = await rc.readJson();
        if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON body required");
        if (body.op === 13) {
          // URL verification handshake; plain_token echo (signature requires the bot secret, see docs).
          const d = isRecord(body.d) ? body.d : {};
          rc.sendJson(200, { plain_token: d.plain_token, echo: d.plain_token });
          return;
        }
        const d = isRecord(body.d) ? body.d : {};
        const author = isRecord(d.author) ? d.author : {};
        externalId = String(author.id || author.user_openid || author.member_openid || author.union_openid || "");
        senderName = String(author.username || externalId);
        content = String(d.content || "").trim();
        externalGroupId = String(d.group_openid || d.channel_id || cfg.defaultGroupId || "direct");
      } else {
        let body = await rc.readJson().catch(() => null);
        if (!isRecord(body)) {
          try {
            const raw = await readRaw(rc.req);
            body = raw ? JSON.parse(raw) : {};
          } catch {
            body = null;
          }
        }
        if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON body required");
        externalId = String(body.externalId || body.userId || body.from || body.openid || "").trim();
        senderName = String(body.senderName || body.sender || body.name || externalId).trim();
        content = String(body.content || body.text || body.message || "").trim();
        externalGroupId = String(body.externalGroupId || body.groupId || body.chatId || cfg.defaultGroupId || "default").trim();
      }
      if (!externalId || !content) throw new HttpError(400, "VALIDATION_ERROR", "externalId and content are required");
      const binding = this.db.get<any>("SELECT * FROM channel_group_bindings WHERE channel_id = ? AND external_group_id = ?", ch.id, externalGroupId);
      if (!binding) throw new HttpError(404, "GROUP_NOT_BOUND", `No group binding for channel ${ch.id} / externalGroupId ${externalGroupId}`);
      const group = this.db.get<any>("SELECT * FROM group_sessions WHERE id = ?", binding.group_id);
      if (!group) throw new HttpError(404, "GROUP_NOT_FOUND", "Bound group not found");
      let contact = this.db.get<any>("SELECT * FROM channel_contacts WHERE channel_id = ? AND external_id = ?", ch.id, externalId);
      const now = nowIso();
      if (!contact) {
        const cid = newId("ctc");
        this.db.run(
          "INSERT INTO channel_contacts (id, owner_user_id, channel_id, channel, external_id, display_name, linked_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)",
          cid, group.owner_user_id, ch.id, ch.provider, externalId, senderName || externalId, now, now,
        );
        contact = this.db.get<any>("SELECT * FROM channel_contacts WHERE id = ?", cid);
      } else if (senderName && senderName !== contact.display_name) {
        this.db.run("UPDATE channel_contacts SET display_name = ?, updated_at = ? WHERE id = ?", senderName, now, contact.id);
        contact.display_name = senderName;
      }
      // Save inbound WeChat files/images into the group workspace so agents can read them.
      const savedFiles: IncomingFile[] = [];
      for (const f of incomingFiles) {
        try {
          const raw = Buffer.from(String(f.dataBase64).replace(/^data:[^,]*,/, ""), "base64");
          if (!raw.length || raw.length > 32 * 1024 * 1024) continue;
          const safeName = f.name.replace(/\\/g, "/").split("/").pop()!.replace(/[\0<>:"|?*]/g, "_").trim() || "file.bin";
          const rel = `uploads/${Date.now()}-${safeName}`;
          const saved = await this.files.saveUpload(`group-${group.id}`, rel, raw);
          savedFiles.push({ path: saved.path, name: safeName, mime: saved.mime || f.mime, size: saved.size });
        } catch { /* skip unreadable attachment */ }
      }
      const result = groups.submitExternalMessage(String(group.id), { id: String(contact.id), name: String(contact.display_name) }, content, String(ch.id), { trigger, files: savedFiles });
      this.dispatchOutbound(String(group.id), result.message);
      if (ch.provider === "wecom") {
        rc.res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        rc.res.end("success");
      } else {
        rc.sendJson(200, { ok: true, messageId: result.message.id, queued: result.queued, contactId: contact.id, groupId: result.message.groupId });
      }
    });

    groups.onMessage((groupId, message) => {
      this.dispatchOutbound(groupId, message);
    });
    groups.onGroupEvent?.((groupId, type) => {
      if (type === "members_changed") void this.syncWechatRoster(groupId);
    });
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private requireManager(rc: RouteContext): Promise<UserPublic> {
    return ((this.ctx as any).auth as AuthLike).requireManager(rc);
  }
  private requireChannel(id: string): any {
    const r = this.db.get<any>("SELECT * FROM channel_configs WHERE id = ?", id);
    if (!r) throw new HttpError(404, "CHANNEL_NOT_FOUND", "Channel not found");
    return r;
  }
  private requireWechatChannel(id: string): any {
    const ch = this.requireChannel(id);
    if (ch.provider !== "wechat") throw new HttpError(400, "NOT_WECHAT_CHANNEL", "该渠道不是个人微信渠道");
    return ch;
  }
  private publicChannel(id: string) {
    const r = this.db.get<any>("SELECT * FROM channel_configs WHERE id = ?", id);
    if (!r) return null;
    return {
      id: r.id, name: r.name, provider: r.provider, enabled: Number(r.enabled) !== 0,
      token: r.token, tokenSet: !!r.token, config: parseJson(r.config_json), createdAt: r.created_at, updatedAt: r.updated_at,
      bindings: this.db.all<any>("SELECT external_group_id, group_id, created_at FROM channel_group_bindings WHERE channel_id = ?", r.id).map((b) => ({ externalGroupId: b.external_group_id, groupId: b.group_id, createdAt: b.created_at })),
    };
  }

  private wechatWebhookUrl(ch: any): string {
    const cfg = parseJson(ch.config_json);
    const base = String(cfg.webhookUrl || "").trim().replace(/\/+$/, "") || `http://127.0.0.1:${Number(process.env.NEXUS_PORT || 8091)}`;
    return `${base}/api/v1/channels/${ch.id}/webhook?token=${encodeURIComponent(String(ch.token || ""))}`;
  }

  private async bridgeCall(ch: any, method: string, path: string, body?: unknown, timeoutMs = 15000): Promise<any> {
    const cfg = parseJson(ch.config_json);
    const baseUrl = String(cfg.bridgeUrl || "").trim().replace(/\/+$/, "");
    if (!baseUrl) throw new HttpError(400, "BRIDGE_NOT_CONFIGURED", "未配置微信桥接地址 bridgeUrl");
    const token = String(cfg.bridgeToken || "").trim();
    let res: Response;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new HttpError(502, "BRIDGE_UNREACHABLE", `无法连接微信桥接：${String((e as Error)?.message || e).slice(0, 160)}`);
    }
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) throw new HttpError(502, "BRIDGE_ERROR", `微信桥接返回错误 ${res.status}: ${String(data?.error || data?.message || text).slice(0, 200)}`);
    return data;
  }

  private async registerWechatBinding(ch: any, externalGroupId: string): Promise<void> {
    if (ch.provider !== "wechat") return;
    await this.bridgeCall(ch, "POST", "/bindings", { externalGroupId, channelId: ch.id, webhookUrl: this.wechatWebhookUrl(ch) });
  }

  private async unregisterWechatBinding(ch: any, externalGroupId: string): Promise<void> {
    if (ch.provider !== "wechat") return;
    try { await this.bridgeCall(ch, "POST", "/unbind", { externalGroupId, channelId: ch.id }, 8000); } catch { /* bridge offline: best effort */ }
  }

  private get files(): any {
    return (this.ctx as any).files;
  }

  private groupRoster(groupId: string): { title: string; agents: string[]; users: string[] } {
    const title = String(this.db.get<any>("SELECT title FROM group_sessions WHERE id = ?", groupId)?.title || "Nexus 群聊");
    const agents = this.db.all<any>(
      "SELECT member_id, display_name FROM group_members WHERE group_id = ? AND member_type = 'agent' ORDER BY order_index ASC, added_at ASC",
      groupId,
    ).map((r: any) => String(r.display_name || r.member_id || "")).filter(Boolean);
    const users = this.db.all<any>(
      "SELECT member_id, display_name FROM group_members WHERE group_id = ? AND member_type = 'user' ORDER BY order_index ASC, added_at ASC",
      groupId,
    ).map((r: any) => String(r.display_name || r.member_id || "")).filter(Boolean);
    return { title, agents, users };
  }

  private groupAgentNames(groupId: string): string[] {
    return this.groupRoster(groupId).agents;
  }

  private wechatRosterText(groupId: string): string {
    const { title, agents, users } = this.groupRoster(groupId);
    const lines = [`Nexus 群聊「${title}」成员：`];
    if (agents.length) lines.push(`智能体：${agents.join("、")}`);
    if (users.length) lines.push(`用户：${users.join("、")}`);
    return lines.join("\n");
  }

  private wechatRosterMessage(groupId: string): string {
    const roster = this.wechatRosterText(groupId);
    const example = this.groupRoster(groupId).agents[0] || "OpenCode";
    return `${roster}\n在微信群输入 @成员名 可指定对话（如 @${example} 你好）；不 @ 时所有智能体按群模式回复。智能体生成的图片和文件也会发到本群。`;
  }

  /** Post a welcome message in the WeChat group listing its Nexus agents and user members, and pin the roster as the group announcement. */
  private async sendWechatIntro(ch: any, externalGroupId: string, groupId: string, groupTitle: string): Promise<void> {
    try {
      const text = this.wechatRosterMessage(groupId);
      await this.bridgeCall(ch, "POST", "/send", { groupId: externalGroupId, text, channelId: ch.id }, 20000);
      try { await this.bridgeCall(ch, "POST", "/announcement", { groupId: externalGroupId, text: this.wechatRosterText(groupId), channelId: ch.id }, 15000); } catch { /* announcement is best-effort */ }
      this.wechatRosterSent.add(`${ch.id}:${externalGroupId}:${text}`);
      if (this.wechatRosterSent.size > 3000) this.wechatRosterSent.clear();
    } catch { /* intro is best-effort */ }
  }

  /** Keep the WeChat group's displayed member roster in sync when Nexus agents/users join or leave. */
  private async syncWechatRoster(groupId: string): Promise<void> {
    const bindings = this.db.all<any>("SELECT * FROM channel_group_bindings WHERE group_id = ?", groupId);
    for (const b of bindings) {
      const externalGroupId = String(b.external_group_id || "");
      if (!externalGroupId.endsWith("@chatroom")) continue;
      const ch = this.db.get<any>("SELECT * FROM channel_configs WHERE id = ? AND enabled = 1", b.channel_id);
      if (!ch || ch.provider !== "wechat") continue;
      const text = this.wechatRosterMessage(groupId);
      const key = `${ch.id}:${externalGroupId}:${text}`;
      if (this.wechatRosterSent.has(key)) continue;
      this.wechatRosterSent.add(key);
      if (this.wechatRosterSent.size > 3000) this.wechatRosterSent.clear();
      try {
        await this.bridgeCall(ch, "POST", "/send", { groupId: externalGroupId, text: `群成员已更新：\n${text}`, channelId: ch.id }, 20000);
        try { await this.bridgeCall(ch, "POST", "/announcement", { groupId: externalGroupId, text: this.wechatRosterText(groupId), channelId: ch.id }, 15000); } catch { /* best-effort */ }
      } catch { /* bridge offline: best effort */ }
    }
  }

  private async sendWechatFile(ch: any, externalGroupId: string, groupId: string, messageId: string, block: any): Promise<void> {
    const relPath = String(block?.path || "").trim();
    if (!relPath) return;
    const key = `${ch.id}:${externalGroupId}:${messageId}:${relPath}`;
    if (this.wechatFilesSent.has(key)) return;
    this.wechatFilesSent.add(key);
    if (this.wechatFilesSent.size > 3000) this.wechatFilesSent.clear();
    try {
      const ownerId = String(this.db.get<any>("SELECT owner_user_id FROM group_sessions WHERE id = ?", groupId)?.owner_user_id || "");
      if (!ownerId || !this.files?.resolveSafe) return;
      const abs = await this.files.resolveSafe(`group-${groupId}`, relPath);
      const data = await readFile(abs);
      if (!data.length || data.length > 20 * 1024 * 1024) return;
      const name = String(block?.name || relPath.split("/").pop() || "file");
      const mime = String(block?.mime || "application/octet-stream");
      await this.bridgeCall(ch, "POST", "/send-file", { groupId: externalGroupId, name, mime, dataBase64: data.toString("base64"), channelId: ch.id }, 60000);
    } catch { /* file forwarding is best-effort */ }
  }

  private forwardToWechat(ch: any, externalGroupId: string, groupId: string, message: any): void {
    if (!message || (message.senderType !== "agent" && message.senderType !== "user")) return;
    if (message.status !== "done" && message.status !== "queued") return;
    const blocks = Array.isArray(message.content) ? message.content : [];
    const raw = blocks.filter((b: any) => b && b.type === "text").map((b: any) => String(b.text || "")).join("\n").trim();
    const plain = raw ? markdownToPlainText(raw) : "";
    const senderName = message.senderName || message.agentId || (message.senderType === "user" ? "用户" : "智能体");
    const textKey = `${ch.id}:${externalGroupId}:${message.id}`;
    const chunks = plain ? splitTextChunks(plain, 1500) : [];
    if (chunks.length && !this.wechatTextSent.has(textKey)) {
      this.wechatTextSent.add(textKey);
      if (this.wechatTextSent.size > 5000) this.wechatTextSent.clear();
      void (async () => {
        for (let i = 0; i < chunks.length; i++) {
          try {
            await this.bridgeCall(ch, "POST", "/send", { groupId: externalGroupId, text: (i === 0 ? `[${senderName}] ` : "") + chunks[i], channelId: ch.id }, 20000);
          } catch {
            break; // bridge offline or WeChat send failed: best effort
          }
        }
      })();
    }
    const files = blocks.filter((b: any) => b && b.type === "file" && b.path);
    const sentPaths = new Set<string>(files.map((f: any) => String(f.path).replace(/\\/g, "/").replace(/^\.\//, "")));
    for (const f of files) void this.sendWechatFile(ch, externalGroupId, groupId, String(message.id), f);
    // Also forward workspace files referenced by Markdown links/images in the reply (e.g. sine.png reused from earlier runs).
    const referenced: string[] = [];
    const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    for (const b of blocks) {
      if (!b || b.type !== "text") continue;
      let m: RegExpExecArray | null;
      linkRe.lastIndex = 0;
      while ((m = linkRe.exec(String(b.text || "")))) {
        let target = String(m[1] || "").trim();
        if (!target || /^(?:https?:|data:|mailto:|#)/i.test(target) || target.startsWith("//")) continue;
        target = target.split(/[?#]/)[0].replace(/^file:\/\//i, "");
        try { target = decodeURIComponent(target); } catch { /* keep raw */ }
        target = target.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
        if (!target || sentPaths.has(target)) continue;
        sentPaths.add(target);
        referenced.push(target);
      }
    }
    for (const rel of referenced) {
      void (async () => {
        try {
          const ownerId = String(this.db.get<any>("SELECT owner_user_id FROM group_sessions WHERE id = ?", groupId)?.owner_user_id || "");
          if (!ownerId || !this.files?.workspaceFileInfo) return;
          const info = await this.files.workspaceFileInfo(`group-${groupId}`, rel);
          await this.sendWechatFile(ch, externalGroupId, groupId, String(message.id), { path: info.path, name: info.name, mime: info.mime });
        } catch { /* referenced path is not a workspace file */ }
      })();
    }
  }

  private dispatchOutbound(groupId: string, message: any): void {
    const bindings = this.db.all<any>("SELECT * FROM channel_group_bindings WHERE group_id = ?", groupId);
    for (const b of bindings) {
      const ch = this.db.get<any>("SELECT * FROM channel_configs WHERE id = ? AND enabled = 1", b.channel_id);
      if (!ch) continue;
      if (ch.provider === "wechat") {
        this.forwardToWechat(ch, String(b.external_group_id), groupId, message);
        continue;
      }
      const cfg = parseJson(ch.config_json);
      const callbackUrl = typeof cfg.callbackUrl === "string" ? cfg.callbackUrl.trim() : "";
      if (!callbackUrl) continue;
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (typeof cfg.callbackToken === "string" && cfg.callbackToken) headers.authorization = `Bearer ${cfg.callbackToken}`;
      fetch(callbackUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ channelId: ch.id, provider: ch.provider, groupId, message }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => { /* best-effort outbound webhook */ });
    }
  }
}

export default ChannelsService;
