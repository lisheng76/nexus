import type { IncomingMessage } from "node:http";
import { Context, Service } from "@deepseek-ai/cordis";
import type { UserPublic } from "@nexus/contracts";
import { HttpError, asString, isRecord, newId, nowIso, safeEqual, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

interface AuthLike {
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
}
interface GroupsLike {
  submitExternalMessage(groupId: string, contact: { id: string; name: string }, text: string, channelId?: string): { message: any; queued: boolean; runId?: string };
  onMessage(listener: (groupId: string, message: any) => void): () => void;
}

const PROVIDERS = new Set(["generic", "qq", "wecom"]);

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

export class ChannelsService extends Service {
  static inject = ["db", "http", "auth", "groups"] as string[];

  constructor(ctx: Context) {
    super(ctx, "channels");
    const http = ctx.http as HttpServer;
    const groups = (ctx as any).groups as GroupsLike;

    http.get("/api/v1/channels", async (rc) => {
      await this.requireAdmin(rc);
      const rows = this.db.all<any>("SELECT * FROM channel_configs ORDER BY created_at ASC");
      rc.sendJson(200, {
        channels: rows.map((r) => ({
          id: r.id, name: r.name, provider: r.provider, enabled: Number(r.enabled) !== 0,
          tokenSet: !!r.token, config: parseJson(r.config_json), createdAt: r.created_at, updatedAt: r.updated_at,
          bindings: this.db.all<any>("SELECT external_group_id, group_id, created_at FROM channel_group_bindings WHERE channel_id = ?", r.id).map((b) => ({ externalGroupId: b.external_group_id, groupId: b.group_id, createdAt: b.created_at })),
        })),
      });
    });

    http.post("/api/v1/channels", async (rc) => {
      await this.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const name = asString(body.name, "name", { min: 1, max: 80 });
      const provider = typeof body.provider === "string" && PROVIDERS.has(body.provider) ? body.provider : "generic";
      const token = typeof body.token === "string" ? body.token.trim() : "";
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
      await this.requireAdmin(rc);
      const row = this.db.get<any>("SELECT * FROM channel_configs WHERE id = ?", rc.params.id);
      if (!row) throw new HttpError(404, "CHANNEL_NOT_FOUND", "Channel not found");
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
      rc.sendJson(200, { channel: this.publicChannel(rc.params.id) });
    });

    http.delete("/api/v1/channels/:id", async (rc) => {
      await this.requireAdmin(rc);
      const res = this.db.run("DELETE FROM channel_configs WHERE id = ?", rc.params.id);
      if (!res.changes) throw new HttpError(404, "CHANNEL_NOT_FOUND", "Channel not found");
      rc.sendNoContent();
    });

    http.post("/api/v1/channels/:id/bindings", async (rc) => {
      await this.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const externalGroupId = asString(body.externalGroupId, "externalGroupId", { min: 1, max: 200 });
      const groupId = asString(body.groupId, "groupId", { min: 1, max: 100 });
      const ch = this.db.get<any>("SELECT id FROM channel_configs WHERE id = ?", rc.params.id);
      if (!ch) throw new HttpError(404, "CHANNEL_NOT_FOUND", "Channel not found");
      const group = this.db.get<any>("SELECT id FROM group_sessions WHERE id = ?", groupId);
      if (!group) throw new HttpError(404, "GROUP_NOT_FOUND", "Group not found");
      this.db.run(
        "INSERT INTO channel_group_bindings (channel_id, external_group_id, group_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(channel_id, external_group_id) DO UPDATE SET group_id = excluded.group_id",
        rc.params.id, externalGroupId, groupId, nowIso(),
      );
      rc.sendJson(201, { binding: { externalGroupId, groupId } });
    });

    http.delete("/api/v1/channels/:channelId/bindings/:externalGroupId", async (rc) => {
      await this.requireAdmin(rc);
      this.db.run("DELETE FROM channel_group_bindings WHERE channel_id = ? AND external_group_id = ?", rc.params.channelId, rc.params.externalGroupId);
      rc.sendNoContent();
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
      if (ch.provider === "wecom") {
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
      const result = groups.submitExternalMessage(String(group.id), { id: String(contact.id), name: String(contact.display_name) }, content, String(ch.id));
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
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private requireAdmin(rc: RouteContext): Promise<UserPublic> {
    return (this.ctx as any).auth.requireAdmin(rc);
  }
  private publicChannel(id: string) {
    const r = this.db.get<any>("SELECT * FROM channel_configs WHERE id = ?", id);
    if (!r) return null;
    return {
      id: r.id, name: r.name, provider: r.provider, enabled: Number(r.enabled) !== 0,
      tokenSet: !!r.token, config: parseJson(r.config_json), createdAt: r.created_at, updatedAt: r.updated_at,
      bindings: this.db.all<any>("SELECT external_group_id, group_id, created_at FROM channel_group_bindings WHERE channel_id = ?", r.id).map((b) => ({ externalGroupId: b.external_group_id, groupId: b.group_id, createdAt: b.created_at })),
    };
  }

  private dispatchOutbound(groupId: string, message: any): void {
    const bindings = this.db.all<any>("SELECT b.channel_id FROM channel_group_bindings b WHERE b.group_id = ?", groupId);
    for (const b of bindings) {
      const ch = this.db.get<any>("SELECT * FROM channel_configs WHERE id = ? AND enabled = 1", b.channel_id);
      if (!ch) continue;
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
