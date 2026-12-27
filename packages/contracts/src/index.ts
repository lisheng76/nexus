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

export interface SystemSettings {
  siteName: string;
  registrationEnabled: boolean;
  registrationRequiresApproval: boolean;
  defaultLocale: string;
  telemetryEnabled: boolean;
}

export interface UserPreferences {
  theme: "system" | "light" | "dark";
  locale: string;
  ttsVoice: string;
  ttsProvider: string;
  promptSuggestionsEnabled: boolean;
  promptSuggestionsCount: number;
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
