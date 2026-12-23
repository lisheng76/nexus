import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";

export interface TlsMaterial {
  key: string;
  cert: string;
}

function derLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  let x = n;
  while (x > 0) {
    bytes.unshift(x & 0xff);
    x = Math.floor(x / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const content = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function seq(...parts: Buffer[]): Buffer {
  return tlv(0x30, ...parts);
}

function set(...parts: Buffer[]): Buffer {
  return tlv(0x31, ...parts);
}

function intFromBytes(raw: Buffer): Buffer {
  let buf = Buffer.from(raw);
  while (buf.length > 1 && buf[0] === 0 && (buf[1] & 0x80) === 0) buf = buf.subarray(1);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return tlv(0x02, buf);
}

function intSmall(n: number): Buffer {
  const bytes: number[] = [];
  let x = n;
  do {
    bytes.unshift(x & 0xff);
    x = Math.floor(x / 256);
  } while (x > 0);
  return intFromBytes(Buffer.from(bytes));
}

function oidValue(oid: string): Buffer {
  const parts = oid.split(".").map((s) => Number(s));
  const out: number[] = [40 * parts[0] + parts[1]];
  for (const v of parts.slice(2)) {
    if (v < 128) out.push(v);
    else {
      const stack: number[] = [];
      let x = v;
      while (x > 0) {
        stack.unshift(x & 0x7f);
        x = Math.floor(x / 128);
      }
      for (let i = 0; i < stack.length - 1; i++) stack[i] |= 0x80;
      out.push(...stack);
    }
  }
  return tlv(0x06, Buffer.from(out));
}

function utf8String(s: string): Buffer {
  return tlv(0x0c, Buffer.from(s, "utf8"));
}

function utcOrGeneralizedTime(date: Date): Buffer {
  const iso = date.toISOString();
  const year = date.getUTCFullYear();
  if (year >= 1950 && year < 2050) {
    // YYMMDDHHMMSSZ
    const s = iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10) + iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19) + "Z";
    return tlv(0x17, Buffer.from(s, "ascii"));
  }
  const s = iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return tlv(0x18, Buffer.from(s, "ascii"));
}

function bitString(bytes: Buffer, unused = 0): Buffer {
  return tlv(0x03, Buffer.from([unused]), bytes);
}

function ext(oid: string, critical: boolean, valueDer: Buffer): Buffer {
  return seq(oidValue(oid), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), tlv(0x04, valueDer));
}

function ipv4Bytes(ip: string): Buffer | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const nums = m.slice(1).map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return Buffer.from(nums);
}

function sanHosts(): string[] {
  const hosts = new Set<string>();
  hosts.add("localhost");
  hosts.add("127.0.0.1");
  hosts.add("::1");
  try {
    const hn = hostname();
    if (hn) hosts.add(hn);
  } catch { /* ignore */ }
  try {
    const ifs = networkInterfaces();
    for (const entries of Object.values(ifs)) {
      for (const ent of entries || []) {
        if (ent.internal) continue;
        const addr = String(ent.address || "").split("%")[0];
        if (!addr) continue;
        if (ipv4Bytes(addr)) hosts.add(addr);
        else if (addr === "::1") hosts.add(addr);
        else if (ent.family === "IPv6" && !addr.startsWith("fe80:")) hosts.add(addr);
      }
    }
  } catch { /* ignore */ }
  return Array.from(hosts);
}

/** Generate a self-signed RSA certificate with SAN entries for localhost and current machine addresses. */
export function createSelfSignedCert(extraHosts: string[] = []): TlsMaterial {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const algId = seq(oidValue("1.2.840.113549.1.1.11"), tlv(0x05));
  const name = seq(
    set(seq(oidValue("2.5.4.10"), utf8String("Nexus"))),
    set(seq(oidValue("2.5.4.3"), utf8String("Nexus Local Self-Signed"))),
  );
  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  const notAfter = new Date(now.getTime() + 3650 * 24 * 3600 * 1000);
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;

  const hosts = Array.from(new Set([...sanHosts(), ...extraHosts].map((h) => h.trim()).filter(Boolean)));
  const generalNames: Buffer[] = [];
  for (const h of hosts) {
    const v4 = ipv4Bytes(h);
    if (v4) { generalNames.push(tlv(0x87, v4)); continue; }
    if (h.includes(":")) {
      if (h === "::1") { const b = Buffer.alloc(16); b[15] = 1; generalNames.push(tlv(0x87, b)); }
      continue;
    }
    generalNames.push(tlv(0x82, Buffer.from(h, "ascii")));
  }
  const extensions = seq(
    ext("2.5.29.19", true, seq(tlv(0x01, Buffer.from([0xff])))), // basicConstraints CA:TRUE
    ext("2.5.29.15", true, bitString(Buffer.from([0xa4]), 2)), // keyUsage: digitalSignature, keyEncipherment, keyCertSign
    ext("2.5.29.37", false, seq(oidValue("1.3.6.1.5.5.7.3.1"))), // extendedKeyUsage: serverAuth
    ext("2.5.29.17", false, seq(...generalNames)), // subjectAltName
  );
  const spki = publicKey.export({ type: "spki", format: "der" });
  const tbs = seq(
    tlv(0xa0, intSmall(2)), // version v3
    intFromBytes(serial),
    algId,
    name,
    seq(utcOrGeneralizedTime(notBefore), utcOrGeneralizedTime(notAfter)),
    name,
    spki,
    tlv(0xa3, extensions),
  );
  const signer = createSign("sha256");
  signer.update(tbs);
  signer.end();
  const signature = signer.sign(privateKey);
  const certDer = seq(tbs, algId, bitString(signature));
  const certB64 = certDer.toString("base64").replace(/(.{64})/g, "$1\n").trim();
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const certPem = `-----BEGIN CERTIFICATE-----\n${certB64}\n-----END CERTIFICATE-----\n`;
  return { key: keyPem, cert: certPem };
}

/**
 * Load explicit cert/key files when configured, otherwise generate/reuse a local self-signed cert
 * under <dataDir>/tls. Returns null when TLS is disabled or generation fails.
 */
export function resolveTlsMaterial(dataDir: string, opts: { certPath?: string; keyPath?: string; auto?: boolean; extraHosts?: string[] } = {}): TlsMaterial | null {
  try {
    if (opts.certPath && opts.keyPath) {
      if (existsSync(opts.certPath) && existsSync(opts.keyPath)) {
        return { cert: readFileSync(opts.certPath, "utf8"), key: readFileSync(opts.keyPath, "utf8") };
      }
    }
    if (opts.auto === false) return null;
    const dir = join(dataDir, "tls");
    const certFile = join(dir, "nexus-selfsigned.crt");
    const keyFile = join(dir, "nexus-selfsigned.key");
    const metaFile = join(dir, "nexus-selfsigned.json");
    const hosts = Array.from(new Set([...sanHosts(), ...(opts.extraHosts || [])].map((h) => h.trim()).filter(Boolean))).sort();
    if (existsSync(certFile) && existsSync(keyFile) && existsSync(metaFile)) {
      try {
        const meta = JSON.parse(readFileSync(metaFile, "utf8"));
        const oldHosts = Array.isArray(meta.hosts) ? meta.hosts.map(String).sort() : [];
        const created = Date.parse(meta.createdAt || "");
        const fresh = Number.isFinite(created) && Date.now() - created < 300 * 24 * 3600 * 1000;
        if (fresh && JSON.stringify(oldHosts) === JSON.stringify(hosts)) {
          return { cert: readFileSync(certFile, "utf8"), key: readFileSync(keyFile, "utf8") };
        }
      } catch { /* regenerate */ }
    }
    const material = createSelfSignedCert(opts.extraHosts || []);
    mkdirSync(dir, { recursive: true });
    writeFileSync(keyFile, material.key, { encoding: "utf8", mode: 0o600 });
    writeFileSync(certFile, material.cert, "utf8");
    writeFileSync(metaFile, JSON.stringify({
      hosts,
      createdAt: new Date().toISOString(),
      fingerprint: createHash("sha256").update(material.cert).digest("hex"),
    }, null, 2), "utf8");
    return material;
  } catch {
    return null;
  }
}
