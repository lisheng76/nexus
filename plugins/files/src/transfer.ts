import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, lstatSync, renameSync } from "node:fs";
import { access, lstat, mkdir, open, readdir, realpath, rm, rmdir, unlink, utimes } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { HttpError } from "@nexus/core";

const CHUNK = 512 * 1024;
type Op = "destination" | "info" | "read" | "write" | "mkdir" | "digest" | "publish" | "discard" | "remove";
type Request = { op: Op; root: string; rel?: string; offset?: number; data?: string; name?: string; digest?: string; mode?: number; mtimeMs?: number };
type Result = { size?: number; children?: string[]; data?: string; digest?: string; name?: string; mode?: number; mtimeMs?: number };
export type Endpoint = { root: string; run: (request: Request) => Promise<Result> };
const invalid = () => new HttpError(400, "INVALID_TRANSFER", "路径无效，不能复制到自身或子目录，也不支持符号链接和特殊文件");
const changed = () => new HttpError(409, "FILE_CHANGED", "文件发生变化或校验失败，已停止传输");

function checkName(name: string) {
  if (!name || /[\\/\0:]/.test(name) || name === "." || name === ".." || (process.platform === "win32" && /[. ]$/.test(name))) throw invalid();
}

async function inspect(file: string) {
  const st = await lstat(file);
  if (!st.isFile() && !st.isDirectory()) throw invalid();
  return st;
}

// Include names and empty directories in a deterministic tree digest.
async function digest(file: string, guard: (file: string) => void): Promise<string> {
  guard(file);
  const hash = createHash("sha256");
  if ((await inspect(file)).isDirectory()) {
    hash.update("dir");
    for (const name of (await readdir(file)).sort()) {
      checkName(name);
      hash.update(JSON.stringify([name, await digest(join(file, name), guard)]));
    }
  } else {
    hash.update("file");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
  }
  return hash.digest("hex");
}

function available(dir: string, name: string) {
  const ext = extname(name), stem = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 10000; i++) {
    const next = i ? `${stem} (${i})${ext}` : name;
    if (!lstatSync(join(dir, next), { throwIfNoEntry: false })) return next;
  }
  throw new HttpError(409, "NAME_CONFLICT", "同名文件过多");
}

export async function writableDirectory(path: string) {
  return access(path, constants.W_OK | constants.X_OK).then(() => true, () => false);
}

export function fileError(error: unknown, operation: string): HttpError {
  if (error instanceof HttpError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  switch (code) {
    case "EACCES": case "EPERM": case "EROFS":
      return new HttpError(403, "FILE_PERMISSION_DENIED", `${operation}失败，系统账号权限不足或目录只读。请切换到主目录或其他有权限的目录。`);
    case "ENOENT": case "ENOTDIR": return new HttpError(404, "PATH_NOT_FOUND", `${operation}失败，文件或目录不存在，请刷新列表。`);
    case "ENOSPC": case "EDQUOT": return new HttpError(507, "DISK_FULL", `${operation}失败，磁盘空间或配额不足。`);
    case "EBUSY": case "EEXIST": return new HttpError(409, "FILE_BUSY", `${operation}失败，文件已存在或正被占用。`);
    default: return new HttpError(409, "FILE_OPERATION_FAILED", `${operation}失败，请检查路径及设备状态。`);
  }
}

export async function transferStep(req: Request, guard: (file: string) => void = () => {}): Promise<Result> {
  try { return await runStep(req, guard); }
  catch (e) {
    const operation = ["write", "mkdir", "destination", "publish", "discard"].includes(req?.op) ? "写入目标目录" : req?.op === "remove" ? "移除源文件" : "读取源文件";
    throw fileError(e, operation);
  }
}

async function runStep(req: Request, guard: (file: string) => void): Promise<Result> {
  if (!req || typeof req.root !== "string" || !isAbsolute(req.root)) throw invalid();
  const root = resolve(req.root);
  const parts = req.rel ? req.rel.split("/") : [];
  parts.forEach(checkName);
  const path = join(root, ...parts);
  const check = async (file: string) => {
    guard(file);
    const actual = await realpath(file);
    guard(actual);
    if (relative(file, actual)) throw invalid();
  };
  await check(req.op === "destination" ? path : dirname(path));
  guard(path);
  const offset = req.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw invalid();
  const temporary = /^\.nexus-transfer-[0-9a-f-]{36}$/.test(parts[0] || "");
  switch (req.op) {
    case "destination":
      if (!(await inspect(path)).isDirectory()) throw invalid();
      await access(path, constants.W_OK | constants.X_OK);
      return {};
    case "info": {
      const st = await inspect(path);
      return st.isDirectory() ? { children: (await readdir(path)).sort() } : { size: st.size, mode: st.mode & 0o777, mtimeMs: st.mtimeMs };
    }
    case "read": {
      if (!(await inspect(path)).isFile()) throw invalid();
      const fd = await open(path, "r");
      try {
        const buf = Buffer.alloc(CHUNK);
        const { bytesRead } = await fd.read(buf, 0, CHUNK, offset);
        return { data: buf.subarray(0, bytesRead).toString("base64") };
      } finally { await fd.close(); }
    }
    case "mkdir":
      if (!temporary) throw invalid();
      await mkdir(path, { mode: 0o700 });
      return {};
    case "write": {
      if (!temporary || typeof req.data !== "string") throw invalid();
      const buf = Buffer.from(req.data, "base64");
      if (buf.length > CHUNK || (offset && (await inspect(path)).size !== offset)) throw changed();
      const fd = await open(path, offset ? "a" : "wx", 0o600 | ((req.mode ?? 0) & 0o177));
      try { await fd.writeFile(buf); } finally { await fd.close(); }
      if (typeof req.mtimeMs === "number") await utimes(path, new Date(), new Date(req.mtimeMs));
      return {};
    }
    case "digest": return { digest: await digest(path, guard) };
    case "publish": {
      if (!temporary || parts.length !== 1 || !req.name) throw invalid();
      checkName(req.name);
      if (await digest(path, guard) !== req.digest) throw changed();
      // No await between choosing a free name and publishing concurrent pastes.
      const name = available(root, req.name);
      guard(join(root, name));
      renameSync(path, join(root, name));
      return { name };
    }
    case "discard":
      if (!temporary || parts.length !== 1) throw invalid();
      await rm(path, { recursive: true, force: true });
      return {};
    case "remove":
      if (dirname(path) === path || !req.digest) throw invalid();
      if ((await inspect(path)).isDirectory()) await rmdir(path);
      else {
        if (await digest(path, guard) !== req.digest) throw changed();
        await unlink(path);
      }
      return {};
    default: throw invalid();
  }
}

export async function transfer(source: Endpoint, destination: Endpoint, cut: boolean, sameDevice: boolean, options: { name?: string; maxBytes?: number; maxBytesMessage?: string } = {}) {
  const src = source.root, dst = destination.root;
  const name = options.name ?? (src.split(/[\\/]/).pop() || "");
  checkName(name);
  if ([src, dst].some(path => path.split(/[\\/]/).some(part => part === ".." || part === "."))) throw invalid();
  if (sameDevice) {
    const clean = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
    const [a, b] = [src, dst].map(s => /^[A-Za-z]:/.test(s) ? clean(s).toLowerCase() : clean(s));
    if (a === b || b.startsWith(a + "/")) throw invalid();
    if (cut && a.slice(0, a.lastIndexOf("/")) === b) return { name, unchanged: true };
  }
  await destination.run({ op: "destination", root: dst });
  const stage = `.nexus-transfer-${randomUUID()}`;
  const removals: Request[] = [];
  let totalBytes = 0;
  const checkSize = (bytes: number) => {
    totalBytes += bytes;
    if (options.maxBytes !== undefined && totalBytes > options.maxBytes) {
      throw new HttpError(413, "FILE_TOO_LARGE", options.maxBytesMessage || "远程传输文件超过大小限制");
    }
  };
  const copy = async (rel: string): Promise<string> => {
    const from = { root: src, rel }, to = { root: dst, rel: rel ? `${stage}/${rel}` : stage };
    const info = await source.run({ op: "info", ...from });
    const hash = createHash("sha256");
    if (Array.isArray(info.children)) {
      await destination.run({ op: "mkdir", ...to });
      hash.update("dir");
      for (const child of info.children.sort()) {
        checkName(child);
        if (child === stage) throw invalid();
        hash.update(JSON.stringify([child, await copy(rel ? `${rel}/${child}` : child)]));
      }
    } else {
      if (typeof info.size !== "number" || !Number.isSafeInteger(info.size) || info.size < 0) throw changed();
      checkSize(info.size);
      hash.update("file");
      let offset = 0;
      do {
        const { data } = await source.run({ op: "read", ...from, offset });
        if (typeof data !== "string") throw changed();
        const buf = Buffer.from(data, "base64");
        if ((!buf.length && info.size) || offset + buf.length > info.size) throw changed();
        hash.update(buf);
        const mtimeMs = offset + buf.length === info.size ? info.mtimeMs : undefined;
        await destination.run({ op: "write", ...to, offset, data, mode: info.mode, mtimeMs });
        offset += buf.length;
      } while (offset < info.size);
    }
    const digest = hash.digest("hex");
    if (cut) removals.push({ op: "remove", ...from, digest });
    return digest;
  };
  let published: string | undefined;
  try {
    const digest = await copy("");
    if ((await source.run({ op: "digest", root: src })).digest !== digest) throw changed();
    published = (await destination.run({ op: "publish", root: dst, rel: stage, name, digest })).name;
    if (!published) throw changed();
    if (cut) {
      try {
        for (const req of removals) await source.run(req);
      } catch { return { name: published, warning: "已复制并校验，但源文件未能全部移除，请检查原目录。" }; }
    }
    return { name: published };
  } finally {
    if (!published) await destination.run({ op: "discard", root: dst, rel: stage }).catch(() => {});
  }
}
