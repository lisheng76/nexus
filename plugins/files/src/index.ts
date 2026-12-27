import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { Context, Service } from "@deepseek-ai/cordis";
import type { UserPublic } from "@nexus/contracts";
import { HttpError, asString, isRecord, newId, nowIso, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

declare module "@deepseek-ai/cordis" {
  interface Context {
    files: FilesService;
  }
}

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
}

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
const SNAPSHOT_SKIP_DIRS = new Set([".git", "node_modules", ".nexus", ".codebuddy", "__pycache__", ".venv", "venv"]);
const ENV_DIR_RE = /^\.?venv([-_.].*)?$/i;
const IS_WINDOWS = process.platform === "win32";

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
  static inject = ["db", "http", "auth"] as string[];

  constructor(ctx: Context) {
    super(ctx, "files");
    const http = ctx.http as HttpServer;
    http.get("/api/v1/files", async (rc) => {
      const user = await this.requireUser(rc);
      const rel = normalizeRelPath(rc.query.get("path") || "");
      const entries = await this.list(user.id, rel);
      rc.sendJson(200, { path: rel, entries });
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
      rc.sendJson(201, res);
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
  private async requireUser(rc: RouteContext): Promise<UserPublic> {
    return await ((this.ctx as any).auth as AuthLike).requireUser(rc);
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
        } else if (ent.isFile()) {
          expectedFiles.add(rel);
          try {
            const s = await stat(srcAbs);
            const d = await stat(dstAbs).catch(() => null);
            if (!d || d.size !== s.size || Math.trunc(d.mtimeMs) !== Math.trunc(s.mtimeMs)) {
              await mkdir(dirname(dstAbs), { recursive: true });
              await copyFile(srcAbs, dstAbs);
              await utimes(dstAbs, s.atime, s.mtime).catch(() => {});
            }
          } catch { /* ignore sync errors */ }
        }
      }
    };
    await mirror(src, dst, "");
    const prune = async (dirAbs: string, relDir: string): Promise<void> => {
      let entries: any[] = [];
      try { entries = await readdir(dirAbs, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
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
        } else if (ent.isFile()) {
          const st = await stat(abs).catch(() => null);
          if (!st || st.size > 64 * 1024 * 1024) continue;
          out.set(rel, statFingerprint(st));
        }
      }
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

  async list(userId: string, rel = ""): Promise<FileEntry[]> {
    const abs = await this.resolveSafe(userId, rel);
    const st = await stat(abs).catch(() => null);
    if (!st) throw new HttpError(404, "PATH_NOT_FOUND", "Path not found");
    if (!st.isDirectory()) throw new HttpError(400, "NOT_A_DIRECTORY", "Path is not a directory");
    const dirEntries = await readdir(abs, { withFileTypes: true });
    const out: FileEntry[] = [];
    for (const ent of dirEntries) {
      if (ent.name === ".nexus") continue;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory() && isSkippedDir(abs, ent.name)) continue;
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
  async copyFileToWorkspace(fromUserId: string, toUserId: string, rel: string): Promise<void> {
    const relNorm = normalizeRelPath(rel, { allowEmpty: false });
    const fromAbs = await this.resolveSafe(fromUserId, relNorm);
    const toAbs = await this.resolveSafe(toUserId, relNorm);
    const buf = await readFile(fromAbs);
    await mkdir(dirname(toAbs), { recursive: true });
    await writeFile(toAbs, buf);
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
