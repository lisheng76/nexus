import { randomBytes, randomUUID, createHash, timingSafeEqual } from "node:crypto";
import type { ApiErrorBody, UserPublic, Role } from "@nexus/contracts";

export const NEXUS_VERSION = "1.10.7";

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function errorBody(code: string, message: string, details?: unknown): ApiErrorBody {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(prefix = ""): string {
  return prefix ? `${prefix}_${randomUUID().replace(/-/g, "")}` : randomUUID();
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

export function sanitizeUser(row: any): UserPublic {
  return {
    id: String(row.id),
    username: String(row.username),
    displayName: String(row.display_name ?? row.username),
    role: row.role as Role,
    canRunCommands: row.can_run_commands === 1 || row.can_run_commands === true || row.canRunCommands === true,
    status: row.status,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastLoginAt: row.last_login_at ?? null,
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function asString(value: unknown, field: string, opts: { min?: number; max?: number; pattern?: RegExp } = {}): string {
  if (typeof value !== "string") throw new HttpError(400, "VALIDATION_ERROR", `${field} must be a string`);
  const s = value.trim();
  if (opts.min !== undefined && s.length < opts.min) throw new HttpError(400, "VALIDATION_ERROR", `${field} must be at least ${opts.min} characters`);
  if (opts.max !== undefined && s.length > opts.max) throw new HttpError(400, "VALIDATION_ERROR", `${field} must be at most ${opts.max} characters`);
  if (opts.pattern && !opts.pattern.test(s)) throw new HttpError(400, "VALIDATION_ERROR", `${field} has an invalid format`);
  return s;
}

export function asBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new HttpError(400, "VALIDATION_ERROR", `${field} must be a boolean`);
  return value;
}

export * from "./http";
export * from "./tls";
export * from "./ws";
export * from "./secrets";
