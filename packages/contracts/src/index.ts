export type Role = "superadmin" | "admin" | "user";
export type UserStatus = "active" | "disabled";
export type ResourceScope = "system" | "user";
export type AccessScope = "system" | "admin" | "user";
export type AgentKind = "local" | "remote";

export interface UserPublic {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  canRunCommands?: boolean;
  status: UserStatus;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string | null;
}

export interface UserWithGrants extends UserPublic {
  agentIds: string[];
}

export interface SessionInfo {
  id: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
  ip?: string | null;
  userAgent?: string | null;
}

export interface ApiTokenPublic {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt?: string | null;
  expiresAt?: string | null;
}

export interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  kind: AgentKind;
  scope: ResourceScope;
  ownerUserId: string | null;
  enabled: boolean;
  config: Record<string, unknown>;
  /** Per-user display alias resolved by user-scoped endpoints (e.g. GET /api/v1/agents). */
  alias?: string;
  deviceId?: string;
  deviceName?: string;
  remoteAgentId?: string;
  createdAt: string;
  updatedAt: string;
}

export type SearchSourceType = "exa" | "searxng" | "360" | "duckduckgo" | "sogou" | "quark" | "baidu" | "bing" | "qunar";
export interface SearchSourceConfig {
  id: string;
  type: SearchSourceType;
  name: string;
  url?: string;
  /** Optional Exa API key (exa source only; write-only, never returned by the API). */
  apiKey?: string;
  /** Output-only hint that an Exa API key is stored; never persisted. */
  hasApiKey?: boolean;
  enabled: boolean;
}
export function defaultSearchSources(searxngUrl = ""): SearchSourceConfig[] {
  return [
    { id: "exa", type: "exa", name: "Exa", enabled: true },
    { id: "searxng", type: "searxng", name: "SearXNG", url: searxngUrl, enabled: Boolean(searxngUrl) },
    { id: "qunar", type: "qunar", name: "去哪儿", url: "https://touch.piao.qunar.com/touch/list.htm?keyword=", enabled: true },
    { id: "360", type: "360", name: "360 搜索", url: "https://m.so.com/s?q=", enabled: true },
    { id: "duckduckgo", type: "duckduckgo", name: "DuckDuckGo", url: "https://lite.duckduckgo.com/lite/?q=", enabled: true },
    { id: "sogou", type: "sogou", name: "搜狗", url: "https://m.sogou.com/web/searchList.jsp?keyword=", enabled: true },
    { id: "quark", type: "quark", name: "夸克", url: "https://quark.sm.cn/s?q=", enabled: true },
    { id: "baidu", type: "baidu", name: "百度", url: "https://www.baidu.com/s?wd=", enabled: true },
    { id: "bing", type: "bing", name: "必应", url: "https://cn.bing.com/search?q=", enabled: true },
  ];
}

export interface SystemSettings {
  siteName: string;
  registrationEnabled: boolean;
  registrationRequiresApproval: boolean;
  defaultLocale: string;
  telemetryEnabled: boolean;
  searchSources: SearchSourceConfig[];
  searchResultCount: number;
  webSearchEnabled: boolean;
}
export type SearchSettingsScope = "global" | "device" | "user";
export interface ScopedSearchSettings {
  scope: SearchSettingsScope;
  sources: SearchSourceConfig[];
  resultCount: number;
  webSearchEnabled: boolean;
  custom: boolean;
  /** Effective source layer for each displayed setting. */
  fieldSources?: {
    sources: SearchSettingsScope;
    resultCount: SearchSettingsScope;
    webSearchEnabled: SearchSettingsScope;
  };
}

export const DEFAULT_SEARCH_RESULTS = 20;
export const MAX_SEARCH_RESULTS = 50;
export const DEFAULT_REMOTE_TRANSFER_BYTES = 1024 * 1024 * 1024;
export const MIN_REMOTE_TRANSFER_BYTES = 1024 * 1024;
export const MAX_REMOTE_TRANSFER_BYTES = 4 * 1024 * 1024 * 1024;
export function formatSizeLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    const value = bytes / (1024 * 1024 * 1024);
    return `${Number.isInteger(value) ? value : Number(value.toFixed(2))} GB`;
  }
  if (bytes >= 1024 * 1024) {
    const value = bytes / (1024 * 1024);
    return `${Number.isInteger(value) ? value : Number(value.toFixed(2))} MB`;
  }
  return `${bytes} B`;
}
export interface UserPreferences {
  theme: "system" | "light" | "dark";
  locale: string;
  ttsVoice: string;
  ttsProvider: string;
  promptSuggestionsEnabled: boolean;
  promptSuggestionsCount: number;
  searchResultCount: number;
  webSearchEnabled: boolean;
  remoteTransferMaxBytes: number;
  toolPriority: ToolPriorityCategory[];
  searchSources?: SearchSourceConfig[];
}
export type ToolPriorityCategory = "builtin" | "skill" | "mcp";
export const DEFAULT_TOOL_PRIORITY: ToolPriorityCategory[] = ["builtin", "skill", "mcp"];
export function normalizeToolPriority(value: unknown): ToolPriorityCategory[] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const valid: ToolPriorityCategory[] = ["builtin", "skill", "mcp"];
  const seen = new Set<string>();
  const out: ToolPriorityCategory[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !valid.includes(item as ToolPriorityCategory) || seen.has(item)) return null;
    seen.add(item);
    out.push(item as ToolPriorityCategory);
  }
  return out;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  kind: "core" | "builtin" | "external";
  scope?: AccessScope;
  requires: string[];
  enabled: boolean;
  configurable: boolean;
}

export interface AuditLogEntry {
  id: number;
  actorUserId: string | null;
  actorUsername?: string | null;
  action: string;
  targetType: string;
  targetId: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface HealthResponse {
  ok: true;
  name: "nexus";
  version: string;
  time: string;
}
