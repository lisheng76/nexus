import { Context, Service } from "@deepseek-ai/cordis";
import { DEFAULT_REMOTE_TRANSFER_BYTES, DEFAULT_SEARCH_RESULTS, DEFAULT_TOOL_PRIORITY, MAX_REMOTE_TRANSFER_BYTES, MAX_SEARCH_RESULTS, MIN_REMOTE_TRANSFER_BYTES, defaultSearchSources, normalizeToolPriority, type ScopedSearchSettings, type SearchSourceConfig, type SearchSourceType, type SystemSettings, type UserPreferences, type UserPublic } from "@nexus/contracts";
import { HttpError, asBoolean, asString, isRecord, nowIso, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

declare module "@deepseek-ai/cordis" {
  interface Context {
    settings: SettingsService;
  }
}

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}

export const DEFAULT_SYSTEM_SETTINGS: SystemSettings = {
  siteName: "Nexus",
  registrationEnabled: false,
  registrationRequiresApproval: false,
  defaultLocale: "zh-CN",
  telemetryEnabled: false,
  searchSources: defaultSearchSources(process.env.NEXUS_SEARXNG_URL || ""),
  searchResultCount: DEFAULT_SEARCH_RESULTS,
  webSearchEnabled: true,
};

const SEARCH_TYPES: SearchSourceType[] = ["exa", "searxng", "360", "duckduckgo", "sogou", "quark", "baidu", "bing", "qunar"];
function normalizeSearchSources(value: unknown): SearchSourceConfig[] {
  if (!Array.isArray(value) || value.length > 32) throw new HttpError(400, "VALIDATION_ERROR", "searchSources must be an array of at most 32 sources");
  const ids = new Set<string>();
  return value.map((item, index) => {
    if (!isRecord(item)) throw new HttpError(400, "VALIDATION_ERROR", `searchSources[${index}] must be an object`);
    const id = asString(item.id, `searchSources[${index}].id`, { min: 1, max: 64 });
    if (ids.has(id)) throw new HttpError(400, "VALIDATION_ERROR", `duplicate search source id: ${id}`);
    ids.add(id);
    if (typeof item.type !== "string" || !SEARCH_TYPES.includes(item.type as SearchSourceType)) throw new HttpError(400, "VALIDATION_ERROR", `invalid search source type: ${String(item.type)}`);
    const type = item.type as SearchSourceType;
    const name = asString(item.name, `searchSources[${index}].name`, { min: 1, max: 60 });
    const url = item.url === undefined || item.url === "" ? undefined : asString(item.url, `searchSources[${index}].url`, { min: 1, max: 500 });
    if (url !== undefined) {
      let parsed: URL;
      try { parsed = new URL(url); } catch { throw new HttpError(400, "VALIDATION_ERROR", `invalid search source url: ${url}`); }
      if (!/^https?:$/.test(parsed.protocol)) throw new HttpError(400, "VALIDATION_ERROR", "search source url must use http or https");
    }
    const apiKey = type === "exa" && item.apiKey !== undefined && item.apiKey !== ""
      ? asString(item.apiKey, `searchSources[${index}].apiKey`, { min: 1, max: 500 })
      : undefined;
    if (type !== "exa" && type !== "searxng" && !url) throw new HttpError(400, "VALIDATION_ERROR", `search source ${name} requires url`);
    if (type === "searxng" && item.enabled !== false && !url) throw new HttpError(400, "VALIDATION_ERROR", `SearXNG source ${name} requires url`);
    return { id, type, name, ...(url ? { url } : {}), ...(apiKey ? { apiKey } : {}), enabled: asBoolean(item.enabled, `searchSources[${index}].enabled`) };
  });
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  theme: "system",
  locale: "zh-CN",
  ttsVoice: "zh-CN-XiaoxiaoNeural",
  ttsProvider: "auto",
  promptSuggestionsEnabled: true,
  promptSuggestionsCount: 1,
  searchResultCount: DEFAULT_SEARCH_RESULTS,
  webSearchEnabled: true,
  remoteTransferMaxBytes: DEFAULT_REMOTE_TRANSFER_BYTES,
  toolPriority: [...DEFAULT_TOOL_PRIORITY],
};

export class SettingsService extends Service {
  static inject = ["db", "http", "auth", "audit"] as string[];

  constructor(ctx: Context) {
    super(ctx, "settings");
    const http = ctx.http as HttpServer;
    http.get("/api/v1/settings/public", (rc) => {
      rc.sendJson(200, { settings: this.redactSystemSettings(this.getSystemSettings()) });
    });
    http.get("/api/v1/settings", async (rc) => {
      const user = await (ctx.auth as AuthLike).requireUser(rc);
      rc.sendJson(200, {
        system: this.redactSystemSettings(this.getSystemSettings()),
        preferences: this.getPreferences(user.id),
        search: this.getScopedSearch(user),
        user,
      });
    });
    http.put("/api/v1/admin/settings", async (rc) => {
      const actor = await (ctx.auth as AuthLike).requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const settings = this.updateSystemSettings(body, actor);
      this.audit?.log(actor, "settings.system.update", "system_settings", "global", { fields: Object.keys(body) });
      rc.sendJson(200, { settings: this.redactSystemSettings(settings) });
    });
    http.put("/api/v1/settings/preferences", async (rc) => {
      const user = await (ctx.auth as AuthLike).requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const searchKeys = ["searchSources", "searchResultCount", "webSearchEnabled"] as const;
      const hasSearch = searchKeys.some((key) => body[key] !== undefined);
      if (hasSearch && (user.role === "superadmin" || user.role === "admin")) {
        const patch: Record<string, unknown> = {};
        for (const key of searchKeys) if (body[key] !== undefined) patch[key] = body[key];
        this.updateScopedSearch(user, patch);
      }
      const remaining: Record<string, unknown> = { ...body };
      if (hasSearch && (user.role === "superadmin" || user.role === "admin")) {
        for (const key of searchKeys) delete remaining[key];
      }
      const preferences = this.updatePreferences(user.id, remaining);
      rc.sendJson(200, { preferences, search: this.getScopedSearch(user) });
    });
    http.put("/api/v1/settings/search", async (rc) => {
      const user = await (ctx.auth as AuthLike).requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const search = this.updateScopedSearch(user, body);
      this.audit?.log(user, "settings.search.update", "search_settings", search.scope, { fields: Object.keys(body) });
      rc.sendJson(200, { search, preferences: this.getPreferences(user.id) });
    });
    try {
      if (this.readSetting("searchPropagationVersion") !== 1) {
        const globalAt = this.readSetting("searchDefaultsUpdatedAt");
        if (typeof globalAt === "string" && globalAt) {
          for (const key of ["searchSources", "searchResultCount", "webSearchEnabled"]) {
            this.db.run("DELETE FROM user_preferences WHERE key = ? AND updated_at < ?", key, globalAt);
          }
        }
        this.setSettingValue("searchPropagationVersion", 1);
      }
    } catch { /* best-effort legacy cleanup */ }
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }

  getSystemSettings(): SystemSettings {
    const out: SystemSettings = { ...DEFAULT_SYSTEM_SETTINGS };
    const rows = this.db.all<any>("SELECT key, value FROM settings");
    for (const row of rows) {
      const key = String(row.key) as keyof SystemSettings;
      if (!(key in out)) continue;
      try {
        (out as any)[key] = JSON.parse(row.value);
      } catch {
        /* ignore invalid stored value */
      }
    }
    return out;
  }

  updateSystemSettings(patch: Record<string, unknown>, _actor: UserPublic): SystemSettings {
    const current = this.getSystemSettings();
    const next: SystemSettings = { ...current };
    if (patch.siteName !== undefined) next.siteName = asString(patch.siteName, "siteName", { min: 1, max: 60 });
    if (patch.registrationEnabled !== undefined) next.registrationEnabled = asBoolean(patch.registrationEnabled, "registrationEnabled");
    if (patch.registrationRequiresApproval !== undefined) next.registrationRequiresApproval = asBoolean(patch.registrationRequiresApproval, "registrationRequiresApproval");
    if (patch.defaultLocale !== undefined) next.defaultLocale = asString(patch.defaultLocale, "defaultLocale", { min: 2, max: 20 });
    if (patch.telemetryEnabled !== undefined) next.telemetryEnabled = asBoolean(patch.telemetryEnabled, "telemetryEnabled");
    if (patch.searchSources !== undefined) {
      const raw = patch.searchSources;
      next.searchSources = this.preserveSearchKeys(raw, normalizeSearchSources(raw), current.searchSources);
    }
    if (patch.searchResultCount !== undefined) {
      const n = patch.searchResultCount;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_SEARCH_RESULTS) throw new HttpError(400, 'VALIDATION_ERROR', `searchResultCount must be an integer between 1 and ${MAX_SEARCH_RESULTS}`);
      next.searchResultCount = n;
    }
    if (patch.webSearchEnabled !== undefined) next.webSearchEnabled = asBoolean(patch.webSearchEnabled, "webSearchEnabled");
    const now = nowIso();
    for (const key of Object.keys(next) as (keyof SystemSettings)[]) {
      if (patch[key] === undefined && current[key] === next[key]) continue;
      this.db.run(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        key, JSON.stringify(next[key]), now,
      );
    }
    if (patch.searchSources !== undefined || patch.searchResultCount !== undefined || patch.webSearchEnabled !== undefined) {
      this.setSettingValue("searchDefaultsUpdatedAt", now);
      this.notifyFederationSearchDefaults();
    }
    return next;
  }

  private readSetting(key: string): unknown {
    try {
      const row = this.db.get<any>("SELECT value FROM settings WHERE key = ?", key);
      return row ? JSON.parse(row.value) : undefined;
    } catch { return undefined; }
  }
  private setSettingValue(key: string, value: unknown): void {
    this.db.run(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      key, JSON.stringify(value), nowIso(),
    );
  }
  private deleteSettingValue(key: string): void {
    this.db.run("DELETE FROM settings WHERE key = ?", key);
  }
  private hasSetting(key: string): boolean {
    try { return !!this.db.get<any>("SELECT 1 AS ok FROM settings WHERE key = ?", key); } catch { return false; }
  }
  private getDeviceSearchOverrides(): { sources?: SearchSourceConfig[]; resultCount?: number; webSearchEnabled?: boolean } {
    const out: { sources?: SearchSourceConfig[]; resultCount?: number; webSearchEnabled?: boolean } = {};
    const rawSources = this.readSetting("deviceSearchSources");
    if (rawSources !== undefined) {
      try { out.sources = normalizeSearchSources(rawSources); } catch { /* ignore invalid */ }
    }
    const count = this.readSetting("deviceSearchResultCount");
    if (typeof count === "number" && Number.isInteger(count) && count >= 1 && count <= MAX_SEARCH_RESULTS) out.resultCount = count;
    const enabled = this.readSetting("deviceWebSearchEnabled");
    if (typeof enabled === "boolean") out.webSearchEnabled = enabled;
    return out;
  }
  private getPersonalSearchOverrides(userId: string): { sources?: SearchSourceConfig[]; resultCount?: number; webSearchEnabled?: boolean } {
    const out: { sources?: SearchSourceConfig[]; resultCount?: number; webSearchEnabled?: boolean } = {};
    try {
      const rows = this.db.all<any>("SELECT key, value FROM user_preferences WHERE user_id = ? AND key IN ('searchSources','searchResultCount','webSearchEnabled')", userId);
      for (const row of rows) {
        try {
          const value = JSON.parse(row.value);
          if (row.key === "searchSources" && Array.isArray(value)) out.sources = normalizeSearchSources(value);
          else if (row.key === "searchResultCount" && typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_SEARCH_RESULTS) out.resultCount = value;
          else if (row.key === "webSearchEnabled" && typeof value === "boolean") out.webSearchEnabled = value;
        } catch { /* ignore invalid */ }
      }
    } catch { /* ignore */ }
    return out;
  }
  private hasGlobalSearchOverride(): boolean {
    return this.hasSetting("searchSources") || this.hasSetting("searchResultCount") || this.hasSetting("webSearchEnabled");
  }
  private redactSearchSources(sources: SearchSourceConfig[]): SearchSourceConfig[] {
    return sources.map(({ apiKey, ...rest }) => {
      const { hasApiKey: _previous, ...clean } = rest;
      return apiKey ? { ...clean, hasApiKey: true } : clean;
    });
  }
  private redactSystemSettings(settings: SystemSettings): SystemSettings {
    return { ...settings, searchSources: this.redactSearchSources(settings.searchSources) };
  }
  private preserveSearchKeys(raw: unknown, normalized: SearchSourceConfig[], existing: SearchSourceConfig[]): SearchSourceConfig[] {
    const rawList = Array.isArray(raw) ? raw : [];
    return normalized.map((source, index) => {
      if (source.type !== "exa" || source.apiKey) return source;
      const item = rawList[index];
      if (isRecord(item) && Object.prototype.hasOwnProperty.call(item, "apiKey")) return source;
      const match = existing.find((candidate) => candidate.id === source.id && candidate.type === "exa" && candidate.apiKey);
      return match?.apiKey ? { ...source, apiKey: match.apiKey } : source;
    });
  }
  private effectiveRawSearchSources(role: string, userId: string): SearchSourceConfig[] {
    const systemSources = this.getSystemSettings().searchSources;
    const deviceSources = this.getDeviceSearchOverrides().sources;
    if (role === "superadmin") return systemSources;
    if (role === "admin") return deviceSources ?? systemSources;
    const personalSources = this.getPersonalSearchOverrides(userId).sources;
    return personalSources ?? deviceSources ?? systemSources;
  }
  private clearLowerSearchOverrides(level: "global" | "device", field: "sources" | "count" | "enabled"): void {
    const prefKey = field === "sources" ? "searchSources" : field === "count" ? "searchResultCount" : "webSearchEnabled";
    if (level === "global") {
      const settingKey = field === "sources" ? "deviceSearchSources" : field === "count" ? "deviceSearchResultCount" : "deviceWebSearchEnabled";
      this.deleteSettingValue(settingKey);
    }
    this.db.run("DELETE FROM user_preferences WHERE key = ?", prefKey);
  }
  private searchFieldsChanged(role: string, userId: string, next: { sources?: SearchSourceConfig[] | null; resultCount?: number | null; webSearchEnabled?: boolean | null }): { sources: boolean; count: boolean; enabled: boolean } {
    const system = this.getSystemSettings();
    const device = this.getDeviceSearchOverrides();
    const personal = role === "user" ? this.getPersonalSearchOverrides(userId) : {};
    const base = role === "superadmin"
      ? { sources: system.searchSources, count: system.searchResultCount, enabled: system.webSearchEnabled }
      : role === "admin"
        ? { sources: device.sources ?? system.searchSources, count: device.resultCount ?? system.searchResultCount, enabled: device.webSearchEnabled ?? system.webSearchEnabled }
        : {
          sources: (personal as any).sources ?? device.sources ?? system.searchSources,
          count: (personal as any).resultCount ?? device.resultCount ?? system.searchResultCount,
          enabled: (personal as any).webSearchEnabled ?? device.webSearchEnabled ?? system.webSearchEnabled,
        };
    const parent = role === "superadmin"
      ? { sources: DEFAULT_SYSTEM_SETTINGS.searchSources, count: DEFAULT_SYSTEM_SETTINGS.searchResultCount, enabled: DEFAULT_SYSTEM_SETTINGS.webSearchEnabled }
      : role === "admin"
        ? { sources: system.searchSources, count: system.searchResultCount, enabled: system.webSearchEnabled }
        : { sources: device.sources ?? system.searchSources, count: device.resultCount ?? system.searchResultCount, enabled: device.webSearchEnabled ?? system.webSearchEnabled };
    const targetSources = next.sources === undefined ? base.sources : next.sources === null ? parent.sources : next.sources;
    const targetCount = next.resultCount === undefined ? base.count : next.resultCount === null ? parent.count : next.resultCount;
    const targetEnabled = next.webSearchEnabled === undefined ? base.enabled : next.webSearchEnabled === null ? parent.enabled : next.webSearchEnabled;
    return {
      sources: JSON.stringify(normalizeSearchSources(targetSources)) !== JSON.stringify(normalizeSearchSources(base.sources)),
      count: targetCount !== base.count,
      enabled: targetEnabled !== base.enabled,
    };
  }
  getScopedSearch(user: Pick<UserPublic, "id" | "role">): ScopedSearchSettings {
    const system = this.getSystemSettings();
    const device = this.getDeviceSearchOverrides();
    const deviceSources = device.sources ?? system.searchSources;
    const deviceCount = device.resultCount ?? system.searchResultCount;
    const deviceEnabled = device.webSearchEnabled ?? system.webSearchEnabled;
    if (user.role === "superadmin") {
      return {
        scope: "global",
        sources: this.redactSearchSources(system.searchSources),
        resultCount: system.searchResultCount,
        webSearchEnabled: system.webSearchEnabled,
        custom: this.hasGlobalSearchOverride(),
        fieldSources: { sources: "global", resultCount: "global", webSearchEnabled: "global" },
      };
    }
    if (user.role === "admin") {
      return {
        scope: "device",
        sources: this.redactSearchSources(deviceSources),
        resultCount: deviceCount,
        webSearchEnabled: deviceEnabled,
        custom: Object.keys(device).length > 0,
        fieldSources: {
          sources: device.sources !== undefined ? "device" : "global",
          resultCount: device.resultCount !== undefined ? "device" : "global",
          webSearchEnabled: device.webSearchEnabled !== undefined ? "device" : "global",
        },
      };
    }
    const personal = this.getPersonalSearchOverrides(user.id);
    return {
      scope: "user",
      sources: this.redactSearchSources(personal.sources ?? deviceSources),
      resultCount: personal.resultCount ?? deviceCount,
      webSearchEnabled: personal.webSearchEnabled ?? deviceEnabled,
      custom: Object.keys(personal).length > 0,
      fieldSources: {
        sources: personal.sources !== undefined ? "user" : device.sources !== undefined ? "device" : "global",
        resultCount: personal.resultCount !== undefined ? "user" : device.resultCount !== undefined ? "device" : "global",
        webSearchEnabled: personal.webSearchEnabled !== undefined ? "user" : device.webSearchEnabled !== undefined ? "device" : "global",
      },
    };
  }
  updateScopedSearch(user: Pick<UserPublic, "id" | "role">, patch: Record<string, unknown>): ScopedSearchSettings {
    let sources: SearchSourceConfig[] | null | undefined;
    let resultCount: number | null | undefined;
    let webSearchEnabled: boolean | null | undefined;
    if (patch.searchSources !== undefined) {
      if (patch.searchSources === null) sources = null;
      else {
        const raw = patch.searchSources;
        const normalized = normalizeSearchSources(raw);
        sources = this.preserveSearchKeys(raw, normalized, this.effectiveRawSearchSources(user.role, user.id));
      }
    }
    if (patch.searchResultCount === null) resultCount = null;
    else if (patch.searchResultCount !== undefined) {
      const n = patch.searchResultCount;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_SEARCH_RESULTS) throw new HttpError(400, 'VALIDATION_ERROR', `searchResultCount must be an integer between 1 and ${MAX_SEARCH_RESULTS}`);
      resultCount = n;
    }
    if (patch.webSearchEnabled === null) webSearchEnabled = null;
    else if (patch.webSearchEnabled !== undefined) webSearchEnabled = asBoolean(patch.webSearchEnabled, "webSearchEnabled");
    const changed = this.searchFieldsChanged(user.role, user.id, { sources, resultCount, webSearchEnabled });
    if (user.role === "superadmin") {
      if (sources !== undefined) { if (sources === null) this.deleteSettingValue("searchSources"); else this.setSettingValue("searchSources", sources); }
      if (resultCount !== undefined) { if (resultCount === null) this.deleteSettingValue("searchResultCount"); else this.setSettingValue("searchResultCount", resultCount); }
      if (webSearchEnabled !== undefined) { if (webSearchEnabled === null) this.deleteSettingValue("webSearchEnabled"); else this.setSettingValue("webSearchEnabled", webSearchEnabled); }
      if (sources !== undefined || resultCount !== undefined || webSearchEnabled !== undefined) {
        if (changed.sources) this.clearLowerSearchOverrides("global", "sources");
        if (changed.count) this.clearLowerSearchOverrides("global", "count");
        if (changed.enabled) this.clearLowerSearchOverrides("global", "enabled");
        this.setSettingValue("searchDefaultsUpdatedAt", nowIso());
        this.notifyFederationSearchDefaults();
      }
    } else if (user.role === "admin") {
      if (sources !== undefined) { if (sources === null) this.deleteSettingValue("deviceSearchSources"); else this.setSettingValue("deviceSearchSources", sources); }
      if (resultCount !== undefined) { if (resultCount === null) this.deleteSettingValue("deviceSearchResultCount"); else this.setSettingValue("deviceSearchResultCount", resultCount); }
      if (webSearchEnabled !== undefined) { if (webSearchEnabled === null) this.deleteSettingValue("deviceWebSearchEnabled"); else this.setSettingValue("deviceWebSearchEnabled", webSearchEnabled); }
      if (changed.sources) this.clearLowerSearchOverrides("device", "sources");
      if (changed.count) this.clearLowerSearchOverrides("device", "count");
      if (changed.enabled) this.clearLowerSearchOverrides("device", "enabled");
    } else {
      const now = nowIso();
      const write = (key: "searchSources" | "searchResultCount" | "webSearchEnabled", value: unknown) => {
        this.db.run(
          "INSERT INTO user_preferences (user_id, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
          user.id, key, JSON.stringify(value), now,
        );
      };
      const clear = (key: "searchSources" | "searchResultCount" | "webSearchEnabled") => {
        this.db.run("DELETE FROM user_preferences WHERE user_id = ? AND key = ?", user.id, key);
      };
      if (sources === null) clear("searchSources");
      else if (sources !== undefined) write("searchSources", sources);
      if (resultCount === null) clear("searchResultCount");
      else if (resultCount !== undefined) write("searchResultCount", resultCount);
      if (webSearchEnabled === null) clear("webSearchEnabled");
      else if (webSearchEnabled !== undefined) write("webSearchEnabled", webSearchEnabled);
    }
    return this.getScopedSearch(user);
  }
  getGlobalSearchDefaults(): { sources: SearchSourceConfig[]; resultCount: number; webSearchEnabled: boolean; updatedAt: string } {
    const system = this.getSystemSettings();
    const rawUpdatedAt = this.readSetting("searchDefaultsUpdatedAt");
    return {
      sources: system.searchSources,
      resultCount: system.searchResultCount,
      webSearchEnabled: system.webSearchEnabled,
      updatedAt: typeof rawUpdatedAt === "string" ? rawUpdatedAt : "",
    };
  }
  applyGlobalSearchDefaults(payload: unknown): boolean {
    if (!isRecord(payload) || typeof payload.updatedAt !== "string" || !payload.updatedAt) return false;
    if (payload.updatedAt <= this.getGlobalSearchDefaults().updatedAt) return false;
    try {
      const sources = normalizeSearchSources(payload.sources);
      const resultCount = payload.resultCount;
      if (typeof resultCount !== "number" || !Number.isInteger(resultCount) || resultCount < 1 || resultCount > MAX_SEARCH_RESULTS) return false;
      const webSearchEnabled = asBoolean(payload.webSearchEnabled, "webSearchEnabled");
      const current = this.getSystemSettings();
      const changed = {
        sources: JSON.stringify(normalizeSearchSources(current.searchSources)) !== JSON.stringify(sources),
        count: current.searchResultCount !== resultCount,
        enabled: current.webSearchEnabled !== webSearchEnabled,
      };
      this.setSettingValue("searchSources", sources);
      this.setSettingValue("searchResultCount", resultCount);
      this.setSettingValue("webSearchEnabled", webSearchEnabled);
      this.setSettingValue("searchDefaultsUpdatedAt", payload.updatedAt);
      if (changed.sources) this.clearLowerSearchOverrides("global", "sources");
      if (changed.count) this.clearLowerSearchOverrides("global", "count");
      if (changed.enabled) this.clearLowerSearchOverrides("global", "enabled");
      return true;
    } catch { return false; }
  }
  private notifyFederationSearchDefaults(): void {
    try {
      const fed = (this.ctx as any).get?.("federation");
      if (fed && typeof fed.syncDevicesNow === "function") void fed.syncDevicesNow();
    } catch { /* ignore */ }
  }

  getPreferences(userId: string): UserPreferences {
    const out: UserPreferences = { ...DEFAULT_USER_PREFERENCES };
    const rows = this.db.all<any>("SELECT key, value FROM user_preferences WHERE user_id = ?", userId);
    for (const row of rows) {
      const key = String(row.key);
      if (key === "searchSources") {
        try {
          const parsed = JSON.parse(row.value);
          if (Array.isArray(parsed)) out.searchSources = this.redactSearchSources(normalizeSearchSources(parsed));
        } catch { /* ignore */ }
        continue;
      }
      if (key === "remoteTransferMaxBytes") {
        try {
          const parsed = JSON.parse(row.value);
          if (Number.isSafeInteger(parsed) && parsed >= MIN_REMOTE_TRANSFER_BYTES && parsed <= MAX_REMOTE_TRANSFER_BYTES) out.remoteTransferMaxBytes = parsed;
        } catch { /* ignore */ }
        continue;
      }
      if (key === "toolPriority") {
        try {
          const parsed = normalizeToolPriority(JSON.parse(row.value));
          if (parsed) out.toolPriority = parsed;
        } catch { /* ignore */ }
        continue;
      }
      const typed = key as keyof UserPreferences;
      if (!(typed in out)) continue;
      try {
        (out as any)[typed] = JSON.parse(row.value);
      } catch {
        /* ignore */
      }
    }
    return out;
  }

  updatePreferences(userId: string, patch: Record<string, unknown>): UserPreferences {
    const next = this.getPreferences(userId);
    if (patch.theme !== undefined) {
      if (patch.theme !== "system" && patch.theme !== "light" && patch.theme !== "dark") {
        throw new HttpError(400, "VALIDATION_ERROR", "theme must be system, light or dark");
      }
      next.theme = patch.theme;
    }
    if (patch.locale !== undefined) next.locale = asString(patch.locale, "locale", { min: 2, max: 20 });
    if (patch.ttsVoice !== undefined) next.ttsVoice = asString(patch.ttsVoice, "ttsVoice", { min: 1, max: 120 });
    if (patch.ttsProvider !== undefined) next.ttsProvider = asString(patch.ttsProvider, "ttsProvider", { min: 1, max: 60 });
    if (patch.promptSuggestionsEnabled !== undefined) next.promptSuggestionsEnabled = asBoolean(patch.promptSuggestionsEnabled, "promptSuggestionsEnabled");
    if (patch.promptSuggestionsCount !== undefined) {
      const n = typeof patch.promptSuggestionsCount === "number" ? patch.promptSuggestionsCount : Number(patch.promptSuggestionsCount);
      if (!Number.isInteger(n) || n < 1 || n > 5) throw new HttpError(400, "VALIDATION_ERROR", "promptSuggestionsCount must be an integer between 1 and 5");
      next.promptSuggestionsCount = n;
    }
    if (patch.searchResultCount !== undefined) {
      const n = patch.searchResultCount;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_SEARCH_RESULTS) throw new HttpError(400, 'VALIDATION_ERROR', `searchResultCount must be an integer between 1 and ${MAX_SEARCH_RESULTS}`);
      next.searchResultCount = n;
    }
    if (patch.webSearchEnabled !== undefined) {
      next.webSearchEnabled = asBoolean(patch.webSearchEnabled, "webSearchEnabled");
    }
    if (patch.remoteTransferMaxBytes !== undefined) {
      const n = patch.remoteTransferMaxBytes;
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < MIN_REMOTE_TRANSFER_BYTES || n > MAX_REMOTE_TRANSFER_BYTES) throw new HttpError(400, 'VALIDATION_ERROR', `remoteTransferMaxBytes must be an integer between ${MIN_REMOTE_TRANSFER_BYTES} and ${MAX_REMOTE_TRANSFER_BYTES}`);
      next.remoteTransferMaxBytes = n;
    }
    if (patch.toolPriority !== undefined) {
      const priority = normalizeToolPriority(patch.toolPriority);
      if (!priority) throw new HttpError(400, 'VALIDATION_ERROR', 'toolPriority must contain builtin, skill and mcp exactly once');
      next.toolPriority = priority;
    }
    let searchSources: SearchSourceConfig[] | undefined;
    if (patch.searchSources !== undefined) {
      if (patch.searchSources === null) {
        this.db.run("DELETE FROM user_preferences WHERE user_id = ? AND key = ?", userId, "searchSources");
        delete next.searchSources;
      } else {
        const raw = patch.searchSources;
        let role = "";
        try { role = String(this.db.get<any>("SELECT role FROM users WHERE id = ?", userId)?.role || ""); } catch { /* use defaults */ }
        searchSources = this.preserveSearchKeys(raw, normalizeSearchSources(raw), this.effectiveRawSearchSources(role, userId));
        next.searchSources = this.redactSearchSources(searchSources);
      }
    }
    const now = nowIso();
    for (const key of ["theme", "locale", "ttsVoice", "ttsProvider", "promptSuggestionsEnabled", "promptSuggestionsCount", "searchResultCount", "webSearchEnabled", "remoteTransferMaxBytes", "toolPriority"] as (keyof UserPreferences)[]) {
      if (patch[key] === undefined) continue;
      this.db.run(
        "INSERT INTO user_preferences (user_id, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        userId, key, JSON.stringify(next[key]), now,
      );
    }
    if (searchSources) {
      this.db.run(
        "INSERT INTO user_preferences (user_id, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        userId, "searchSources", JSON.stringify(searchSources), now,
      );
    }
    return next;
  }
}

export default SettingsService;
