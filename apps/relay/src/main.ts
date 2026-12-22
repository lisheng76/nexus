import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

type RelayDevice = {
  id: string;
  name: string;
  address: string;
  port: number;
  publicKey: string;
  tokenHash: string;
  observedIp: string;
  lastSeen: number;
  ws?: Duplex;
};

const PORT = Number(process.env.RELAY_PORT || process.env.PORT || 40963);
const HOST = process.env.RELAY_HOST || "0.0.0.0";
const MAX_BODY = 24 * 1024 * 1024;
const ONLINE_MS = 30_000;
const INBOX_LIMIT = 200;

const devices = new Map<string, RelayDevice>();
const inbox = new Map<string, Array<Record<string, unknown>>>();

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}
function observedIp(req: IncomingMessage): string {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const raw = fwd || req.socket.remoteAddress || "";
  return raw.replace(/^::ffff:/, "");
}
function json(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
  res.end(body);
}
function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const parsed = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
      } catch { reject(new Error("invalid JSON")); }
    });
    req.on("error", reject);
  });
}
function authDevice(req: IncomingMessage, deviceId: string, token: string): RelayDevice | null {
  if (!deviceId || !token) return null;
  const dev = devices.get(deviceId);
  if (!dev) return null;
  if (dev.tokenHash !== sha256(token)) return null;
  dev.lastSeen = Date.now();
  return dev;
}
function deviceView(d: RelayDevice, requesterIp: string) {
  return {
    id: d.id,
    name: d.name,
    address: d.address,
    port: d.port,
    publicKey: d.publicKey,
    observedIp: d.observedIp,
    online: Date.now() - d.lastSeen <= ONLINE_MS,
    lastSeen: new Date(d.lastSeen).toISOString(),
    directCandidates: [d.address, d.observedIp ? `http://${d.observedIp}:${d.port || 8091}` : ""].filter(Boolean),
    requesterIp,
  };
}

function wsSend(ws: Duplex, text: string): void {
  try {
    const payload = Buffer.from(text, "utf8");
    let header: Buffer;
    if (payload.length < 126) header = Buffer.from([0x81, payload.length]);
    else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
    ws.write(Buffer.concat([header, payload]));
  } catch { /* ignore */ }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      json(res, 200, { ok: true, name: "nexus-relay", devices: devices.size, online: Array.from(devices.values()).filter((d) => Date.now() - d.lastSeen <= ONLINE_MS).length });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/register") {
      const body = await readJson(req);
      const id = String(body.deviceId || "").trim();
      const name = String(body.name || id).slice(0, 120);
      const address = String(body.address || "").slice(0, 300);
      const port = Number(body.port) || 8091;
      const publicKey = String(body.publicKey || "").slice(0, 4000);
      const token = String(body.token || "");
      if (!/^[a-zA-Z0-9_-]{4,120}$/.test(id) || token.length < 8 || !publicKey) {
        json(res, 400, { error: { code: "VALIDATION_ERROR", message: "deviceId, token and publicKey are required" } });
        return;
      }
      const tokenHash = sha256(token);
      const existing = devices.get(id);
      const dev: RelayDevice = {
        id, name, address, port, publicKey, tokenHash,
        observedIp: observedIp(req),
        lastSeen: Date.now(),
        ws: existing?.ws,
      };
      devices.set(id, dev);
      json(res, 200, { ok: true, deviceId: id, observedIp: dev.observedIp, relayTime: new Date().toISOString() });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/heartbeat") {
      const body = await readJson(req);
      const dev = authDevice(req, String(body.deviceId || ""), String(body.token || ""));
      if (!dev) { json(res, 401, { error: { code: "UNAUTHORIZED", message: "Unknown device or invalid token" } }); return; }
      if (body.address !== undefined) dev.address = String(body.address || "").slice(0, 300);
      if (body.name !== undefined) dev.name = String(body.name || dev.id).slice(0, 120);
      dev.observedIp = observedIp(req);
      json(res, 200, { ok: true, online: devices.size });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/devices") {
      const dev = authDevice(req, String(url.searchParams.get("deviceId") || ""), String(url.searchParams.get("token") || ""));
      if (!dev) { json(res, 401, { error: { code: "UNAUTHORIZED", message: "Unknown device or invalid token" } }); return; }
      const ip = observedIp(req);
      json(res, 200, { devices: Array.from(devices.values()).filter((d) => d.id !== dev.id).map((d) => deviceView(d, ip)) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/forward") {
      const body = await readJson(req);
      const fromId = String(req.headers["x-device-id"] || body.from || "");
      const token = String(req.headers["x-device-token"] || body.token || "");
      const dev = authDevice(req, fromId, token);
      if (!dev) { json(res, 401, { error: { code: "UNAUTHORIZED", message: "Unknown device or invalid token" } }); return; }
      const to = String(body.to || "").trim();
      const envelope = body.envelope;
      if (!to || !envelope || typeof envelope !== "object") { json(res, 400, { error: { code: "VALIDATION_ERROR", message: "to and envelope are required" } }); return; }
      const target = devices.get(to);
      if (target) {
        const queue = inbox.get(to) || [];
        queue.push(envelope as Record<string, unknown>);
        while (queue.length > INBOX_LIMIT) queue.shift();
        inbox.set(to, queue);
        if (target.ws) wsSend(target.ws, JSON.stringify({ type: "envelope", envelope }));
      }
      json(res, 200, { ok: true, delivered: !!target });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/inbox") {
      const id = String(url.searchParams.get("deviceId") || "");
      const token = String(url.searchParams.get("token") || "");
      const dev = authDevice(req, id, token);
      if (!dev) { json(res, 401, { error: { code: "UNAUTHORIZED", message: "Unknown device or invalid token" } }); return; }
      const messages = inbox.get(id) || [];
      inbox.delete(id);
      json(res, 200, { messages });
      return;
    }
    json(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
  } catch (e) {
    json(res, 500, { error: { code: "RELAY_ERROR", message: String((e as Error)?.message || e) } });
  }
});

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (url.pathname !== "/ws") { socket.destroy(); return; }
  const dev = authDevice(req, String(url.searchParams.get("deviceId") || ""), String(url.searchParams.get("token") || ""));
  if (!dev) { socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); return; }
  const key = String(req.headers["sec-websocket-key"] || "");
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  dev.ws = socket;
  socket.on("close", () => { if (dev.ws === socket) dev.ws = undefined; });
  socket.on("error", () => { if (dev.ws === socket) dev.ws = undefined; });
  socket.on("data", (buf) => {
    // Minimal client frame handling: respond to close/ping; ignore other frames.
    if (!buf.length) return;
    const opcode = buf[0] & 0x0f;
    if (opcode === 0x8) { try { socket.end(); } catch { /* ignore */ } }
    else if (opcode === 0x9) { try { socket.write(Buffer.from([0x8a, 0x00])); } catch { /* ignore */ } }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Nexus Relay listening on http://${HOST}:${PORT}`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
