import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { homedir } from "node:os";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { deflateRawSync } from "node:zlib";
import { Context, Service } from "@deepseek-ai/cordis";
import { DEFAULT_REMOTE_TRANSFER_BYTES, MAX_REMOTE_TRANSFER_BYTES, MIN_REMOTE_TRANSFER_BYTES, formatSizeLimit, type UserPublic } from "@nexus/contracts";
import { HttpError, asString, isRecord, newId, nowIso, randomToken, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";
import { previewFile, WebPreviews } from "./web-preview";
import {saveStream,workspaceImport} from '../../skills/src/packages';
import { fileError, transfer, transferStep, writableDirectory, type Endpoint } from "./transfer";

declare module "@deepseek-ai/cordis" {
  interface Context {
    files: FilesService;
  }
}

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
  requireManager(rc: RouteContext): Promise<UserPublic>;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
const MAX_SKILL_UPLOAD_BYTES = 1024 * 1024 * 1024;
const MAX_ZIP_BYTES = 200 * 1024 * 1024;
const MAX_REMOTE_ARCHIVE_BYTES = 32 * 1024 * 1024;
const SNAPSHOT_SKIP_DIRS = new Set([".git", "node_modules", ".nexus", ".codebuddy", "__pycache__", ".venv", "venv"]);
const ENV_DIR_RE = /^\.?venv([-_.].*)?$/i;
const IS_WINDOWS = process.platform === "win32";

let CRC32_TABLE: Uint32Array | null = null;
function crc32Update(crc: number, buf: Buffer): number {
  if (!CRC32_TABLE) {
    CRC32_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      CRC32_TABLE[i] = c >>> 0;
    }
  }
  let c = crc;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c;
}
function crc32(buf: Buffer): number {
  return (crc32Update(0xffffffff, buf) ^ 0xffffffff) >>> 0;
}

export function createZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
  const dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = entry.name.replace(/\\/g, "/");
    const nameBuf = Buffer.from(name, "utf8");
    const data = entry.data;
    const crc = crc32(data);
    let method = 8;
    let comp: Buffer = deflateRawSync(data);
    if (comp.length >= data.length) { method = 0; comp = data; }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const centralSize = centralParts.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

async function collectDirZipEntries(dirAbs: string, rootName: string, out: Array<{ name: string; data: Buffer }>, state: { bytes: number; count: number }): Promise<void> {
  const items = await readdir(dirAbs, { withFileTypes: true });
  for (const ent of items) {
    if (ent.isSymbolicLink()) continue;
    const abs = join(dirAbs, ent.name);
    const name = `${rootName}/${ent.name}`;
    if (ent.isDirectory()) {
      await collectDirZipEntries(abs, name, out, state);
    } else if (ent.isFile()) {
      if (++state.count > 50000) throw new HttpError(413, "ARCHIVE_TOO_LARGE", "Folder has too many files");
      const info = await stat(abs);
      state.bytes += info.size;
      if (state.bytes > MAX_ZIP_BYTES) throw new HttpError(413, "ARCHIVE_TOO_LARGE", "Folder exceeds 200MB archive limit");
      out.push({ name, data: await readFile(abs) });
    }
  }
}

type StreamZipEntry = { name: string; abs: string; size: number; mtimeMs: number };

async function collectStreamZipEntries(dirAbs: string, rootName: string, out: StreamZipEntry[], state: { bytes: number; count: number }, maxBytes: number): Promise<void> {
  const items = await readdir(dirAbs, { withFileTypes: true });
  for (const ent of items) {
    if (ent.isSymbolicLink()) continue;
    const abs = join(dirAbs, ent.name);
    const name = `${rootName}/${ent.name}`;
    if (ent.isDirectory()) {
      await collectStreamZipEntries(abs, name, out, state, maxBytes);
    } else if (ent.isFile()) {
      if (++state.count > 50000) throw new HttpError(413, "ARCHIVE_TOO_LARGE", "文件夹文件过多");
      const info = await stat(abs);
      if (state.bytes + info.size > maxBytes) throw new HttpError(413, "ARCHIVE_TOO_LARGE", `远程传输文件不能超过 ${formatSizeLimit(maxBytes)}`);
      state.bytes += info.size;
      out.push({ name, abs, size: info.size, mtimeMs: info.mtimeMs });
    }
  }
}

function dosDateTime(ms: number) {
  const d = new Date(ms);
  return {
    time: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31),
    date: (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31),
  };
}

async function streamDirectoryZip(res: any, rootAbs: string, rootName: string, maxBytes: number): Promise<void> {
  const entries: StreamZipEntry[] = [];
  await collectStreamZipEntries(rootAbs, rootName, entries, { bytes: 0, count: 0 }, maxBytes);
  if (entries.length > 65534) throw new HttpError(413, "ARCHIVE_TOO_LARGE", "文件夹文件过多");
  const central: Array<{ name: Buffer; crc: number; size: number; time: number; date: number; offset: number }> = [];
  let offset = 0;
  res.writeHead(200, {
    "content-type": "application/zip",
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(rootName)}.zip`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  async function* generate(): AsyncGenerator<Buffer> {
    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name, "utf8");
      if (offset + 30 + nameBuf.length + entry.size + 16 > 0xfffffff0) throw new HttpError(413, "ARCHIVE_TOO_LARGE", "远程传输文件过大");
      const { time, date } = dosDateTime(entry.mtimeMs);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0808, 6);
      local.writeUInt16LE(0, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(0, 14);
      local.writeUInt32LE(0, 18);
      local.writeUInt32LE(0, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      yield local;
      yield nameBuf;
      let crc = 0xffffffff;
      let written = 0;
      for await (const chunk of createReadStream(entry.abs)) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        written += buf.length;
        if (written > entry.size) throw new HttpError(409, "FILE_CHANGED", "文件发生变化，已停止传输");
        crc = crc32Update(crc, buf);
        yield buf;
      }
      if (written !== entry.size) throw new HttpError(409, "FILE_CHANGED", "文件发生变化，已停止传输");
      const finalCrc = (crc ^ 0xffffffff) >>> 0;
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(finalCrc, 4);
      descriptor.writeUInt32LE(entry.size, 8);
      descriptor.writeUInt32LE(entry.size, 12);
      yield descriptor;
      central.push({ name: nameBuf, crc: finalCrc, size: entry.size, time, date, offset });
      offset += 30 + nameBuf.length + entry.size + 16;
    }
    const centralStart = offset;
    let centralSize = 0;
    for (const record of central) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(0x0808, 8);
      header.writeUInt16LE(0, 10);
      header.writeUInt16LE(record.time, 12);
      header.writeUInt16LE(record.date, 14);
      header.writeUInt32LE(record.crc, 16);
      header.writeUInt32LE(record.size, 20);
      header.writeUInt32LE(record.size, 24);
      header.writeUInt16LE(record.name.length, 28);
      header.writeUInt16LE(0, 30);
      header.writeUInt16LE(0, 32);
      header.writeUInt16LE(0, 34);
      header.writeUInt16LE(0, 36);
      header.writeUInt32LE(0, 38);
      header.writeUInt32LE(record.offset, 42);
      yield header;
      yield record.name;
      centralSize += 46 + record.name.length;
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(centralStart, 16);
    eocd.writeUInt16LE(0, 20);
    yield eocd;
  }
  await pipeline(Readable.from(generate()), res);
}

async function readLargeJson(req: any, limit = 45 * 1024 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Payload too large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { throw new HttpError(400, "INVALID_JSON", "Request body must be valid JSON"); }
}

function isSkippedDir(dirAbs: string, name: string): boolean {
  if (SNAPSHOT_SKIP_DIRS.has(name) || ENV_DIR_RE.test(name)) return true;
  try {
    return existsSync(join(dirAbs, name, "pyvenv.cfg"));
  } catch {
    return false;
  }
}

function safeSegment(value: string): string {
  return String(value || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160) || "unknown";
}

function statFingerprint(st: { size: number; mtimeMs: number }): string {
  return `${st.size}:${Math.trunc(st.mtimeMs)}`;
}

// Only fan out independent siblings. Directories stay serial so recursion
// never multiplies the number of active filesystem requests.
async function eachFile<T>(files:T[],work:(file:T)=>Promise<void>){
  let cursor=0;
  await Promise.all(Array.from({length:Math.min(8,files.length)},async()=>{
    while(cursor<files.length)await work(files[cursor++]);
  }));
}
const MIME: Record<string, string> = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xml": "application/xml",
  ".csv": "text/csv; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  size: number;
  mtimeMs: number;
}

export function mimeFor(name: string): string {
  return MIME[extname(name).toLowerCase()] || "application/octet-stream";
}

export function normalizeRelPath(raw: unknown, opts: { allowEmpty?: boolean } = {}): string {
  if (raw === undefined || raw === null) raw = "";
  if (typeof raw !== "string") throw new HttpError(400, "VALIDATION_ERROR", "path must be a string");
  const s = raw.replace(/\\/g, "/").trim();
  if (!s || s === "." || s === "/") {
    if (opts.allowEmpty !== false) return "";
    throw new HttpError(400, "VALIDATION_ERROR", "path is required");
  }
  if (s.includes("\0")) throw new HttpError(400, "INVALID_PATH", "Invalid path");
  const parts = s.split("/").filter((p) => p.length > 0 && p !== ".");
  if (!parts.length) {
    if (opts.allowEmpty !== false) return "";
    throw new HttpError(400, "VALIDATION_ERROR", "path is required");
  }
  if (parts.some((p) => p === ".." || /^[a-zA-Z]:$/.test(p))) throw new HttpError(400, "INVALID_PATH", "Path traversal is not allowed");
  return parts.join("/");
}

export class FilesService extends Service {
  static inject = ["db", "http", "auth", "audit"] as string[];
  private previews: WebPreviews;
  private searches = new Map<string, { key: string; walk: AsyncGenerator<FileEntry | null>; timer: NodeJS.Timeout }>();

  constructor(ctx: Context) {
    super(ctx, "files");
    const http = ctx.http as HttpServer;
    this.previews = new WebPreviews(http, mimeFor, async rc => (await this.requireUser(rc)).id);
    for (const scope of ["files", "fs"]) {
      http.post(`/api/v1/${scope}/preview`, async rc => {
        const host = scope === "fs";
        const user = host ? await this.requireManager(rc) : await this.requireUser(rc);
        const body = await rc.readJson();
        const path = host ? this.assertHostPath(user, body?.path, false)
          : await this.resolveSafe(user.id, normalizeRelPath(body?.path, { allowEmpty: false }));
        const root = await realpath(dirname(path)).catch(() => null);
        if (!root) throw new HttpError(404, "FILE_NOT_FOUND", "文件夹不存在");
        const name = basename(path);
        const load = async (asset: string) => {
          const source = await previewFile(root, asset);
          if (host) this.assertHostPath(user, source.file, false);
          return source;
        };
        await load(name);
        rc.sendJson(200, this.openPreview(user.id, name, body.draft, load));
      });
    }
    try {
      this.db.run("CREATE TABLE IF NOT EXISTS file_shares (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, path TEXT NOT NULL, created_at TEXT NOT NULL)");
      this.db.run("CREATE TABLE IF NOT EXISTS host_file_shares (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, path TEXT NOT NULL, created_at TEXT NOT NULL)");
    } catch { /* ignore */ }
    const paste = async (rc: RouteContext, federation?: { callPeer(id: string, method: string, path: string, body: unknown): Promise<any> }) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body) || !["copy", "cut"].includes(String(body.action))) throw new HttpError(400, "INVALID_TRANSFER", "请选择复制或剪切");
      const endpoint = async (value: unknown, source: boolean): Promise<Endpoint & { device: string }> => {
        if (!isRecord(value) || typeof value.path !== "string" || (source && !value.path.trim())) throw new HttpError(400, "INVALID_PATH", "请选择路径");
        if (value.scope === "remote") {
          if (user.role !== "superadmin") throw new HttpError(403, "FORBIDDEN", "仅超级管理员可以访问远程文件");
          const device = asString(value.deviceId, "deviceId", { min: 1 });
          if (!federation) throw new HttpError(503, "DEVICE_OFFLINE", "设备互联未启用");
          return { device, root: value.path, run: req => federation.callPeer(device, "POST", "/api/v1/peer/fs/transfer", req) };
        }
        if (value.scope === "local") {
          await this.requireManager(rc);
          const root = this.assertHostPath(user, value.path, !source);
          return { device: "", root, run: req => transferStep(req, file => this.assertHostPath(user, file, false)) };
        }
        if (value.scope !== "workspace") throw new HttpError(400, "INVALID_PATH", "文件来源无效");
        const rel = normalizeRelPath(value.path, { allowEmpty: !source });
        const root = await this.resolveSafe(user.id, rel);
        return { device: "", root, run: req => transferStep(req) };
      };
      const from = await endpoint(body.from, true);
      const to = await endpoint(body.to, false);
      try {
        const remote = Boolean(from.device || to.device);
        const limit = remote ? this.remoteTransferLimit(user.id) : undefined;
        const result = await transfer(from, to, body.action === "cut", from.device === to.device,
          remote ? { maxBytes: limit, maxBytesMessage: `远程传输文件不能超过 ${formatSizeLimit(limit!)}` } : {});
        this.auditHost(user, `files.${body.action}`, from.root, { from: from.device, to: to.device, directory: to.root, ...result });
        rc.sendJson(200, result);
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(409, "TRANSFER_FAILED", `传输失败，请检查路径、权限和设备连接。${(e as Error).message}`);
      }
    };
    http.post("/api/v1/files/paste", rc => paste(rc));
    ctx.inject(["federation", "http"], sub => {
      sub.http.post("/api/v1/federation/files/paste", rc => paste(rc, (sub as any).federation));
    });
    http.get("/api/v1/files", async (rc) => {
      const user = await this.requireUser(rc);
      const rel = normalizeRelPath(rc.query.get("path") || "");
      const entries = await this.list(user.id, rel);
      rc.sendJson(200, { path: rel, entries });
    });
    http.post("/api/v1/files/search", async rc => {
      const user = await this.requireUser(rc);
      rc.sendJson(200, await this.searchPage(await rc.readJson(), user, true));
    });
    http.post("/api/v1/fs/search", async rc => {
      const user = await this.requireManager(rc);
      rc.sendJson(200, await this.searchPage(await rc.readJson(), user, false));
    });
    http.get("/api/v1/files/read", async (rc) => {
      const user = await this.requireUser(rc);
      const rel = normalizeRelPath(rc.query.get("path") || "", { allowEmpty: false });
      const data = await this.readText(user.id, rel);
      rc.sendJson(200, data);
    });
    http.get("/api/v1/files/raw", async (rc) => {
      const user = await this.requireUser(rc);
      const rel = normalizeRelPath(rc.query.get("path") || "", { allowEmpty: false });
      const abs = await this.resolveSafe(user.id, rel);
      const st = await stat(abs).catch(() => null);
      if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
      const download = rc.query.get("download") === "1";
      rc.res.writeHead(200, {
        "content-type": mimeFor(rel),
        "content-length": st.size,
        "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(basename(rel))}`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      createReadStream(abs).pipe(rc.res);
    });
    http.get("/api/v1/files/download", async (rc) => {
      const user = await this.requireUser(rc);
      const rel = normalizeRelPath(rc.query.get("path") || "", { allowEmpty: false });
      const abs = await this.resolveSafe(user.id, rel);
      await this.sendPathDownload(rc, abs, basename(rel) || "workspace");
    });
    http.post("/api/v1/files/write", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const rel = normalizeRelPath(body.path, { allowEmpty: false });
      const content = typeof body.content === "string" ? body.content : asString(body.content, "content");
      const res = await this.writeText(user.id, rel, content);
      rc.sendJson(200, res);
    });
    http.post("/api/v1/files/mkdir", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      const rel = normalizeRelPath(isRecord(body) ? body.path : "", { allowEmpty: false });
      const abs = await this.resolveSafe(user.id, rel);
      await mkdir(abs, { recursive: true });
      rc.sendJson(201, { path: rel });
    });
    http.post("/api/v1/files/delete", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      const rel = normalizeRelPath(isRecord(body) ? body.path : "", { allowEmpty: false });
      const abs = await this.resolveSafe(user.id, rel);
      await rm(abs, { recursive: true, force: true });
      rc.sendNoContent();
    });
    http.post("/api/v1/files/move", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const fromRel = normalizeRelPath(body.from, { allowEmpty: false });
      const toRel = normalizeRelPath(body.to, { allowEmpty: false });
      const fromAbs = await this.resolveSafe(user.id, fromRel);
      const toAbs = await this.resolveSafe(user.id, toRel);
      await mkdir(dirname(toAbs), { recursive: true });
      await rename(fromAbs, toAbs);
      rc.sendJson(200, { from: fromRel, to: toRel });
    });
    http.post("/api/v1/files/upload-raw", async (rc) => {
      const user = await this.requireUser(rc);
      if (rc.query.get("skillPackage") !== "1") throw new HttpError(400, "VALIDATION_ERROR", "仅用于安装个人技能上传");
      const nameRaw = String(rc.query.get("name") || "upload.bin").trim();
      const safeName = basename(nameRaw.replace(/\\/g, "/")).replace(/[\0<>:"|?*]/g, "_") || "upload.bin";
      const qpath = rc.query.get("path");
      const rel = normalizeRelPath(qpath && qpath.trim() ? qpath : `skill-imports/${Date.now()}-${safeName}`, { allowEmpty: false });
      if (!rel.startsWith("skill-imports/")) throw new HttpError(400, "INVALID_PATH", "技能上传路径必须在 skill-imports 目录");
      const declared = Number(rc.req.headers["content-length"] || 0);
      if (Number.isFinite(declared) && declared > MAX_SKILL_UPLOAD_BYTES) throw new HttpError(413, "FILE_TOO_LARGE", "单个文件不能超过 1 GB");
      const abs = await this.resolveSafe(user.id, rel);
      await mkdir(dirname(abs), { recursive: true });
      const temp = `${abs}.upload-${randomToken(8)}`;
      let size: number;
      try {
        size = await saveStream(rc.req, temp, MAX_SKILL_UPLOAD_BYTES);
        await rename(temp, abs);
      } catch (e) {
        await rm(temp, { force: true }).catch(() => {});
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, "UPLOAD_FAILED", "上传失败");
      }
      const res = { path: rel, size, mime: mimeFor(rel) };
      const detectSkill = rc.query.get("detectSkill") !== "0";
      if (detectSkill && (/\.zip$/i.test(rel) || basename(rel).toLowerCase() === "skill.md")) {
        try {
          let selection: string[] | undefined;
          const rawSelection = rc.query.get("skillFiles");
          if (rawSelection) {
            try { const parsed = JSON.parse(rawSelection); if (Array.isArray(parsed)) selection = parsed.map(String); } catch { /* ignore invalid selection */ }
          }
          const installed = workspaceImport(this.db, user.id, rel, selection);
          try { this.audit?.log(user, "skill.import", "workspace_file", rel, { installed }); } catch { console.warn("Skill upload audit unavailable"); }
          return rc.sendJson(201, { ...res, installed });
        } catch (e) {
          const warning = e instanceof HttpError ? e.message : "技能导入失败，请检查文件";
          return rc.sendJson(201, { ...res, skillWarning: warning === "未找到 SKILL.md" && rc.query.get("skillPackage") !== "1" ? undefined : warning });
        }
      }
      rc.sendJson(201, res);
    });
    http.post("/api/v1/files/upload", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const nameRaw = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "upload.bin";
      const safeName = basename(nameRaw.replace(/\\/g, "/")).replace(/[\0<>:"|?*]/g, "_") || "upload.bin";
      let rel: string;
      if (typeof body.path === "string" && body.path.trim()) rel = normalizeRelPath(body.path, { allowEmpty: false });
      else rel = normalizeRelPath(`uploads/${Date.now()}-${safeName}`, { allowEmpty: false });
      if (typeof body.dataBase64 !== "string") throw new HttpError(400, "VALIDATION_ERROR", "dataBase64 is required");
      const rawB64 = body.dataBase64.replace(/^data:[^,]*,/, "");
      const buf = Buffer.from(rawB64, "base64");
      if (buf.length > MAX_UPLOAD_BYTES) throw new HttpError(413, "FILE_TOO_LARGE", "Upload exceeds 32MB limit");
      const res = await this.saveUpload(user.id, rel, buf);
      if(body.detectSkill!==false&&(/\.zip$/i.test(rel)||basename(rel).toLowerCase()==='skill.md')){
        try{
          const selection=Array.isArray(body.skillFiles)?body.skillFiles.map(String):undefined;
          const installed=workspaceImport(this.db,user.id,rel,selection);
          try{this.audit?.log(user,'skill.import','workspace_file',rel,{installed});}catch{console.warn('Skill upload audit unavailable');}
          return rc.sendJson(201,{...res,installed});
        }catch(e){
          const warning=e instanceof HttpError?e.message:'技能导入失败，请检查文件';
          return rc.sendJson(201,{...res,skillWarning:warning==='未找到 SKILL.md'&&!body.skillPackage?undefined:warning});
        }
      }
      rc.sendJson(201, res);
    });
    // ---- Workspace file sharing (anonymous read-only link, safe for generated web pages) ----
    http.post("/api/v1/files/share", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const rel = normalizeRelPath(body.path, { allowEmpty: false });
      const abs = await this.resolveSafe(user.id, rel);
      const st = await stat(abs).catch(() => null);
      if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
      const existing = this.db.get<any>("SELECT token FROM file_shares WHERE user_id = ? AND path = ?", user.id, rel);
      let token = existing?.token ? String(existing.token) : "";
      if (!token) {
        token = randomToken(18);
        this.db.run("INSERT INTO file_shares (token, user_id, path, created_at) VALUES (?, ?, ?, ?)", token, user.id, rel, nowIso());
      }
      try { this.audit?.log(user, "file.share", "workspace_file", rel, { shared: true }); } catch { /* audit optional */ }
      rc.sendJson(200, { token, shareUrl: `/api/v1/share/file/${token}` });
    });
    http.delete("/api/v1/files/share", async (rc) => {
      const user = await this.requireUser(rc);
      const rel = normalizeRelPath(rc.query.get("path") || "", { allowEmpty: false });
      this.db.run("DELETE FROM file_shares WHERE user_id = ? AND path = ?", user.id, rel);
      try { this.audit?.log(user, "file.share", "workspace_file", rel, { shared: false }); } catch { /* audit optional */ }
      rc.sendJson(200, { ok: true });
    });
    http.get("/api/v1/share/file/:token", async (rc) => {
      const token = String(rc.params.token || "").trim();
      const row = token ? this.db.get<any>("SELECT * FROM file_shares WHERE token = ?", token) : null;
      if (!row) throw new HttpError(404, "SHARE_NOT_FOUND", "Share link not found");
      const rel = normalizeRelPath(row.path, { allowEmpty: false });
      const abs = await this.resolveSafe(String(row.user_id), rel);
      const st = await stat(abs).catch(() => null);
      if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
      const mime = mimeFor(rel);
      const headers: Record<string, string | number> = {
        "content-type": mime,
        "content-length": st.size,
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(basename(rel))}`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      };
      // Sandbox shared HTML so it can run its own scripts/forms in an opaque origin without
      // gaining access to Nexus cookies, storage or same-origin APIs.
      if (/html|xhtml/i.test(mime)) headers["content-security-policy"] = "sandbox allow-scripts allow-forms allow-popups allow-modals";
      rc.res.writeHead(200, headers);
      createReadStream(abs).pipe(rc.res);
    });
    // ---- Host filesystem access: admin (local machine, protected Nexus dir) / superadmin (all) ----
    http.get("/api/v1/fs/roots", async (rc) => {
      const user = await this.requireManager(rc);
      rc.sendJson(200, { roots: this.hostRoots(), protectedRoots: user.role === "superadmin" ? [] : this.protectedRoots() });
    });

    http.get("/api/v1/fs/list", async (rc) => {
      const user = await this.requireManager(rc);
      const target = this.assertHostPath(user, String(rc.query.get("path") || ""), true);
      const entries = await this.hostList(user, target);
      const parent = dirname(target) !== target ? dirname(target) : "";
      rc.sendJson(200, { path: target, parent, entries, writable: await writableDirectory(target) });
    });

    http.get("/api/v1/fs/read", async (rc) => {
      const user = await this.requireManager(rc);
      const target = this.assertHostPath(user, String(rc.query.get("path") || ""), false);
      const st = await stat(target).catch(() => null);
      if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
      if (st.size > MAX_TEXT_BYTES) throw new HttpError(413, "FILE_TOO_LARGE", "File is too large to open as text");
      const content = await readFile(target, "utf8");
      rc.sendJson(200, { path: target, size: st.size, mime: mimeFor(target), content });
    });

    http.get("/api/v1/fs/raw", async (rc) => {
      const user = await this.requireManager(rc);
      const target = this.assertHostPath(user, String(rc.query.get("path") || ""), false);
      const st = await stat(target).catch(() => null);
      if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
      const download = rc.query.get("download") === "1";
      rc.res.writeHead(200, {
        "content-type": mimeFor(target),
        "content-length": st.size,
        "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(basename(target))}`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      createReadStream(target).pipe(rc.res);
    });

    http.get("/api/v1/fs/download", async (rc) => {
      const user = await this.requireManager(rc);
      const target = this.assertHostPath(user, String(rc.query.get("path") || ""), true);
      this.auditHost(user, "fs.download", target, {});
      await this.sendPathDownload(rc, target, basename(target) || "download");
    });

    http.post("/api/v1/fs/share", async (rc) => {
      const user = await this.requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const target = this.assertHostPath(user, String(body.path || ""), false);
      const st = await stat(target).catch(() => null);
      if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
      const existing = this.db.get<any>("SELECT token FROM host_file_shares WHERE user_id = ? AND path = ?", user.id, target);
      let token = existing?.token ? String(existing.token) : "";
      if (!token) {
        token = randomToken(18);
        this.db.run("INSERT INTO host_file_shares (token, user_id, path, created_at) VALUES (?, ?, ?, ?)", token, user.id, target, nowIso());
      }
      this.auditHost(user, "fs.share", target, { shared: true });
      rc.sendJson(200, { token, shareUrl: `/api/v1/share/host-file/${token}` });
    });
    http.get("/api/v1/share/host-file/:token", async (rc) => {
      const token = String(rc.params.token || "").trim();
      const row = token ? this.db.get<any>("SELECT * FROM host_file_shares WHERE token = ?", token) : null;
      if (!row) throw new HttpError(404, "SHARE_NOT_FOUND", "Share link not found");
      const target = resolve(String(row.path || ""));
      const st = await stat(target).catch(() => null);
      if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
      const mime = mimeFor(target);
      const headers: Record<string, string | number> = {
        "content-type": mime,
        "content-length": st.size,
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(basename(target))}`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      };
      if (/html|xhtml/i.test(mime)) headers["content-security-policy"] = "sandbox allow-scripts allow-forms allow-popups allow-modals";
      rc.res.writeHead(200, headers);
      createReadStream(target).pipe(rc.res);
    });
    http.post("/api/v1/fs/write", async (rc) => {
      const user = await this.requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const target = this.assertHostPath(user, String(body.path || ""), false);
      const content = typeof body.content === "string" ? body.content : "";
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
      this.auditHost(user, "fs.write", target, { bytes: Buffer.byteLength(content) });
      rc.sendJson(200, { ok: true, path: target });
    });

    http.post("/api/v1/fs/mkdir", async (rc) => {
      const user = await this.requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const target = this.assertHostPath(user, String(body.path || ""), false);
      await mkdir(target, { recursive: true });
      this.auditHost(user, "fs.mkdir", target, {});
      rc.sendJson(200, { ok: true, path: target });
    });

    http.post("/api/v1/fs/delete", async (rc) => {
      const user = await this.requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const target = this.assertHostPath(user, String(body.path || ""), false);
      if (dirname(target) === target) throw new HttpError(400, "INVALID_PATH", "Cannot delete a filesystem root");
      await rm(target, { recursive: !!body.recursive, force: false });
      this.auditHost(user, "fs.delete", target, { recursive: !!body.recursive });
      rc.sendJson(200, { ok: true, path: target });
    });

    http.post("/api/v1/fs/move", async (rc) => {
      const user = await this.requireManager(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const from = this.assertHostPath(user, String(body.from || ""), false);
      const to = this.assertHostPath(user, String(body.to || ""), false);
      await mkdir(dirname(to), { recursive: true });
      await rename(from, to);
      this.auditHost(user, "fs.move", from, { to });
      rc.sendJson(200, { ok: true, from, to });
    });

    http.post("/api/v1/fs/upload", async (rc) => {
      const user = await this.requireManager(rc);
      const body = await readLargeJson(rc.req);
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const target = this.assertHostPath(user, String(body.path || ""), false);
      const raw = Buffer.from(String(body.dataBase64 || "").replace(/^data:[^,]*,/, ""), "base64");
      if (!raw.length) throw new HttpError(400, "VALIDATION_ERROR", "dataBase64 is required");
      if (raw.length > MAX_UPLOAD_BYTES) throw new HttpError(413, "FILE_TOO_LARGE", "Upload exceeds 32MB limit");
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, raw);
      this.auditHost(user, "fs.upload", target, { bytes: raw.length });
      rc.sendJson(200, { ok: true, path: target, size: raw.length });
    });

    http.get("/api/v1/files/snapshots", async (rc) => {
      const user = await this.requireUser(rc);
      rc.sendJson(200, { snapshots: this.listSnapshots(user.id) });
    });
    http.get("/api/v1/files/all", async (rc) => {
      const user = await this.requireUser(rc);
      const q = String(rc.query.get("q") || "").trim();
      const files = await this.listWorkspaceFiles(user.id, q);
      rc.sendJson(200, { files });
    });
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  transferForPeer(request: Parameters<typeof transferStep>[0]) { return transferStep(request); }
  remoteTransferLimit(userId: string): number {
    const row = this.db.get<any>("SELECT value FROM user_preferences WHERE user_id = ? AND key = 'remoteTransferMaxBytes'", userId);
    if (row) {
      try {
        const n = JSON.parse(row.value);
        if (Number.isSafeInteger(n) && n >= MIN_REMOTE_TRANSFER_BYTES && n <= MAX_REMOTE_TRANSFER_BYTES) return n;
      } catch { /* use default */ }
    }
    return DEFAULT_REMOTE_TRANSFER_BYTES;
  }
  async saveTempUpload(stream: AsyncIterable<any>, limit: number, message: string): Promise<{ dir: string; file: string; size: number }> {
    const root = join(this.db.dataDir, "tmp", "remote-uploads");
    await mkdir(root, { recursive: true });
    const dir = join(root, randomToken(12));
    await mkdir(dir, { recursive: true });
    const file = join(dir, "upload.bin");
    try {
      const size = await saveStream(stream, file, limit, message);
      return { dir, file, size };
    } catch (e) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }
  async transferTempToPeer(federation: any, deviceId: string, targetDir: string, localFile: string, name: string): Promise<{ name: string; unchanged?: boolean; warning?: string }> {
    const source = { root: localFile, run: (req: any) => transferStep(req) };
    const dest = { root: targetDir, run: (req: any) => federation.callPeer(deviceId, "POST", "/api/v1/peer/fs/transfer", req) };
    return transfer(source, dest, true, false, { name });
  }
  async transferPeerToTemp(federation: any, deviceId: string, remotePath: string, maxBytes: number, message: string): Promise<{ dir: string; entry: string; name: string; isDir: boolean }> {
    const root = join(this.db.dataDir, "tmp", "remote-downloads");
    await mkdir(root, { recursive: true });
    const dir = join(root, randomToken(12));
    await mkdir(dir, { recursive: true });
    try {
      const source = { root: remotePath, run: (req: any) => federation.callPeer(deviceId, "POST", "/api/v1/peer/fs/transfer", req) };
      const dest = { root: dir, run: (req: any) => transferStep(req) };
      const result = await transfer(source, dest, false, false, { maxBytes, maxBytesMessage: message });
      const entry = join(dir, result.name);
      const st = await stat(entry);
      return { dir, entry, name: result.name, isDir: st.isDirectory() };
    } catch (e) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }
  async sendTempDownload(rc: RouteContext, temp: { dir: string; entry: string; name: string; isDir: boolean }, maxBytes: number): Promise<void> {
    try {
      if (temp.isDir) {
        await streamDirectoryZip(rc.res, temp.entry, temp.name, maxBytes);
        return;
      }
      const st = await stat(temp.entry);
      if (st.size > maxBytes) throw new HttpError(413, "FILE_TOO_LARGE", `远程传输文件不能超过 ${formatSizeLimit(maxBytes)}`);
      rc.res.writeHead(200, {
        "content-type": mimeFor(temp.name),
        "content-length": st.size,
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(temp.name)}`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      await pipeline(createReadStream(temp.entry), rc.res);
    } finally {
      await rm(temp.dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  openPreview(owner: string, name: string, draft: unknown, load: (asset: string) => Promise<{file: string; size: number} | {bytes: Buffer}>) {
    const bytes = typeof draft === "string" ? Buffer.from(draft) : null;
    if (bytes && bytes.length > MAX_TEXT_BYTES) throw new HttpError(413, "FILE_TOO_LARGE", "预览草稿过大，请保存后重试");
    return this.previews.open(owner, name, async asset => asset === name && bytes ? { bytes } : load(asset));
  }

  async previewForPeer(entry: string, asset: string) {
    if (!isAbsolute(entry) || !/\.(?:html?|xhtml)$/i.test(entry)) throw new HttpError(400, "INVALID_PATH", "Invalid page");
    const root = await realpath(dirname(entry));
    await previewFile(root, basename(entry));
    const source = await previewFile(root, asset);
    return this.hostReadBase64ForPeer(source.file);
  }

  private async requireUser(rc: RouteContext): Promise<UserPublic> {
    return await ((this.ctx as any).auth as AuthLike).requireUser(rc);
  }

  private async sendPathDownload(rc: RouteContext, abs: string, displayName: string): Promise<void> {
    const st = await stat(abs).catch(() => null);
    if (!st) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
    if (st.isDirectory()) {
      const entries: Array<{ name: string; data: Buffer }> = [];
      const folderName = displayName || "folder";
      await collectDirZipEntries(abs, folderName, entries, { bytes: 0, count: 0 });
      const zip = createZipBuffer(entries);
      rc.res.writeHead(200, {
        "content-type": "application/zip",
        "content-length": zip.length,
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(folderName)}.zip`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      rc.res.end(zip);
      return;
    }
    if (!st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
    rc.res.writeHead(200, {
      "content-type": mimeFor(abs),
      "content-length": st.size,
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(displayName || basename(abs))}`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    createReadStream(abs).pipe(rc.res);
  }

  private workspaceLocks = new Map<string, Promise<void>>();

  /**
   * Serialize operations that mutate or diff a user's shared workspace. All chat sessions and
   * group chats for the same user share one workspace directory, so overlapping runs would
   * otherwise attribute each other's generated files and race on snapshots.
   */
  withWorkspaceLock<T>(userId: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const key = String(userId || "");
    const prev = this.workspaceLocks.get(key) || Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = prev.catch(() => {}).then(() => gate);
    this.workspaceLocks.set(key, tail);
    tail.then(() => {
      if (this.workspaceLocks.get(key) === tail) this.workspaceLocks.delete(key);
    });
    const waitTurn = () => new Promise<void>((resolve, reject) => {
      if (signal?.aborted) { reject(new Error("Aborted")); return; }
      const onAbort = () => { signal?.removeEventListener("abort", onAbort); reject(new Error("Aborted")); };
      signal?.addEventListener("abort", onAbort, { once: true });
      prev.catch(() => {}).then(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      });
    });
    return (async () => {
      try {
        await waitTurn();
        if (signal?.aborted) throw new Error("Aborted");
        return await fn();
      } finally {
        release();
      }
    })();
  }

  private hashCache = new Map<string, { size: number; mtimeMs: number; hash: string }>();

  workspaceRoot(userId: string): string {
    return this.db.workspaceDir(userId);
  }

  sessionWorkspaceRoot(userId: string, key: string): string {
    return join(this.db.dataDir, "session-workspaces", safeSegment(userId), safeSegment(key));
  }

  private async removeTreeSafe(abs: string): Promise<void> {
    const st = await lstat(abs).catch(() => null);
    if (!st) return;
    if (st.isSymbolicLink()) { await unlink(abs).catch(() => {}); return; }
    if (st.isDirectory()) {
      const entries = await readdir(abs).catch(() => []);
      for (const ent of entries) await this.removeTreeSafe(join(abs, ent));
      await rm(abs, { recursive: false, force: true }).catch(() => {});
      return;
    }
    await rm(abs, { force: true }).catch(() => {});
  }

  async removeSessionWorkspace(userId: string, key: string): Promise<void> {
    await this.removeTreeSafe(this.sessionWorkspaceRoot(userId, key));
  }

  /**
   * Prepare a per-session execution workspace. User workspace files are mirrored (copied for
   * normal files, linked for dependency dirs like virtualenvs) so agents keep seeing the shared
   * workspace while new generated files stay isolated per session until merged.
   */
  async ensureSessionWorkspace(userId: string, key: string): Promise<{ root: string; created: boolean }> {
    const src = resolve(this.workspaceRoot(userId));
    const dst = resolve(this.sessionWorkspaceRoot(userId, key));
    const created = !existsSync(dst);
    await mkdir(dst, { recursive: true });
    const expectedFiles = new Set<string>();
    const expectedDirs = new Set<string>();
    const mirror = async (srcDir: string, dstDir: string, relDir: string): Promise<void> => {
      let entries: any[] = [];
      try { entries = await readdir(srcDir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        const srcAbs = join(srcDir, ent.name);
        const dstAbs = join(dstDir, ent.name);
        if (ent.isDirectory()) {
          expectedDirs.add(rel);
          if (isSkippedDir(srcDir, ent.name)) {
            if (!existsSync(dstAbs)) {
              await mkdir(dirname(dstAbs), { recursive: true }).catch(() => {});
              try { await symlink(srcAbs, dstAbs, IS_WINDOWS ? "junction" : "dir"); } catch { /* ignore */ }
            }
            continue;
          }
          await mkdir(dstAbs, { recursive: true });
          await mirror(srcAbs, dstAbs, rel);
        }
      }
      await eachFile(entries.filter(e=>e.isFile()),async ent=>{
          const rel=relDir?`${relDir}/${ent.name}`:ent.name;
          const srcAbs=join(srcDir,ent.name),dstAbs=join(dstDir,ent.name);
          expectedFiles.add(rel);
          try {
            const [s,d]=await Promise.all([lstat(srcAbs),lstat(dstAbs).catch(()=>null)]);
            if(!s.isFile()||d&&!d.isFile())return;
            if (!d || d.size !== s.size || Math.trunc(d.mtimeMs) !== Math.trunc(s.mtimeMs)) {
              await copyFile(srcAbs, dstAbs);
              await utimes(dstAbs, s.atimeMs/1000, s.mtimeMs/1000).catch(() => {});
            }
          } catch { /* ignore sync errors */ }
      });
    };
    await mirror(src, dst, "");
    const prune = async (dirAbs: string, relDir: string): Promise<void> => {
      let entries: any[] = [];
      try { entries = await readdir(dirAbs, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        if(ent.isFile()&&expectedFiles.has(rel))continue;
        const abs = join(dirAbs, ent.name);
        const lst = await lstat(abs).catch(() => null);
        if (!lst) continue;
        if (lst.isSymbolicLink()) {
          if (!expectedDirs.has(rel)) await unlink(abs).catch(() => {});
          continue;
        }
        if (lst.isDirectory()) {
          if (!expectedDirs.has(rel)) {
            await this.removeTreeSafe(abs);
          } else {
            await prune(abs, rel);
            const remain = await readdir(abs).catch(() => ["x"]);
            if (!remain.length) await rm(abs, { recursive: false, force: true }).catch(() => {});
          }
          continue;
        }
        if (!expectedFiles.has(rel)) await rm(abs, { force: true }).catch(() => {});
      }
    };
    await prune(dst, "");
    return { root: dst, created };
  }

  /** Fast metadata scan (size + mtime) of a workspace root; skips dependency/virtualenv dirs. */
  async scanWorkspaceStateByRoot(root: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const walk = async (dirAbs: string, relDir: string): Promise<void> => {
      let entries: any[] = [];
      try { entries = await readdir(dirAbs, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const abs = join(dirAbs, ent.name);
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          if (isSkippedDir(dirAbs, ent.name)) continue;
          await walk(abs, rel);
        }
      }
      await eachFile(entries.filter(e=>e.isFile()),async ent=>{
        const st=await lstat(join(dirAbs,ent.name)).catch(()=>null);
        if(st?.isFile()&&st.size<=64*1024*1024)out.set(relDir?`${relDir}/${ent.name}`:ent.name,statFingerprint(st));
      });
    };
    await walk(root, "");
    return out;
  }

  async scanWorkspaceStateByUser(userId: string): Promise<Map<string, string>> {
    return await this.scanWorkspaceStateByRoot(resolve(this.workspaceRoot(userId)));
  }

  /** Merge files created/changed in a session workspace back into the user's shared workspace. */
  async mergeSessionWorkspace(userId: string, key: string, baseline: Map<string, string>): Promise<{ changed: string[]; deleted: string[] }> {
    const sessionRoot = resolve(this.sessionWorkspaceRoot(userId, key));
    const userRoot = resolve(this.workspaceRoot(userId));
    const current = await this.scanWorkspaceStateByRoot(sessionRoot);
    const changed: string[] = [];
    for (const [rel, fp] of current) {
      if (baseline.get(rel) === fp) continue;
      const srcAbs = resolve(sessionRoot, rel.split("/").join(sep));
      const dstAbs = resolve(userRoot, rel.split("/").join(sep));
      if (!(srcAbs === sessionRoot || srcAbs.startsWith(sessionRoot + sep))) continue;
      if (!(dstAbs === userRoot || dstAbs.startsWith(userRoot + sep))) continue;
      try {
        const srcStat = await stat(srcAbs);
        const dstStat = await stat(dstAbs).catch(() => null);
        if (!dstStat || dstStat.size !== srcStat.size || Math.trunc(dstStat.mtimeMs) !== Math.trunc(srcStat.mtimeMs)) {
          await mkdir(dirname(dstAbs), { recursive: true });
          await copyFile(srcAbs, dstAbs);
        }
        const finalStat = await stat(dstAbs);
        await utimes(srcAbs, finalStat.atime, finalStat.mtime).catch(() => {});
        changed.push(rel);
      } catch { /* ignore merge errors */ }
    }
    const deleted: string[] = [];
    for (const [rel, fp] of baseline) {
      if (current.has(rel)) continue;
      const dstAbs = resolve(userRoot, rel.split("/").join(sep));
      if (!(dstAbs === userRoot || dstAbs.startsWith(userRoot + sep))) continue;
      try {
        const st = await stat(dstAbs).catch(() => null);
        if (st && statFingerprint(st) === fp) {
          await rm(dstAbs, { force: true });
          deleted.push(rel);
        }
      } catch { /* ignore */ }
    }
    changed.sort();
    deleted.sort();
    return { changed, deleted };
  }

  async resolveSafe(userId: string, rel: string): Promise<string> {
    const root = resolve(this.workspaceRoot(userId));
    const abs = resolve(root, rel.split("/").join(sep));
    if (!(abs === root || abs.startsWith(root + sep))) throw new HttpError(400, "INVALID_PATH", "Path escapes workspace");
    const rootReal = await realpath(root).catch(() => root);
    // Verify nearest existing ancestor does not resolve outside the workspace (symlink escape).
    let probe = abs;
    for (;;) {
      try {
        const real = await realpath(probe);
        if (!(real === rootReal || real.startsWith(rootReal + sep))) throw new HttpError(400, "INVALID_PATH", "Path escapes workspace");
        break;
      } catch (e) {
        if (e instanceof HttpError) throw e;
        const parent = dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
    return abs;
  }

  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }
  private auditHost(user: UserPublic, action: string, path: string, detail: Record<string, unknown>) {
    try { this.audit?.log(user, action, "host_file", path, detail); } catch { /* ignore */ }
  }
  private get requireManager(): (rc: RouteContext) => Promise<UserPublic> {
    return (this.ctx as any).auth.requireManager.bind((this.ctx as any).auth);
  }
  protectedRoots(): string[] {
    const roots = [resolve(process.cwd()), resolve(this.db.dataDir)];
    const real = roots.map((r) => r.replace(/[\\/]+$/, ""));
    return Array.from(new Set(real));
  }
  private isInside(child: string, parent: string): boolean {
    const c = IS_WINDOWS ? child.toLowerCase() : child;
    const p = IS_WINDOWS ? parent.toLowerCase() : parent;
    if (c === p) return true;
    const rel = relative(p, c);
    return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
  }
  isProtectedPath(target: string): boolean {
    const abs = resolve(target);
    return this.protectedRoots().some((root) => this.isInside(abs, root));
  }
  assertHostPath(user: UserPublic, raw: string, allowDir: boolean): string {
    const s = String(raw || "").trim();
    if (!s) throw new HttpError(400, "VALIDATION_ERROR", "path is required");
    if (!isAbsolute(s)) throw new HttpError(400, "INVALID_PATH", "Absolute path is required");
    const abs = resolve(s);
    if (user.role !== "superadmin" && this.isProtectedPath(abs)) {
      throw new HttpError(403, "PROTECTED_PATH", "The Nexus installation directory is restricted to superadmin");
    }
    void allowDir;
    return abs;
  }
  hostRoots(): Array<{ name: string; path: string }> {
    if (IS_WINDOWS) {
      const out: Array<{ name: string; path: string }> = [];
      for (let i = 65; i <= 90; i++) {
        const p = `${String.fromCharCode(i)}:\\`;
        try { if (existsSync(p)) out.push({ name: `${String.fromCharCode(i)}:`, path: p }); } catch { /* ignore */ }
      }
      return out;
    }
    const home = homedir();
    return [...(home && home !== "/" ? [{ name: "主目录", path: home }] : []), { name: "根目录 /", path: "/" }];
  }
  async hostList(user: UserPublic, dir: string): Promise<FileEntry[]> {
    const st = await stat(dir).catch(() => null);
    if (!st) throw new HttpError(404, "PATH_NOT_FOUND", "Path not found");
    if (!st.isDirectory()) throw new HttpError(400, "NOT_A_DIRECTORY", "Path is not a directory");
    const entries = await readdir(dir, { withFileTypes: true }).catch(e => { throw fileError(e, "读取目录"); });
    const out: FileEntry[] = [];
    for (const ent of entries) {
      const abs = join(dir, ent.name);
      if (user.role !== "superadmin" && this.isProtectedPath(abs)) continue;
      let info;
      try { info = await stat(abs); } catch { continue; }
      out.push({ name: ent.name, path: abs, type: ent.isDirectory() ? "dir" : "file", size: ent.isFile() ? info.size : 0, mtimeMs: info.mtimeMs });
    }
    out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return out;
  }
  // Walk on the device that owns the files. Yield between directories even when
  // nothing matches so a sparse search can return progress before an RPC timeout.
  private async *walkNames(root: string, dirPath: string, query: string, workspace: boolean, restricted: boolean): AsyncGenerator<FileEntry | null> {
    const pending = [root];
    while (pending.length) {
      const dir = pending.pop()!;
      let children;
      try {
        const actual = await realpath(dir);
        if (actual !== dir || (restricted && this.isProtectedPath(actual))) continue;
        children = await readdir(dir, { withFileTypes: true });
      } catch (e) {
        if (dir === root) throw fileError(e, "搜索目录");
        yield null;
        continue;
      }
      for (const child of children) {
        if (!child.isDirectory() && !child.isFile()) continue;
        const absolute = join(dir, child.name);
        if (restricted && this.isProtectedPath(absolute)) continue;
        if (child.isDirectory()) pending.push(absolute);
        if (!child.name.toLowerCase().includes(query)) continue;
        const info = await lstat(absolute).catch(() => null);
        if (!info || (!info.isFile() && !info.isDirectory())) continue;
        const localPath = join(dirPath, relative(root, absolute));
        const path = workspace ? localPath.split(sep).join("/") : localPath;
        yield { path, name: child.name, type: info.isDirectory() ? "dir" : "file", size: info.isFile() ? info.size : 0, mtimeMs: info.mtimeMs };
      }
      yield null;
    }
  }

  async searchPage(body: unknown, user: UserPublic, workspace: boolean) {
    if (!isRecord(body) || typeof body.path !== "string") throw new HttpError(400, "INVALID_PATH", "请选择搜索目录");
    const query = asString(body.query, "query", { min: 1, max: 512 }).trim().toLowerCase();
    if (!query) throw new HttpError(400, "INVALID_QUERY", "请输入文件名");
    const dir = workspace ? normalizeRelPath(body.path) : this.assertHostPath(user, body.path, true);
    const key = JSON.stringify([workspace, user.id, user.role, dir, query]);
    let walk: AsyncGenerator<FileEntry | null>;
    if (body.cursor) {
      const cursor = String(body.cursor);
      const saved = this.searches.get(cursor);
      if (!saved || saved.key !== key) throw new HttpError(409, "SEARCH_EXPIRED", "搜索已过期，请重新搜索");
      clearTimeout(saved.timer);
      this.searches.delete(cursor);
      walk = saved.walk;
    } else {
      const abs = workspace ? await this.resolveSafe(user.id, dir) : dir;
      const root = await realpath(abs).catch(e => { throw fileError(e, "搜索目录"); });
      if (!workspace) this.assertHostPath(user, root, true);
      walk = this.walkNames(root, dir, query, workspace, !workspace && user.role !== "superadmin");
    }
    const entries: FileEntry[] = [];
    const deadline = Date.now() + 900;
    do {
      const next = await walk.next();
      if (next.done) return { entries, cursor: null };
      if (next.value) entries.push(next.value);
    } while (entries.length < 250 && Date.now() < deadline);
    if (this.searches.size >= 32) {
      const oldest = this.searches.keys().next().value!;
      clearTimeout(this.searches.get(oldest)!.timer);
      this.searches.delete(oldest);
    }
    const cursor = randomToken(24);
    const timer = setTimeout(() => this.searches.delete(cursor), 120000);
    timer.unref();
    this.searches.set(cursor, { key, walk, timer });
    return { entries, cursor };
  }

  searchForPeer(body: unknown, peer: string) {
    return this.searchPage(body, { id: peer, role: "superadmin" } as UserPublic, false);
  }
  hostListRootsForPeer() { return this.hostRoots(); }
  async hostListForPeer(dir: string) {
    const d = resolve(String(dir || (IS_WINDOWS ? "C:\\" : "/")));
    return { path: d, entries: await this.hostList({ id: "peer", role: "superadmin" } as any, d), writable: await writableDirectory(d) };
  }
  async hostReadTextForPeer(target: string) {
    const abs = resolve(target);
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
    if (st.size > MAX_TEXT_BYTES) throw new HttpError(413, "FILE_TOO_LARGE", "File too large");
    return { path: abs, size: st.size, mime: mimeFor(abs), content: await readFile(abs, "utf8") };
  }
  async hostReadBase64ForPeer(target: string) {
    const abs = resolve(target);
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
    if (st.size > 8 * 1024 * 1024) throw new HttpError(413, "FILE_TOO_LARGE", "Remote file exceeds 8MB");
    const data = await readFile(abs);
    return { path: abs, size: st.size, mime: mimeFor(abs), dataBase64: data.toString("base64") };
  }
  async hostArchiveBase64ForPeer(target: string) {
    const abs = resolve(String(target || ""));
    const st = await stat(abs).catch(() => null);
    if (!st) throw new HttpError(404, "PATH_NOT_FOUND", "Path not found");
    if (st.isDirectory()) {
      const folderName = basename(abs) || "folder";
      const entries: Array<{ name: string; data: Buffer }> = [];
      await collectDirZipEntries(abs, folderName, entries, { bytes: 0, count: 0 });
      const zip = createZipBuffer(entries);
      if (zip.length > MAX_REMOTE_ARCHIVE_BYTES) throw new HttpError(413, "ARCHIVE_TOO_LARGE", "Remote archive exceeds 32MB");
      return { path: abs, name: `${folderName}.zip`, mime: "application/zip", size: zip.length, dataBase64: zip.toString("base64") };
    }
    if (st.isFile()) {
      if (st.size > MAX_REMOTE_ARCHIVE_BYTES) throw new HttpError(413, "FILE_TOO_LARGE", "Remote file exceeds 32MB");
      const data = await readFile(abs);
      return { path: abs, name: basename(abs), mime: mimeFor(abs), size: data.length, dataBase64: data.toString("base64") };
    }
    throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
  }
  async hostWriteForPeer(target: string, content: string) {
    const abs = resolve(target);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
    return { ok: true, path: abs };
  }
  async hostMkdirForPeer(target: string) {
    const abs = resolve(target);
    await mkdir(abs, { recursive: true });
    return { ok: true, path: abs };
  }
  async hostDeleteForPeer(target: string, recursive: boolean) {
    const abs = resolve(target);
    if (dirname(abs) === abs) throw new HttpError(400, "INVALID_PATH", "Cannot delete a filesystem root");
    await rm(abs, { recursive, force: false });
    return { ok: true, path: abs };
  }
  async hostMoveForPeer(from: string, to: string) {
    const f = resolve(from), t = resolve(to);
    await mkdir(dirname(t), { recursive: true });
    await rename(f, t);
    return { ok: true, from: f, to: t };
  }
  async hostUploadForPeer(target: string, dataBase64: string) {
    const abs = resolve(target);
    const raw = Buffer.from(String(dataBase64 || "").replace(/^data:[^,]*,/, ""), "base64");
    if (!raw.length) throw new HttpError(400, "VALIDATION_ERROR", "dataBase64 is required");
    if (raw.length > MAX_UPLOAD_BYTES) throw new HttpError(413, "FILE_TOO_LARGE", "Upload exceeds 32MB limit");
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, raw);
    return { ok: true, path: abs, size: raw.length };
  }

  async list(userId: string, rel = ""): Promise<FileEntry[]> {
    const abs = await this.resolveSafe(userId, rel);
    const st = await stat(abs).catch(() => null);
    if (!st) throw new HttpError(404, "PATH_NOT_FOUND", "Path not found");
    if (!st.isDirectory()) throw new HttpError(400, "NOT_A_DIRECTORY", "Path is not a directory");
    const dirEntries = await readdir(abs, { withFileTypes: true });
    const out: FileEntry[] = [];
    for (const ent of dirEntries) {
      if (ent.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      let info;
      try {
        info = await stat(join(abs, ent.name));
      } catch {
        continue;
      }
      out.push({
        name: ent.name,
        path: childRel,
        type: ent.isDirectory() ? "dir" : "file",
        size: ent.isFile() ? info.size : 0,
        mtimeMs: info.mtimeMs,
      });
    }
    // Newest first so newly generated/modified files appear at the top of workspace management.
    out.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return out;
  }

  async readText(userId: string, rel: string): Promise<{ path: string; size: number; content: string; mime: string }> {
    const abs = await this.resolveSafe(userId, rel);
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "File not found");
    if (st.size > MAX_TEXT_BYTES) throw new HttpError(413, "FILE_TOO_LARGE", "File is too large to open as text");
    const content = await readFile(abs, "utf8");
    return { path: rel, size: st.size, content, mime: mimeFor(rel) };
  }

  async writeText(userId: string, rel: string, content: string): Promise<{ path: string; size: number }> {
    const abs = await this.resolveSafe(userId, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
    const st = await stat(abs);
    return { path: rel, size: st.size };
  }

  async saveUpload(userId: string, rel: string, buf: Buffer): Promise<{ path: string; size: number; mime: string }> {
    const abs = await this.resolveSafe(userId, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, buf);
    return { path: rel, size: buf.length, mime: mimeFor(rel) };
  }

  async createSnapshot(userId: string, label = ""): Promise<{ id: string; fileCount: number; totalBytes: number; createdAt: string }> {
    const root = resolve(this.workspaceRoot(userId));
    const objectsDir = join(this.db.dataDir, "snapshots", userId, "objects");
    await mkdir(objectsDir, { recursive: true });
    const files: Array<{ path: string; hash: string; size: number; mode: number }> = [];
    let totalBytes = 0;

    const walk = async (dirAbs: string, relDir: string): Promise<void> => {
      const entries = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          if (isSkippedDir(dirAbs, ent.name)) continue;
          await walk(join(dirAbs, ent.name), relDir ? `${relDir}/${ent.name}` : ent.name);
        } else if (ent.isFile()) {
          const abs = join(dirAbs, ent.name);
          const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
          const st = await stat(abs).catch(() => null);
          if (!st) continue;
          if (st.size > 64 * 1024 * 1024) continue;
          let hash: string;
          const cached = this.hashCache.get(abs);
          if (cached && cached.size === st.size && Math.trunc(cached.mtimeMs) === Math.trunc(st.mtimeMs)) {
            hash = cached.hash;
          } else {
            const buf = await readFile(abs);
            hash = createHash("sha256").update(buf).digest("hex");
            this.hashCache.set(abs, { size: st.size, mtimeMs: st.mtimeMs, hash });
          }
          const objPath = join(objectsDir, hash);
          if (!existsSync(objPath)) {
            const buf = await readFile(abs).catch(() => null);
            if (buf) await writeFile(objPath, buf);
          }
          files.push({ path: rel, hash, size: st.size, mode: st.mode & 0o777 });
          totalBytes += st.size;
        }
      }
    };
    await walk(root, "");

    const id = newId("snp");
    const now = nowIso();
    this.db.transaction(() => {
      this.db.run("INSERT INTO workspace_snapshots (id, user_id, label, file_count, total_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, userId, label, files.length, totalBytes, now);
      for (const f of files) {
        this.db.run("INSERT INTO workspace_snapshot_files (snapshot_id, path, hash, size, mode) VALUES (?, ?, ?, ?, ?)", id, f.path, f.hash, f.size, f.mode);
      }
    });
    return { id, fileCount: files.length, totalBytes, createdAt: now };
  }

  /** Resolve a workspace file's public info (name/mime/size) for message context blocks. */
  async workspaceFileInfo(userId: string, rel: string): Promise<{ path: string; name: string; mime: string; size: number }> {
    const relNorm = normalizeRelPath(rel, { allowEmpty: false });
    const abs = await this.resolveSafe(userId, relNorm);
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw new HttpError(404, "FILE_NOT_FOUND", `Workspace file not found: ${relNorm}`);
    return { path: relNorm, name: basename(relNorm), mime: mimeFor(relNorm), size: st.size };
  }

  /** Read textual workspace file content to use as # file context (empty string for binary/too large files). */
  async readContextText(userId: string, rel: string, maxChars = 20000): Promise<string> {
    const relNorm = normalizeRelPath(rel, { allowEmpty: false });
    const abs = await this.resolveSafe(userId, relNorm);
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile() || st.size > MAX_TEXT_BYTES) return "";
    const mime = mimeFor(relNorm);
    const textual = mime.startsWith("text/") || /\.(json|jsonc|js|mjs|cjs|ts|tsx|jsx|py|md|markdown|css|xml|yml|yaml|toml|ini|log|sh|ps1|sql|csv|svg)$/i.test(relNorm) || mime.includes("json") || mime.includes("xml");
    if (!textual) return "";
    try {
      let text = await readFile(abs, "utf8");
      if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…（已截断，共 ${st.size} 字节）`;
      return text;
    } catch {
      return "";
    }
  }

  /** Flat recursive list of files in a user's workspace for # context pickers. */
  async listWorkspaceFiles(userId: string, q = "", limit = 300): Promise<Array<{ name: string; path: string; size: number; mtimeMs: number }>> {
    const root = resolve(this.workspaceRoot(userId));
    const needle = String(q || "").trim().toLowerCase();
    const out: Array<{ name: string; path: string; size: number; mtimeMs: number }> = [];
    const walk = async (dirAbs: string, relDir: string): Promise<void> => {
      const entries = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          if (isSkippedDir(dirAbs, ent.name)) continue;
          await walk(join(dirAbs, ent.name), relDir ? `${relDir}/${ent.name}` : ent.name);
        } else if (ent.isFile()) {
          const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
          if (needle && !rel.toLowerCase().includes(needle)) continue;
          const st = await stat(join(dirAbs, ent.name)).catch(() => null);
          if (!st) continue;
          out.push({ name: ent.name, path: rel, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
    };
    await walk(root, "");
    out.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.path.localeCompare(b.path));
    return out.slice(0, limit);
  }

  /** Scan all version-tracked files in a user's workspace (same rules as snapshots). */
  async scanWorkspaceFiles(userId: string): Promise<Array<{ path: string; hash: string; size: number; mode: number }>> {
    const root = resolve(this.workspaceRoot(userId));
    const files: Array<{ path: string; hash: string; size: number; mode: number }> = [];
    const walk = async (dirAbs: string, relDir: string): Promise<void> => {
      const entries = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          if (isSkippedDir(dirAbs, ent.name)) continue;
          await walk(join(dirAbs, ent.name), relDir ? `${relDir}/${ent.name}` : ent.name);
        } else if (ent.isFile()) {
          const abs = join(dirAbs, ent.name);
          const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
          const st = await stat(abs).catch(() => null);
          if (!st) continue;
          if (st.size > 64 * 1024 * 1024) continue;
          let hash: string;
          const cached = this.hashCache.get(abs);
          if (cached && cached.size === st.size && Math.trunc(cached.mtimeMs) === Math.trunc(st.mtimeMs)) {
            hash = cached.hash;
          } else {
            const buf = await readFile(abs);
            hash = createHash("sha256").update(buf).digest("hex");
            this.hashCache.set(abs, { size: st.size, mtimeMs: st.mtimeMs, hash });
          }
          files.push({ path: rel, hash, size: st.size, mode: st.mode & 0o777 });
        }
      }
    };
    await walk(root, "");
    return files;
  }

  /** Copy one workspace-relative file from one user's workspace into another user's workspace. */
  async stageLiveFile(userId:string,key:string,rel:string) {
    const file=normalizeRelPath(rel,{allowEmpty:false});
    const src=await this.resolveSafe(userId,file);
    const root=resolve(this.sessionWorkspaceRoot(userId,key));
    const dest=resolve(root,file);
    if (!dest.startsWith(root+sep)) throw new Error('Invalid destination');
    for (let dir=dirname(dest);dir!==root;dir=dirname(dir)) {
      if ((await lstat(dir).catch(()=>null))?.isSymbolicLink()) throw new Error('Invalid directory');
    }
    await mkdir(dirname(dest),{recursive:true});
    // Never overwrite a file already edited by this run.
    await copyFile(src,dest,1).catch(e=>{if(e.code!=='EEXIST') throw e;});
  }

  async copyFileToWorkspace(fromUserId: string, toUserId: string, rel: string, exclusive=false): Promise<void> {
    const relNorm = normalizeRelPath(rel, { allowEmpty: false });
    const fromAbs = await this.resolveSafe(fromUserId, relNorm);
    const toAbs = await this.resolveSafe(toUserId, relNorm);
    const buf = await readFile(fromAbs);
    await mkdir(dirname(toAbs), { recursive: true });
    await writeFile(toAbs, buf, {flag:exclusive?'wx':'w'});
  }

  listSnapshots(userId: string, limit = 100): Array<{ id: string; label: string; fileCount: number; totalBytes: number; createdAt: string }> {
    return this.db.all<any>("SELECT * FROM workspace_snapshots WHERE user_id = ? ORDER BY created_at DESC LIMIT ?", userId, limit).map((r) => ({
      id: String(r.id),
      label: String(r.label || ""),
      fileCount: Number(r.file_count || 0),
      totalBytes: Number(r.total_bytes || 0),
      createdAt: String(r.created_at),
    }));
  }

  async restoreSnapshot(userId: string, snapshotId: string): Promise<{ snapshots: string; restored: number; removed: number }> {
    const snap = this.db.get<any>("SELECT * FROM workspace_snapshots WHERE id = ? AND user_id = ?", snapshotId, userId);
    if (!snap) throw new HttpError(404, "SNAPSHOT_NOT_FOUND", "Snapshot not found");
    const rows = this.db.all<any>("SELECT * FROM workspace_snapshot_files WHERE snapshot_id = ?", snapshotId);
    const wanted = new Set(rows.map((r) => String(r.path)));
    const root = resolve(this.workspaceRoot(userId));
    for (const k of this.hashCache.keys()) {
      if (k === root || k.startsWith(root + sep)) this.hashCache.delete(k);
    }
    const objectsDir = join(this.db.dataDir, "snapshots", userId, "objects");
    let removed = 0;
    let restored = 0;
    const prune = async (dirAbs: string, relDir: string): Promise<void> => {
      const entries = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        const abs = join(dirAbs, ent.name);
        if (ent.isDirectory()) {
          if (isSkippedDir(dirAbs, ent.name)) continue;
          await prune(abs, rel);
        } else if (ent.isFile() && !wanted.has(rel)) {
          await rm(abs, { force: true });
          removed++;
        }
      }
    };
    await prune(root, "");
    for (const r of rows) {
      const abs = resolve(root, String(r.path).split("/").join(sep));
      if (!(abs === root || abs.startsWith(root + sep))) continue;
      await mkdir(dirname(abs), { recursive: true });
      await copyFile(join(objectsDir, String(r.hash)), abs);
      restored++;
    }
    return { snapshots: snapshotId, restored, removed };
  }
}

export default FilesService;
