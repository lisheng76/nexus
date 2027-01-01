import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { extname, join, normalize, resolve, sep } from "node:path";
import { Context, Service } from "@deepseek-ai/cordis";
import { HttpError, errorBody } from "./index";

declare module "@deepseek-ai/cordis" {
  interface Context {
    http: HttpServer;
  }
}

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  url: URL;
  ip: string;
  readJson<T = any>(): Promise<T>;
  sendJson(status: number, body: unknown): void;
  sendNoContent(): void;
  setCookie(name: string, value: string, opts?: { maxAge?: number; httpOnly?: boolean; sameSite?: string; path?: string }): void;
  clearCookie(name: string): void;
  getCookie(name: string): string;
}

export type RouteHandler = (ctx: RouteContext) => Promise<void> | void;

export interface UpgradeContext {
  req: IncomingMessage;
  socket: Duplex;
  head: Buffer;
  params: Record<string, string>;
  query: URLSearchParams;
  url: URL;
  ip: string;
}

export type UpgradeHandler = (ctx: UpgradeContext) => Promise<void> | void;

interface Route {
  method: string;
  segments: string[];
  handler: RouteHandler;
}

interface UpgradeRoute {
  segments: string[];
  handler: UpgradeHandler;
}

export interface HttpConfig {
  host?: string;
  port?: number;
  staticDir?: string;
  /** When provided, the same port also accepts HTTPS connections (HTTP and HTTPS multiplexed). */
  tls?: { key: string; cert: string };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function splitPath(pathname: string): string[] {
  return pathname.split("/").filter((s) => s.length > 0);
}

function matchRoute(route: Route, pathSegments: string[]): Record<string, string> | null {
  const tail = route.segments.at(-1)?.startsWith("*");
  if (tail ? pathSegments.length < route.segments.length : route.segments.length !== pathSegments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < route.segments.length; i++) {
    const rs = route.segments[i];
    const ps = pathSegments[i];
    if (tail && i === route.segments.length - 1) {
      // Preserve segment boundaries so handlers can reject encoded separators.
      params[rs.slice(1)] = pathSegments.slice(i).join("/");
    } else if (rs.startsWith(":")) {
      params[rs.slice(1)] = decodeURIComponent(ps);
    } else if (rs !== ps) {
      return null;
    }
  }
  return params;
}

export class HttpServer extends Service {
  static inject = [] as string[];
  readonly host: string;
  readonly port: number;
  readonly routes: Route[] = [];
  readonly upgradeRoutes: UpgradeRoute[] = [];
  staticDir: string;
  readonly tlsEnabled: boolean;
  private readonly tls: { key: string; cert: string } | null;
  private server: Server | import("node:net").Server | null = null;
  private listening = false;

  constructor(ctx: Context, config: HttpConfig = {}) {
    super(ctx, "http");
    this.host = config.host || process.env.NEXUS_HOST || "0.0.0.0";
    this.port = Number(config.port || process.env.NEXUS_PORT || 8091);
    this.staticDir = resolve(config.staticDir || process.env.NEXUS_WEB_DIST || join(process.cwd(), "apps/web/dist"));
    this.tls = config.tls && config.tls.key && config.tls.cert ? { key: config.tls.key, cert: config.tls.cert } : null;
    this.tlsEnabled = !!this.tls;
  }

  route(method: string, path: string, handler: RouteHandler): void {
    const m = method.toUpperCase();
    const segments = splitPath(path);
    const entry: Route = { method: m, segments, handler };
    this.routes.push(entry);
    // Tie the route lifetime to the calling plugin fiber (Cordis service tracking binds
    // `this.ctx` to the caller's context), so disposing a plugin removes its routes.
    try {
      const effect = (this.ctx as any)?.effect;
      if (typeof effect === "function") {
        effect.call(this.ctx, () => () => {
          const idx = this.routes.indexOf(entry);
          if (idx >= 0) this.routes.splice(idx, 1);
        });
      }
    } catch {
      /* best-effort cleanup */
    }
  }

  get(path: string, handler: RouteHandler): void {
    this.route("GET", path, handler);
  }
  post(path: string, handler: RouteHandler): void {
    this.route("POST", path, handler);
  }
  patch(path: string, handler: RouteHandler): void {
    this.route("PATCH", path, handler);
  }
  put(path: string, handler: RouteHandler): void {
    this.route("PUT", path, handler);
  }
  delete(path: string, handler: RouteHandler): void {
    this.route("DELETE", path, handler);
  }

  /** Register a WebSocket/HTTP protocol upgrade handler tied to the calling plugin's lifetime. */
  upgrade(path: string, handler: UpgradeHandler): void {
    const segments = splitPath(path);
    const entry: UpgradeRoute = { segments, handler };
    this.upgradeRoutes.push(entry);
    try {
      const effect = (this.ctx as any)?.effect;
      if (typeof effect === "function") {
        effect.call(this.ctx, () => () => {
          const idx = this.upgradeRoutes.indexOf(entry);
          if (idx >= 0) this.upgradeRoutes.splice(idx, 1);
        });
      }
    } catch {
      /* best-effort cleanup */
    }
  }

  setStaticDir(dir: string): void {
    this.staticDir = resolve(dir);
  }

  async listen(): Promise<{ host: string; port: number }> {
    if (this.listening && this.server) return { host: this.host, port: this.port };
    const requestListener = (req: IncomingMessage, res: ServerResponse) => {
      req.on("error", () => { /* client aborted */ });
      res.on("error", () => { /* client went away mid-response */ });
      this.handle(req, res).catch((err) => {
        this.ctx.logger.error("Unhandled request error: %s", err?.stack || err);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(errorBody("INTERNAL_ERROR", "Internal server error")));
        } else {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        }
      });
    };
    const upgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.handleUpgrade(req, socket, head).catch((err) => {
        try {
          socket.write("HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n");
        } catch { /* ignore */ }
        try {
          socket.destroy();
        } catch { /* ignore */ }
        this.ctx.logger.error("Upgrade handler error: %s", (err as any)?.stack || err);
      });
    };
    const httpServer = createServer(requestListener);
    httpServer.on("upgrade", upgradeListener);
    httpServer.on("clientError", (_err, socket) => {
      try { socket.destroy(); } catch { /* ignore */ }
    });
    const httpsServer = this.tls ? createHttpsServer({ key: this.tls.key, cert: this.tls.cert }, requestListener) : null;
    httpsServer?.on("upgrade", upgradeListener);
    httpsServer?.on("clientError", (_err, socket) => {
      try { socket.destroy(); } catch { /* ignore */ }
    });
    httpsServer?.on("tlsClientError", () => { /* ignore aborted TLS handshakes */ });

    let listenServer: Server | import("node:net").Server = httpServer;
    if (httpsServer) {
      // Multiplex plain HTTP and TLS on the configured port by peeking at the first byte.
      // 0x16 (TLS handshake record) goes to the HTTPS server, everything else to HTTP.
      listenServer = createNetServer({ pauseOnConnect: true }, (socket: Socket) => {
        // Raw net sockets have no built-in error handler; an aborted browser/proxy connection would
        // otherwise emit an unhandled ECONNRESET and crash the whole gateway process.
        socket.on("error", () => {
          try { socket.destroy(); } catch { /* ignore */ }
        });
        const onReadable = () => {
          const first = socket.read(1);
          if (!first) {
            socket.once("readable", onReadable);
            return;
          }
          try {
            socket.unshift(first);
            const target = first[0] === 0x16 ? httpsServer : httpServer;
            target.emit("connection", socket);
            socket.resume();
          } catch {
            try { socket.destroy(); } catch { /* ignore */ }
          }
        };
        socket.once("readable", onReadable);
      });
    }
    this.server = listenServer;
    await new Promise<void>((resolveListen, rejectListen) => {
      listenServer.once("error", rejectListen);
      listenServer.listen(this.port, this.host, () => {
        listenServer.removeListener("error", rejectListen);
        resolveListen();
      });
    });
    this.listening = true;
    this.ctx.effect(() => () => {
      this.listening = false;
      try {
        listenServer.close();
      } catch {
        /* ignore */
      }
      try { httpServer.close(); } catch { /* ignore */ }
      try { httpsServer?.close(); } catch { /* ignore */ }
    });
    return { host: this.host, port: this.port };
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(req.url || "/", "http://localhost");
    const segments = splitPath(url.pathname);
    const ip = String(req.headers["x-forwarded-for"] || (req.socket as any)?.remoteAddress || "").split(",")[0].trim();
    for (const route of this.upgradeRoutes) {
      const params = matchRoute({ method: "GET", segments: route.segments, handler: () => {} }, segments);
      if (!params) continue;
      await route.handler({ req, socket, head, params, query: url.searchParams, url, ip });
      return;
    }
    try {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    } catch { /* ignore */ }
    try {
      socket.destroy();
    } catch { /* ignore */ }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", "http://localhost");
    const method = (req.method || "GET").toUpperCase();
    const segments = splitPath(url.pathname);
    const cookies = parseCookies(req.headers.cookie);
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();

    for (const route of this.routes) {
      if (route.method !== method) continue;
      const params = matchRoute(route, segments);
      if (!params) continue;
      let bodyPromise: Promise<any> | null = null;
      const readJson = <T = any>(): Promise<T> => {
        if (!bodyPromise) {
          bodyPromise = new Promise<T>((resolveBody, rejectBody) => {
            const chunks: Buffer[] = [];
            let size = 0;
            const limit = (req.method==='POST'&&url.pathname==='/api/v1/files/upload'||req.method==='PUT'&&/^\/api\/v1\/skills\/[^/]+\/files$/.test(url.pathname)?44:4) * 1024 * 1024;
            req.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > limit) {
                rejectBody(new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body too large"));
                req.destroy();
                return;
              }
              chunks.push(chunk);
            });
            req.on("end", () => {
              if (!chunks.length) return resolveBody({} as T);
              try {
                const text = Buffer.concat(chunks).toString("utf8");
                resolveBody((text.trim() ? JSON.parse(text) : {}) as T);
              } catch {
                rejectBody(new HttpError(400, "INVALID_JSON", "Request body must be valid JSON"));
              }
            });
            req.on("error", (err) => rejectBody(err));
          });
        }
        return bodyPromise;
      };

      const ctx: RouteContext = {
        req,
        res,
        params,
        query: url.searchParams,
        url,
        ip,
        readJson,
        sendJson: (status, body) => {
          if (res.headersSent) return;
          const payload = JSON.stringify(body);
          res.writeHead(status, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(payload),
            "cache-control": "no-store",
          });
          res.end(payload);
        },
        sendNoContent: () => {
          if (res.headersSent) return;
          res.writeHead(204, { "cache-control": "no-store" });
          res.end();
        },
        setCookie: (name, value, opts = {}) => {
          const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${opts.path || "/"}`];
          if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
          if (opts.httpOnly !== false) parts.push("HttpOnly");
          parts.push(`SameSite=${opts.sameSite || "Lax"}`);
          if ((req.socket as any)?.encrypted || String(req.headers["x-forwarded-proto"] || "").startsWith("https")) parts.push("Secure");
          const prev = res.getHeader("set-cookie");
          const next = parts.join("; ");
          if (prev === undefined) res.setHeader("set-cookie", next);
          else if (Array.isArray(prev)) res.setHeader("set-cookie", [...prev, next]);
          else res.setHeader("set-cookie", [String(prev), next]);
        },
        clearCookie: (name) => {
          const prev = res.getHeader("set-cookie");
          const next = `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
          if (prev === undefined) res.setHeader("set-cookie", next);
          else if (Array.isArray(prev)) res.setHeader("set-cookie", [...prev, next]);
          else res.setHeader("set-cookie", [String(prev), next]);
        },
        getCookie: (name) => cookies[name] || "",
      };

      try {
        await route.handler(ctx);
      } catch (error) {
        if (res.headersSent) {
          try {
            res.end();
          } catch {
            /* ignore */
          }
          return;
        }
        if (error instanceof HttpError) {
          ctx.sendJson(error.status, errorBody(error.code, error.message, error.details));
        } else {
          // Cordis logger has no console exporter unless one is loaded; always emit to stderr too.
          const detail = (error as any)?.stack || String(error);
          this.ctx.logger.error("Route error %s %s: %s", method, url.pathname, detail);
          console.error(`[nexus] route error ${method} ${url.pathname}: ${detail}`);
          ctx.sendJson(500, errorBody("INTERNAL_ERROR", "Internal server error"));
        }
      }
      return;
    }

    if (method === "GET" && !url.pathname.startsWith("/api/")) {
      this.serveStatic(url.pathname, res);
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      const payload = JSON.stringify(errorBody("NOT_FOUND", `Route not found: ${method} ${url.pathname}`));
      res.writeHead(404, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }

  private serveStatic(pathname: string, res: ServerResponse): void {
    if (!this.staticDir || !existsSync(this.staticDir)) {
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
      res.end("Nexus web frontend is not built. Run: pnpm --filter @nexus/web build");
      return;
    }
    const root = resolve(this.staticDir);
    const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, "");
    let file = resolve(join(root, rel));
    if (!(file === root || file.startsWith(root + sep))) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    if (!existsSync(file) || statSync(file).isDirectory()) {
      file = join(root, "index.html");
    }
    if (!existsSync(file)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    const ext = extname(file).toLowerCase();
    const headers: Record<string, string> = { "content-type": MIME[ext] || "application/octet-stream" };
    if (ext === ".html") headers["cache-control"] = "no-cache";
    else if (file.includes(`${sep}assets${sep}`)) headers["cache-control"] = "public, max-age=31536000, immutable";
    res.writeHead(200, headers);
    createReadStream(file).pipe(res);
  }
}

export default HttpServer;
