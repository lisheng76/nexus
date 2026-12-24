import net from "node:net";

// LAN TCP forwarder so remote Nexus servers without direct internet can use this
// machine's local Clash proxy (127.0.0.1:7897) for Edge TTS etc.
const LISTEN_HOST = process.env.NEXUS_PROXY_FORWARD_HOST || "0.0.0.0";
const LISTEN_PORT = Number(process.env.NEXUS_PROXY_FORWARD_PORT || 17897);
const TARGET_HOST = process.env.NEXUS_PROXY_FORWARD_TARGET_HOST || "127.0.0.1";
const TARGET_PORT = Number(process.env.NEXUS_PROXY_FORWARD_TARGET || 7897);

const server = net.createServer((client) => {
  const upstream = net.connect(TARGET_PORT, TARGET_HOST);
  const close = () => {
    try { client.destroy(); } catch { /* ignore */ }
    try { upstream.destroy(); } catch { /* ignore */ }
  };
  client.on("error", close);
  upstream.on("error", close);
  client.pipe(upstream);
  upstream.pipe(client);
});
server.on("error", (e) => { console.error(new Date().toISOString(), e.message); });
server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(new Date().toISOString(), `forwarding ${LISTEN_HOST}:${LISTEN_PORT} -> ${TARGET_HOST}:${TARGET_PORT}`);
});
