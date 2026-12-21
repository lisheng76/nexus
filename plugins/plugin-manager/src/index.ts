import { Context, Service } from "@deepseek-ai/cordis";
import type { PluginManifest, UserPublic } from "@nexus/contracts";
import { HttpError, isRecord, nowIso, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

declare module "@deepseek-ai/cordis" {
  interface Context {
    plugins: PluginManagerService;
  }
}

interface AuthLike {
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}
interface LoaderLike {
  create(options: Record<string, unknown>): Promise<unknown>;
  remove(id: string): Promise<unknown>;
  update?(id: string, options: Record<string, unknown>): Promise<unknown>;
}

export interface CatalogEntry extends PluginManifest {
  module: string;
  core: boolean;
}

export interface PluginManagerConfig {
  catalog: CatalogEntry[];
}

export class PluginManagerService extends Service {
  static inject = ["db", "http", "auth", "loader", "audit"] as string[];
  private catalog: CatalogEntry[] = [];

  constructor(ctx: Context, config: PluginManagerConfig) {
    super(ctx, "plugins");
    this.catalog = Array.isArray(config?.catalog) ? config.catalog : [];
    const http = ctx.http as HttpServer;
    http.get("/api/v1/plugins", async (rc) => {
      await ((ctx as any).auth as AuthLike).requireAdmin(rc);
      rc.sendJson(200, { plugins: this.list() });
    });
    http.patch("/api/v1/admin/plugins/:id", async (rc) => {
      const actor = await ((ctx as any).auth as AuthLike).requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const manifest = await this.setEnabled(rc.params.id, body.enabled);
      this.audit?.log(actor, "plugin.update", "plugin", manifest.id, { enabled: manifest.enabled });
      rc.sendJson(200, { plugin: manifest });
    });
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private get loader(): LoaderLike {
    return (this.ctx as any).loader as LoaderLike;
  }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }

  list(): PluginManifest[] {
    const rows = this.db.all<any>("SELECT id, enabled FROM plugins");
    const overrides = new Map<string, boolean>(rows.map((r) => [String(r.id), Number(r.enabled) !== 0]));
    return this.catalog.map((c) => ({
      id: c.id,
      name: c.name,
      version: c.version,
      description: c.description,
      kind: c.kind,
      phase: c.phase,
      requires: c.requires,
      enabled: overrides.has(c.id) ? !!overrides.get(c.id) : c.enabled,
      configurable: c.configurable,
    }));
  }

  async setEnabled(id: string, enabledRaw: unknown): Promise<PluginManifest> {
    if (typeof enabledRaw !== "boolean") throw new HttpError(400, "VALIDATION_ERROR", "enabled must be a boolean");
    const entry = this.catalog.find((c) => c.id === id);
    if (!entry) throw new HttpError(404, "PLUGIN_NOT_FOUND", "Plugin not found");
    if (entry.core && !enabledRaw) throw new HttpError(400, "CORE_PLUGIN", "Core plugin cannot be disabled");
    const current = this.list().find((p) => p.id === id)!;
    if (current.enabled !== enabledRaw) {
      if (!enabledRaw) {
        await this.loader.remove(id);
      } else {
        await this.loader.create({ id, name: entry.module, config: {} } as any);
      }
      this.db.run(
        "INSERT INTO plugins (id, enabled, config_json, updated_at) VALUES (?, ?, '{}', ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at",
        id, enabledRaw ? 1 : 0, nowIso(),
      );
    }
    return this.list().find((p) => p.id === id)!;
  }
}

export default PluginManagerService;
