import type { IncomingMessage } from "node:http";
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export interface WebSocketHandlers {
  onMessage?: (data: string | Buffer) => void;
  onClose?: (code?: number, reason?: string) => void;
  onError?: (error: Error) => void;
}

export interface WebSocketConnection {
  readonly open: boolean;
  readonly bufferedAmount?: number;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  return Buffer.concat([header, payload]);
}

/** Complete a WebSocket upgrade in-place using a minimal RFC6455 implementation (text/binary/ping/pong/close). */
export function acceptWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer, handlers: WebSocketHandlers = {}): WebSocketConnection {
  const key = String(req.headers["sec-websocket-key"] || "");
  if (!key) {
    socket.destroy();
    throw new Error("Missing Sec-WebSocket-Key");
  }
  const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let open = true;
  let buffer = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentOpcode = 0;
  let closed = false;

  const finish = (code?: number, reason?: string) => {
    if (closed) return;
    closed = true;
    open = false;
    try {
      handlers.onClose?.(code, reason);
    } catch {
      /* ignore listener errors */
    }
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  };

  const sendFrame = (opcode: number, payload: Buffer) => {
    if (!open || socket.destroyed) return;
    try {
      socket.write(encodeFrame(opcode, payload));
    } catch (e) {
      try {
        handlers.onError?.(e instanceof Error ? e : new Error(String(e)));
      } catch { /* ignore */ }
    }
  };

  const conn: WebSocketConnection = {
    get bufferedAmount() { return socket.writableLength; },
    get open() {
      return open;
    },
    send(data: string | Buffer) {
      if (typeof data === "string") sendFrame(0x1, Buffer.from(data, "utf8"));
      else sendFrame(0x2, Buffer.isBuffer(data) ? data : Buffer.from(data));
    },
    close(code = 1000, reason = "") {
      if (!open) return;
      const reasonBuf = Buffer.from(reason, "utf8");
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      sendFrame(0x8, payload);
      open = false;
      try {
        socket.end();
      } catch { /* ignore */ }
      setTimeout(() => finish(code, reason), 50).unref?.();
    },
  };

  const emitMessage = (data: string | Buffer) => {
    if (!open) return;
    try {
      handlers.onMessage?.(data);
    } catch (e) {
      try {
        handlers.onError?.(e instanceof Error ? e : new Error(String(e)));
      } catch { /* ignore */ }
    }
  };

  const consume = () => {
    while (open && buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          conn.close(1009, "Message too big");
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_FRAME_BYTES) {
        conn.close(1009, "Message too big");
        return;
      }
      if (masked) {
        if (buffer.length < offset + 4) return;
        offset += 4;
      }
      if (buffer.length < offset + len) return;
      const maskStart = offset - 4;
      const payload = Buffer.from(buffer.subarray(offset, offset + len));
      if (masked) {
        const key = buffer.subarray(maskStart, maskStart + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3];
      }
      buffer = buffer.subarray(offset + len);

      if (opcode === 0x8) {
        let code = 1000;
        let reason = "";
        if (payload.length >= 2) code = payload.readUInt16BE(0);
        if (payload.length > 2) reason = payload.subarray(2).toString("utf8");
        sendFrame(0x8, payload);
        open = false;
        try {
          socket.end();
        } catch { /* ignore */ }
        finish(code, reason);
        return;
      }
      if (opcode === 0x9) {
        sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x0) {
        fragments.push(payload);
        if (fin && fragmentOpcode) {
          const full = Buffer.concat(fragments);
          fragments = [];
          const initial = fragmentOpcode;
          fragmentOpcode = 0;
          if (initial === 0x1) emitMessage(full.toString("utf8"));
          else if (initial === 0x2) emitMessage(full);
        }
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (!fin) {
          fragments = [payload];
          fragmentOpcode = opcode;
          continue;
        }
        if (opcode === 0x1) emitMessage(payload.toString("utf8"));
        else emitMessage(payload);
        continue;
      }
      // Unknown opcode: ignore
    }
  };

  socket.on("data", (chunk: Buffer) => {
    if (!open) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
    consume();
  });
  socket.on("error", (err) => {
    try {
      handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
    } catch { /* ignore */ }
    finish(1006, "socket error");
  });
  socket.on("close", () => finish(1006, "closed"));
  socket.on("end", () => finish(1000, "end"));
  if (head && head.length) {
    buffer = Buffer.from(head);
    consume();
  }
  return conn;
}
