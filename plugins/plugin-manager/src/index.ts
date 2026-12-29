import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Context, Service } from "@deepseek-ai/cordis";
import type { PluginManifest, UserPublic } from "@nexus/contracts";
import { HttpError, asString, isRecord, newId, nowIso, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

declare module "@deepseek-ai/cordis" {
  interface Context {
    plugins: PluginManagerService;
  }
}

interface AuthLike {
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
  requireManager(rc: RouteContext): Promise<UserPublic>;
  requireUser(rc: RouteContext): Promise<UserPublic>;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}
interface LoaderLike {
  create(options: Record<string, unknown>): Promise<unknown>;
  remove(id: string): void;
  update?(id: string, options: Record<string, unknown>): Promise<unknown>;
}

export interface CatalogEntry extends PluginManifest {
  module: string;
  core: boolean;
}

export interface PluginManagerConfig {
  catalog: CatalogEntry[];
}

const ID_RE = /^[a-zA-Z0-9_.-]{2,64}$/;

function sanitizeId(raw: string): string {
  return String(raw || "").trim().replace(/^@/, "").replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 64);
}

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export class PluginManagerService extends Service {
  static inject = ["db", "http", "auth", "loader", "audit"] as string[];
  private catalog: CatalogEntry[] = [];
  private externalLoaded = new Set<string>();

  constructor(ctx: Context, config: PluginManagerConfig) {
    super(ctx, "plugins");
    this.catalog = Array.isArray(config?.catalog) ? config.catalog : [];
    const http = ctx.http as HttpServer;

    // Migration: plugin scope (system/admin) + per-user plugin preferences.
    try { this.db.run("ALTER TABLE external_plugins ADD COLUMN scope TEXT NOT NULL DEFAULT 'system'"); } catch { /* already exists */ }
    this.db.run(`CREATE TABLE IF NOT EXISTS user_plugin_settings (
      user_id TEXT NOT NULL, plugin_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      config_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL, PRIMARY KEY (user_id, plugin_id)
    )`);

    http.get("/api/v1/plugins", async (rc) => {
      await ((ctx as any).auth as AuthLike).requireManager(rc);
      rc.sendJson(200, { plugins: this.list() });
    });

    http.get("/api/v1/admin/plugins/external", async (rc) => {
      await ((ctx as any).auth as AuthLike).requireManager(rc);
      rc.sendJson(200, { plugins: this.listExternalRows() });
    });

    http.post("/api/v1/admin/plugins/install", async (rc) => {
      const actor = await ((ctx as any).auth as AuthLike).requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const requestedScope = body.scope === "admin" ? "admin" : "system";
      if (actor.role !== "superadmin" && requestedScope === "system") throw new HttpError(403, "FORBIDDEN", "Admins can only install admin-level plugins");
      const source = String(body.source || "upload");
      let manifest: PluginManifest;
      if (source === "local") manifest = await this.installFromLocal(actor, body);
      else if (source === "url") manifest = await this.installFromUrl(actor, body);
      else if (source === "npm") manifest = await this.installFromNpm(actor, body);
      else manifest = await Promise.resolve(this.installFromCode(actor, body));
      const desiredScope = actor.role === "admin" ? "admin" : requestedScope;
      if (manifest.kind === "external" && manifest.scope !== desiredScope) {
        this.db.run("UPDATE external_plugins SET scope = ? WHERE id = ?", desiredScope, manifest.id);
        manifest = this.list().find((p) => p.id === manifest.id) || { ...manifest, scope: desiredScope };
      }
      this.audit?.log(actor, "plugin.install", "plugin", manifest.id, { source, name: manifest.name, version: manifest.version, scope: manifest.scope });
      rc.sendJson(201, { plugin: manifest });
    });

    http.patch("/api/v1/admin/plugins/:id", async (rc) => {
      const actor = await ((ctx as any).auth as AuthLike).requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const scope = this.pluginScope(rc.params.id);
      if (scope === "system" && actor.role !== "superadmin") throw new HttpError(403, "FORBIDDEN", "System-level plugins require superadmin");
      const manifest = await this.updatePlugin(rc.params.id, body);
      this.audit?.log(actor, "plugin.update", "plugin", manifest.id, { enabled: manifest.enabled, scope: manifest.scope });
      rc.sendJson(200, { plugin: manifest });
    });

    http.delete("/api/v1/admin/plugins/:id", async (rc) => {
      const actor = await ((ctx as any).auth as AuthLike).requireManager(rc);
      const scope = this.pluginScope(rc.params.id);
      if (scope === "system" && actor.role !== "superadmin") throw new HttpError(403, "FORBIDDEN", "System-level plugins require superadmin");
      await this.uninstall(rc.params.id);
      this.audit?.log(actor, "plugin.uninstall", "plugin", rc.params.id, { scope });
      rc.sendNoContent();
    });

    // Per-user plugin preferences (enable/config of installed plugins for the current user).
    http.get("/api/v1/plugins/mine", async (rc) => {
      const user = await ((ctx as any).auth as AuthLike).requireUser(rc);
      const rows = this.db.all<any>("SELECT plugin_id, enabled, config_json, updated_at FROM user_plugin_settings WHERE user_id = ?", user.id);
      const byId = new Map(rows.map((r) => [String(r.plugin_id), r]));
      const plugins = this.list().filter((p) => p.enabled && p.scope !== "system").map((p) => {
        const pref = byId.get(p.id);
        let config: Record<string, unknown> = {};
        try { config = pref ? JSON.parse(pref.config_json || "{}") : {}; } catch { config = {}; }
        return { ...p, userEnabled: pref ? Number(pref.enabled) !== 0 : true, userConfig: isRecord(config) ? config : {}, updatedAt: pref?.updated_at ?? null };
      });
      rc.sendJson(200, { plugins });
    });

    http.patch("/api/v1/plugins/mine/:id", async (rc) => {
      const user = await ((ctx as any).auth as AuthLike).requireUser(rc);
      const plugin = this.list().find((p) => p.id === rc.params.id);
      if (!plugin || !plugin.enabled) throw new HttpError(404, "PLUGIN_NOT_FOUND", "Plugin not found or disabled");
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const existing = this.db.get<any>("SELECT * FROM user_plugin_settings WHERE user_id = ? AND plugin_id = ?", user.id, plugin.id);
      let currentConfig: Record<string, unknown> = {};
      try { currentConfig = existing ? JSON.parse(existing.config_json || "{}") : {}; } catch { currentConfig = {}; }
      const enabled = body.enabled === undefined ? (existing ? Number(existing.enabled) !== 0 : true) : !!body.enabled;
      const config = isRecord(body.config) ? body.config : currentConfig;
      const now = nowIso();
      this.db.run(
        "INSERT INTO user_plugin_settings (user_id, plugin_id, enabled, config_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, plugin_id) DO UPDATE SET enabled = excluded.enabled, config_json = excluded.config_json, updated_at = excluded.updated_at",
        user.id, plugin.id, enabled ? 1 : 0, JSON.stringify(config), now,
      );
      this.audit?.log(user, "plugin.user_settings.update", "plugin", plugin.id, { enabled });
      rc.sendJson(200, { plugin: { ...plugin, userEnabled: enabled, userConfig: config } });
    });

    this.preparePluginsRoot();
    // Load external plugins that were enabled before this start.
    setTimeout(() => { void this.loadExternalPlugins(); }, 0);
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
  private get pluginsRoot(): string {
    return join(this.db.dataDir, "plugins");
  }
  private preparePluginsRoot(): void {
    mkdirSync(this.pluginsRoot, { recursive: true });
    const pkgFile = join(this.pluginsRoot, "package.json");
    if (!existsSync(pkgFile)) writeFileSync(pkgFile, JSON.stringify({ name: "nexus-plugins", private: true, version: "0.0.0" }, null, 2));
  }

  private enabledOverrides(): Map<string, boolean> {
    const rows = this.db.all<any>("SELECT id, enabled FROM plugins");
    return new Map(rows.map((r) => [String(r.id), Number(r.enabled) !== 0]));
  }
  pluginScope(id: string): "system" | "admin" | "user" {
    const builtin = this.catalog.find((c) => c.id === id);
    if (builtin) return builtin.scope || (builtin.core ? "system" : "admin");
    const ext = this.db.get<any>("SELECT scope FROM external_plugins WHERE id = ?", id);
    return ext?.scope === "admin" ? "admin" : "system";
  }

  private configFor(id: string): Record<string, unknown> {
    const row = this.db.get<any>("SELECT config_json FROM plugins WHERE id = ?", id);
    if (!row?.config_json) return {};
    try {
      const v = JSON.parse(row.config_json);
      return isRecord(v) ? v : {};
    } catch {
      return {};
    }
  }

  list(): PluginManifest[] {
    const overrides = this.enabledOverrides();
    const builtins = this.catalog.map((c) => ({
      id: c.id, name: c.name, version: c.version, description: c.description, kind: c.kind,
      scope: c.scope || (c.core ? "system" : "admin"), requires: c.requires,
      enabled: overrides.has(c.id) ? !!overrides.get(c.id) : c.enabled,
      configurable: c.configurable,
    }));
    const externals = this.db.all<any>("SELECT * FROM external_plugins ORDER BY created_at ASC").map((r) => ({
      id: String(r.id), name: String(r.name), version: String(r.version || "0.0.0"), description: String(r.description || ""),
      kind: "external" as const, scope: (r.scope === "admin" ? "admin" : "system") as "admin" | "system", requires: [] as string[],
      enabled: overrides.has(String(r.id)) ? !!overrides.get(String(r.id)) : true,
      configurable: true,
    }));
    return [...builtins, ...externals] as PluginManifest[];
  }

  listExternalRows() {
    return this.db.all<any>("SELECT * FROM external_plugins ORDER BY created_at ASC").map((r) => ({
      id: String(r.id), name: String(r.name), version: String(r.version || "0.0.0"), description: String(r.description || ""),
      scope: r.scope === "admin" ? "admin" : "system",
      entryPath: String(r.entry_path), source: String(r.source || "upload"), installedBy: r.installed_by ?? null,
      createdAt: String(r.created_at), updatedAt: String(r.updated_at), enabled: this.enabledOverrides().get(String(r.id)) ?? true,
      config: this.configFor(String(r.id)),
    }));
  }

  private async loadExternalPlugins(): Promise<void> {
    const rows = this.db.all<any>("SELECT * FROM external_plugins");
    const overrides = this.enabledOverrides();
    for (const r of rows) {
      const id = String(r.id);
      if (overrides.has(id) && !overrides.get(id)) continue;
      if (this.externalLoaded.has(id)) continue;
      if (!existsSync(String(r.entry_path))) continue;
      try {
        await this.loader.create({ id, name: String(r.entry_path), config: this.configFor(id) } as any);
        this.externalLoaded.add(id);
      } catch (err) {
        console.error(`[nexus] failed to load external plugin ${id}: ${(err as Error)?.message || err}`);
      }
    }
  }

  private assertNewId(rawId: string): string {
    const id = sanitizeId(rawId);
    if (!ID_RE.test(id)) throw new HttpError(400, "INVALID_PLUGIN_ID", "Plugin id must be 2-64 chars of letters, digits, . _ -");
    if (this.catalog.some((c) => c.id === id)) throw new HttpError(409, "PLUGIN_ID_CONFLICT", "Plugin id conflicts with a built-in plugin");
    const existing = this.db.get<any>("SELECT id FROM external_plugins WHERE id = ?", id);
    if (existing) throw new HttpError(409, "PLUGIN_EXISTS", "An external plugin with this id is already installed");
    return id;
  }

  private async installEntry(actor: UserPublic, opts: { id: string; name: string; version: string; description: string; entryPath: string; source: string; dir?: string; config?: Record<string, unknown>; enabled?: boolean }): Promise<PluginManifest> {
    const now = nowIso();
    const enabled = opts.enabled !== false;
    this.db.transaction(() => {
      const scope = actor.role === "admin" ? "admin" : "system";
      this.db.run(
        "INSERT INTO external_plugins (id, name, version, description, entry_path, source, installed_by, created_at, updated_at, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        opts.id, opts.name, opts.version || "0.0.0", opts.description || "", opts.entryPath, opts.source, actor.id, now, now, scope,
      );
      this.db.run(
        "INSERT INTO plugins (id, enabled, config_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, config_json = excluded.config_json, updated_at = excluded.updated_at",
        opts.id, enabled ? 1 : 0, JSON.stringify(opts.config || {}), now,
      );
    });
    if (enabled) {
      try {
        await this.loader.create({ id: opts.id, name: opts.entryPath, config: opts.config || {} } as any);
        this.externalLoaded.add(opts.id);
      } catch (err) {
        // Keep the installed record but report the load failure clearly.
        throw new HttpError(400, "PLUGIN_LOAD_FAILED", `Plugin installed but failed to load: ${(err as Error)?.message || err}`);
      }
    }
    return this.list().find((p) => p.id === opts.id)!;
  }

  private validateModuleFile(file: string): void {
    if (!existsSync(file)) throw new HttpError(400, "PLUGIN_ENTRY_NOT_FOUND", `Plugin entry file not found: ${file}`);
    if (!statSync(file).isFile()) throw new HttpError(400, "PLUGIN_ENTRY_INVALID", "Plugin entry is not a file");
  }

  private async installFromLocal(actor: UserPublic, body: Record<string, unknown>): Promise<PluginManifest> {
    const rawPath = asString(body.path, "path", { min: 1, max: 500 });
    const srcDir = resolve(rawPath);
    if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) throw new HttpError(400, "PLUGIN_PATH_NOT_FOUND", "Local plugin directory not found");
    const nexusMeta = readJson(join(srcDir, "nexus-plugin.json"));
    const pkg = readJson(join(srcDir, "package.json"));
    const meta = nexusMeta || pkg || {};
    const requestedId = typeof body.id === "string" && body.id.trim() ? body.id : (meta.id || meta.name || srcDir.split(sep).pop());
    const id = this.assertNewId(String(requestedId));
    const mainRel = String(meta.main || (nexusMeta ? "index.mjs" : "index.js")).replace(/^[/\\]+/, "");
    const dstDir = join(this.pluginsRoot, "installed", id);
    if (existsSync(dstDir)) rmSync(dstDir, { recursive: true, force: true });
    mkdirSync(dirname(dstDir), { recursive: true });
    cpSync(srcDir, dstDir, { recursive: true });
    const entryPath = resolve(dstDir, mainRel);
    if (!entryPath.startsWith(resolve(dstDir) + sep)) throw new HttpError(400, "INVALID_ENTRY", "Plugin main must stay inside plugin directory");
    this.validateModuleFile(entryPath);
    return await this.installEntry(actor, {
      id,
      name: String(meta.name || id),
      version: String(meta.version || "0.0.0"),
      description: String(meta.description || ""),
      entryPath,
      source: "local",
      config: isRecord(body.config) ? body.config : {},
      enabled: body.enabled !== false,
    });
  }

  private installFromCode(actor: UserPublic, body: Record<string, unknown>): PluginManifest | Promise<PluginManifest> {
    const code = asString(body.code, "code", { min: 1, max: 512_000 });
    const reqId = typeof body.id === "string" && body.id.trim() ? body.id : (typeof body.filename === "string" ? body.filename.replace(/\.(mjs|js)$/i, "").replace(/^nexus-plugin-/, "") : "");
    if (!reqId) throw new HttpError(400, "VALIDATION_ERROR", "id or filename is required");
    const id = this.assertNewId(reqId);
    const dstDir = join(this.pluginsRoot, "installed", id);
    mkdirSync(dstDir, { recursive: true });
    const entryPath = join(dstDir, "index.mjs");
    writeFileSync(entryPath, code, "utf8");
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : id;
    const version = typeof body.version === "string" && body.version.trim() ? body.version.trim() : "0.1.0";
    const description = typeof body.description === "string" ? body.description : "";
    return this.installEntry(actor, { id, name, version, description, entryPath, source: "upload", config: isRecord(body.config) ? body.config : {}, enabled: body.enabled !== false });
  }

  private async installFromUrl(actor: UserPublic, body: Record<string, unknown>): Promise<PluginManifest> {
    const url = asString(body.url, "url", { min: 1, max: 1000 });
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new HttpError(400, "INVALID_URL", "Invalid plugin URL"); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new HttpError(400, "INVALID_URL", "Only http(s) URLs are supported");
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    } catch (e) {
      throw new HttpError(502, "PLUGIN_FETCH_FAILED", String((e as Error)?.message || e));
    }
    if (!res.ok) throw new HttpError(502, "PLUGIN_FETCH_FAILED", `HTTP ${res.status}`);
    const code = await res.text();
    if (code.length > 512_000) throw new HttpError(413, "PLUGIN_TOO_LARGE", "Plugin code exceeds 500KB");
    const fallbackId = parsed.pathname.split("/").pop()?.replace(/\.(mjs|js)$/i, "") || "";
    const idRaw = typeof body.id === "string" && body.id.trim() ? body.id : fallbackId;
    const bodyWithCode = { ...body, code, id: idRaw };
    const manifest = await Promise.resolve(this.installFromCode(actor, bodyWithCode));
    const row = this.db.get<any>("SELECT id FROM external_plugins WHERE id = ?", manifest.id);
    if (row) this.db.run("UPDATE external_plugins SET source = 'url', updated_at = ? WHERE id = ?", nowIso(), manifest.id);
    return manifest;
  }

  private spawnNpm(args: string[], cwd: string, timeoutMs = 120000): Promise<void> {
    return new Promise((resolveRun, rejectRun) => {
      const comspec = process.env.ComSpec || "cmd.exe";
      const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
      const proc = spawn(comspec, ["/d", "/s", "/c", `"${npmCmd}" ${args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a)).join(" ")}`], {
        cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], windowsVerbatimArguments: true,
      });
      let out = "";
      proc.stdout?.on("data", (d) => { out += d.toString("utf8"); if (out.length > 12000) out = out.slice(-12000); });
      proc.stderr?.on("data", (d) => { out += d.toString("utf8"); if (out.length > 12000) out = out.slice(-12000); });
      const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } rejectRun(new Error("npm install timed out")); }, timeoutMs);
      proc.once("error", (err) => { clearTimeout(timer); rejectRun(err); });
      proc.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolveRun();
        else rejectRun(new Error(`npm exited ${code}: ${out.trim().slice(-600)}`));
      });
    });
  }

  private async installFromNpm(actor: UserPublic, body: Record<string, unknown>): Promise<PluginManifest> {
    const pkgName = asString(body.package, "package", { min: 1, max: 200 });
    if (!/^(@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+(@[a-zA-Z0-9_.^~-]+)?$/.test(pkgName) || pkgName.startsWith("-")) {
      throw new HttpError(400, "INVALID_PACKAGE", "Invalid npm package name");
    }
    this.preparePluginsRoot();
    const bareName = pkgName.startsWith("@") ? pkgName.split("@").slice(0, 2).join("@") : pkgName.split("@")[0];
    const pkgDir = join(this.pluginsRoot, "node_modules", ...bareName.split("/"));
    try {
      await this.spawnNpm(["install", "--prefix", this.pluginsRoot, "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", pkgName], this.pluginsRoot, 120000);
    } catch (e) {
      throw new HttpError(502, "PLUGIN_NPM_INSTALL_FAILED", String((e as Error)?.message || e));
    }
    const pkg = readJson(join(pkgDir, "package.json"));
    if (!pkg) throw new HttpError(502, "PLUGIN_NPM_INVALID", `Installed package not found: ${bareName}`);
    let mainRel = "index.js";
    if (typeof pkg.main === "string" && pkg.main) mainRel = pkg.main;
    else if (pkg.exports && typeof pkg.exports === "object") {
      const dot = pkg.exports["."];
      if (typeof dot === "string") mainRel = dot;
      else if (dot && typeof dot === "object") mainRel = String(dot.import || dot.default || dot.require || mainRel);
    }
    const entryPath = resolve(pkgDir, mainRel);
    this.validateModuleFile(entryPath);
    const reqId = typeof body.id === "string" && body.id.trim() ? body.id : bareName;
    const id = this.assertNewId(reqId);
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : String(pkg.name || id);
    const version = String(pkg.version || "0.0.0");
    const description = typeof body.description === "string" && body.description ? body.description : String(pkg.description || "");
    return await this.installEntry(actor, { id, name, version, description, entryPath, source: "npm", config: isRecord(body.config) ? body.config : {}, enabled: body.enabled !== false });
  }

  async updatePlugin(id: string, body: Record<string, unknown>): Promise<PluginManifest> {
    const builtin = this.catalog.find((c) => c.id === id);
    const external = this.db.get<any>("SELECT * FROM external_plugins WHERE id = ?", id);
    if (!builtin && !external) throw new HttpError(404, "PLUGIN_NOT_FOUND", "Plugin not found");
    if (builtin && builtin.core && body.enabled === false) throw new HttpError(400, "CORE_PLUGIN", "Core plugin cannot be disabled");
    const current = this.list().find((p) => p.id === id)!;
    const nextEnabled = typeof body.enabled === "boolean" ? body.enabled : current.enabled;
    const nextConfig = isRecord(body.config) ? body.config : this.configFor(id);
    let needsReload = current.enabled !== nextEnabled || (isRecord(body.config) && external);
    if (needsReload) {
      if (nextEnabled && !current.enabled) {
        const moduleName = external ? String(external.entry_path) : builtin!.module;
        await this.loader.create({ id, name: moduleName, config: nextConfig } as any);
        if (external) this.externalLoaded.add(id);
      } else if (!nextEnabled && current.enabled) {
        this.loader.remove(id);
        await new Promise((r) => setTimeout(r, 50));
        if (external) this.externalLoaded.delete(id);
      } else if (nextEnabled && isRecord(body.config)) {
        this.loader.remove(id);
        await new Promise((r) => setTimeout(r, 50));
        await this.loader.create({ id, name: String(external!.entry_path), config: nextConfig } as any);
      }
    }
    if (external && isRecord(body.config)) {
      this.db.run("UPDATE external_plugins SET updated_at = ? WHERE id = ?", nowIso(), id);
    }
    this.db.run(
      "INSERT INTO plugins (id, enabled, config_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, config_json = excluded.config_json, updated_at = excluded.updated_at",
      id, nextEnabled ? 1 : 0, JSON.stringify(nextConfig), nowIso(),
    );
    return this.list().find((p) => p.id === id)!;
  }

  async uninstall(id: string): Promise<void> {
    const ext = this.db.get<any>("SELECT * FROM external_plugins WHERE id = ?", id);
    if (!ext) {
      if (this.catalog.some((c) => c.id === id)) throw new HttpError(400, "BUILTIN_PLUGIN", "Built-in plugins cannot be uninstalled");
      throw new HttpError(404, "PLUGIN_NOT_FOUND", "Plugin not found");
    }
    if (this.externalLoaded.has(id)) {
      try { this.loader.remove(id); } catch { /* ignore */ }
      this.externalLoaded.delete(id);
    }
    this.db.transaction(() => {
      this.db.run("DELETE FROM external_plugins WHERE id = ?", id);
      this.db.run("DELETE FROM plugins WHERE id = ?", id);
    });
    const entry = resolve(String(ext.entry_path));
    const installedRoot = resolve(join(this.pluginsRoot, "installed"));
    const nodeModulesRoot = resolve(join(this.pluginsRoot, "node_modules"));
    if (entry.startsWith(installedRoot + sep)) {
      const dir = resolve(installedRoot, id);
      if (dir.startsWith(installedRoot + sep) && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    } else if (entry.startsWith(nodeModulesRoot + sep)) {
      // npm packages are left in node_modules (may be shared); just unregister.
    }
  }
}

export default PluginManagerService;
