import { Context, Service } from "@deepseek-ai/cordis";
import type { SystemSettings, UserPreferences, UserPublic } from "@nexus/contracts";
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
};

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  theme: "system",
  locale: "zh-CN",
  ttsVoice: "zh-CN-XiaoxiaoNeural",
  ttsProvider: "edge-tts",
  promptSuggestionsEnabled: true,
  promptSuggestionsCount: 1,
};

export class SettingsService extends Service {
  static inject = ["db", "http", "auth", "audit"] as string[];

  constructor(ctx: Context) {
    super(ctx, "settings");
    const http = ctx.http as HttpServer;
    http.get("/api/v1/settings/public", (rc) => {
      rc.sendJson(200, { settings: this.getSystemSettings() });
    });
    http.get("/api/v1/settings", async (rc) => {
      const user = await (ctx.auth as AuthLike).requireUser(rc);
      rc.sendJson(200, {
        system: this.getSystemSettings(),
        preferences: this.getPreferences(user.id),
        user,
      });
    });
    http.put("/api/v1/admin/settings", async (rc) => {
      const actor = await (ctx.auth as AuthLike).requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const settings = this.updateSystemSettings(body, actor);
      this.audit?.log(actor, "settings.system.update", "system_settings", "global", { fields: Object.keys(body) });
      rc.sendJson(200, { settings });
    });
    http.put("/api/v1/settings/preferences", async (rc) => {
      const user = await (ctx.auth as AuthLike).requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const preferences = this.updatePreferences(user.id, body);
      rc.sendJson(200, { preferences });
    });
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
    const now = nowIso();
    for (const key of Object.keys(next) as (keyof SystemSettings)[]) {
      if (patch[key] === undefined && current[key] === next[key]) continue;
      this.db.run(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        key, JSON.stringify(next[key]), now,
      );
    }
    return next;
  }

  getPreferences(userId: string): UserPreferences {
    const out: UserPreferences = { ...DEFAULT_USER_PREFERENCES };
    const rows = this.db.all<any>("SELECT key, value FROM user_preferences WHERE user_id = ?", userId);
    for (const row of rows) {
      const key = String(row.key) as keyof UserPreferences;
      if (!(key in out)) continue;
      try {
        (out as any)[key] = JSON.parse(row.value);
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
    const now = nowIso();
    for (const key of ["theme", "locale", "ttsVoice", "ttsProvider", "promptSuggestionsEnabled", "promptSuggestionsCount"] as (keyof UserPreferences)[]) {
      if (patch[key] === undefined) continue;
      this.db.run(
        "INSERT INTO user_preferences (user_id, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        userId, key, JSON.stringify(next[key]), now,
      );
    }
    return next;
  }
}

export default SettingsService;
