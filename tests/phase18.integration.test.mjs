import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import net from "node:net";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolvePort(port));
    });
  });
}
async function waitFor(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = new Error(`HTTP ${res.status}`);
    } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw last || new Error("timeout");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startCatalogServer() {
  const hub = [
    {
      s: "superpowers-dsh", o: "laynechai", n: "superpowers-dsh", vr: "v0.5.0", c: "agent",
      t: ["dsh", "skills"], f: ["14 个技能", "零运行时依赖"], d: "Superpowers skills for DeepSeek Harness",
      r: { repo: "LayneChai/superpowers-dsh", npmPackage: "superpowers-dsh" },
      ic: "dsh plugin --profile web add superpowers-dsh", igc: "dsh plugin --profile web add github:LayneChai/superpowers-dsh",
      v: "verified", u: "2026-12-20", a: "2026-08-01", sg: 178, fk: 12,
    },
    {
      s: "dsh-better-sidebar", o: "omdsh-dev", n: "dsh-better-sidebar", vr: "v0.35.1", c: "interface",
      t: ["sidebar"], f: ["文件树", "编辑器"], d: "Better sidebar workbench",
      r: { repo: "omdsh-dev/DSH-better-sidebar", npmPackage: "dsh-better-sidebar" },
      ic: "dsh plugin --profile web add dsh-better-sidebar", igc: "dsh plugin --profile web add github:omdsh-dev/DSH-better-sidebar",
      v: "verified", u: "2026-12-20", a: "2026-08-02", sg: 5542, fk: 575,
    },
    {
      s: "fail-plugin", o: "tester", n: "Fail Plugin", vr: "v1.0.0", c: "tools",
      t: ["fail"], f: [], d: "Always fails install",
      r: { repo: "tester/fail-plugin", npmPackage: "fail-plugin" },
      ic: "dsh plugin --profile web add fail-plugin", igc: "dsh plugin --profile web add github:tester/fail-plugin",
      v: "verified", u: "2026-12-19", a: "2026-08-03", sg: 1, fk: 0,
    },
    {
      s: "too-new-plugin", o: "tester", n: "Too New Plugin", vr: "v2.0.0", c: "tools",
      t: ["future"], f: [], d: "Requires a future DSH",
      r: { repo: "tester/too-new-plugin", npmPackage: "too-new-plugin" },
      ic: "dsh plugin --profile web add too-new-plugin", igc: "dsh plugin --profile web add github:tester/too-new-plugin",
      v: "verified", u: "2026-12-19", a: "2026-08-04", sg: 2, fk: 0,
    },
  ];
  const format1 = {
    format: 1,
    title: { en: "Team plugins", zh: "团队插件" },
    description: { en: "Team index", zh: "团队索引" },
    metadata: { categories: { tools: { title: { en: "Tools", zh: "工具" } } } },
    plugins: [
      {
        name: "@kangyishuai/dsh-advisor",
        title: { en: "Advisor", zh: "顾问" },
        description: { en: "Second opinion", zh: "第二意见" },
        author: "kangyishuai",
        homepage: "https://github.com/kangyishuai/dsh-plugins",
        repository: { url: "https://github.com/kangyishuai/dsh-plugins", directory: "packages/advisor" },
        metadata: { category: "tools", labels: ["advisor"] },
        versions: [
          { version: "0.6.8", publishTimestamp: 1796301395, source: { type: "npm" }, engines: { dsh: ">=0.2.0" } },
          { version: "0.6.9", publishTimestamp: 1797245974, source: { type: "npm" }, engines: { dsh: ">=0.2.0" } },
        ],
      },
    ],
  };
  const manifests = {
    "superpowers-dsh@0.5.0": {
      name: "superpowers-dsh", version: "0.5.0", main: "lib/index.js",
      engines: { node: ">=22" },
      dsh: { bundle: { patch: "./cordis.patch.yml" } },
    },
    "dsh-better-sidebar@0.35.1": {
      name: "dsh-better-sidebar", version: "0.35.1", main: "lib/index.js",
      peerDependencies: { "@deepseek-ai/dsh-host-webserver": "*" },
      dsh: { bundle: { patch: "./cordis.patch.yml" }, client: { platform: "web" } },
    },
    "fail-plugin@1.0.0": {
      name: "fail-plugin", version: "1.0.0", main: "index.js",
      dsh: { bundle: { patch: "./cordis.patch.yml" } },
    },
    "too-new-plugin@2.0.0": {
      name: "too-new-plugin", version: "2.0.0", main: "index.js",
      engines: { dsh: ">=9.0.0" },
      dsh: { bundle: { patch: "./cordis.patch.yml" } },
    },
    "@kangyishuai/dsh-advisor@0.6.8": {
      name: "@kangyishuai/dsh-advisor", version: "0.6.8", main: "dist/index.js",
      engines: { dsh: ">=0.2.0" },
      dsh: { bundle: { patch: "./cordis.patch.yml" } },
    },
    "@kangyishuai/dsh-advisor@0.6.9": {
      name: "@kangyishuai/dsh-advisor", version: "0.6.9", main: "dist/index.js",
      engines: { dsh: ">=0.2.0" },
      dsh: { bundle: { patch: "./cordis.patch.yml" } },
    },
  };
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    if (req.url === "/hub.json") res.end(JSON.stringify(hub));
    else if (req.url === "/index.json") res.end(JSON.stringify(format1));
    else if (req.url && req.url.startsWith("/registry/")) {
      const rest = req.url.slice("/registry/".length);
      const slash = rest.lastIndexOf("/");
      const pkg = decodeURIComponent(rest.slice(0, slash));
      const version = decodeURIComponent(rest.slice(slash + 1));
      const manifest = manifests[`${pkg}@${version}`];
      if (manifest) res.end(JSON.stringify(manifest));
      else { res.statusCode = 404; res.end(JSON.stringify({ error: "not found" })); }
    } else { res.statusCode = 404; res.end(JSON.stringify({ error: "not found" })); }
  });
  return new Promise((resolveServer) => {
    server.listen(0, "127.0.0.1", () => resolveServer({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function writeFakeDsh(dir) {
  const script = join(dir, "fake-dsh.mjs");
  const code = `
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.3.0-test"); process.exit(0); }
const pi0 = args.indexOf("--profile");
const profile0 = pi0 >= 0 ? args[pi0 + 1] : "headless";
if (args.includes("--dump-config")) {
  const home0 = process.env.NEXUS_DSH_HOME;
  const manifestPath0 = join(home0, "profiles", profile0, "package.json");
  const m0 = existsSync(manifestPath0) ? JSON.parse(readFileSync(manifestPath0, "utf8")) : { dependencies: {}, dsh: { profile: { bundles: [] } } };
  const bundles0 = m0.dsh?.profile?.bundles || [];
  console.log("# composed profile " + profile0);
  for (const b of bundles0) console.log("# == " + b + "\\n- id: " + b + "\\n  name: " + b);
  process.exit(0);
}
if (args[0] !== "plugin") { console.error("unsupported args: " + args.join(" ")); process.exit(1); }
const pi = args.indexOf("--profile");
const profile = pi >= 0 ? args[pi + 1] : "headless";
const rest = args.slice(1).filter((_, i, arr) => {
  const idx = i + 1;
  return idx !== pi && idx !== pi + 1 && arr[i] !== "-w";
});
const cmd = rest[0];
const spec = rest[1];
if (cmd !== "add" && cmd !== "remove") { console.error("bad command " + cmd); process.exit(1); }
const home = process.env.NEXUS_DSH_HOME;
const profileDir = join(home, "profiles", profile);
const manifestPath = join(profileDir, "package.json");
if (!existsSync(profileDir)) mkdirSync(profileDir, { recursive: true });
let manifest = { name: "dsh-profile-" + profile, private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
if (existsSync(manifestPath)) manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
manifest.dependencies ||= {};
manifest.dsh ||= {};
manifest.dsh.profile ||= {};
manifest.dsh.profile.bundles ||= [];
if (cmd === "add") {
  if (!spec || spec.includes("fail-plugin")) {
    console.error("fake install failed for " + spec);
    process.exit(1);
  }
  const m = /^((?:@[^/]+\\/)?[^@]+)(?:@(.+))?$/.exec(spec);
  const name = m ? m[1] : spec;
  const version = m && m[2] ? m[2] : "latest";
  manifest.dependencies[name] = version;
  if (!manifest.dsh.profile.bundles.includes(name)) manifest.dsh.profile.bundles.push(name);
  const pkgDir = join(profileDir, "node_modules", ...name.split("/"));
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name, version, description: "Fake " + name, dsh: { bundle: { patch: "./cordis.patch.yml" } } }, null, 2));
  writeFileSync(join(pkgDir, "cordis.patch.yml"), "- insert:\\n    - id: fake\\n      name: '" + name + "'\\n");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\\n");
  console.log("fake added " + spec);
  process.exit(0);
}
if (cmd === "remove") {
  delete manifest.dependencies[spec];
  manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((x) => x !== spec);
  rmSync(join(profileDir, "node_modules", ...spec.split("/")), { recursive: true, force: true });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\\n");
  console.log("fake removed " + spec);
  process.exit(0);
}
`;
  await writeFile(script, code, "utf8");
  return script;
}

test("Phase 18: DeepSeek Harness plugin market browse, install to DSH profile, toggle and uninstall", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase18-"));
  const dshHome = await mkdtemp(join(tmpdir(), "nexus-phase18-dsh-"));
  const profileDir = join(dshHome, "profiles", "headless");
  await mkdir(profileDir, { recursive: true });
  await writeFile(join(profileDir, "package.json"), JSON.stringify({
    name: "dsh-profile-headless",
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"] } },
  }, null, 2));
  await writeFile(join(profileDir, "pnpm-workspace.yaml"), "packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n");
  const fakeDsh = await writeFakeDsh(dshHome);
  const catalog = await startCatalogServer();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    NEXUS_PORT: String(port),
    NEXUS_HOST: "127.0.0.1",
    NEXUS_DATA_DIR: dataDir,
    NEXUS_ADMIN_USER: "admin",
    NEXUS_ADMIN_PASSWORD: "admin12345",
    NEXUS_DSH_HOME: dshHome,
    NEXUS_DSH_BIN: fakeDsh,
  };
  let child = spawn(process.execPath, ["--import", "tsx", "apps/gateway/src/main.ts"], { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  t.after(async () => {
    try { child.kill(); } catch { /* ignore */ }
    try { catalog.server.close(); } catch { /* ignore */ }
    await sleep(300);
    await rm(dataDir, { recursive: true, force: true });
    await rm(dshHome, { recursive: true, force: true });
  });
  await waitFor(`${base}/api/v1/health`);

  let cookie = "";
  async function api(method, path, body, useCookie = true) {
    const headers = { "content-type": "application/json" };
    if (useCookie && cookie) headers.cookie = cookie;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0];
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  }
  assert.equal((await api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" }, false)).status, 200);

  // Status detects fake DSH and profile.
  const st1 = await api("GET", "/api/v1/admin/plugins/dsh/status");
  assert.equal(st1.status, 200);
  assert.equal(st1.data.available, true);
  assert.match(st1.data.version, /0\.3\.0-test/);
  assert.equal(st1.data.profile, "headless");
  assert.ok(st1.data.installed.some((p) => p.name === "@deepseek-ai/dsh-headless" && p.core));
  assert.match(st1.data.compatibility.dshPlugins, /不是完全兼容|并非完全兼容|兼容/);

  // Config validation and update.
  assert.equal(st1.data.config.npmRegistry, "https://registry.npmjs.org/");
  assert.equal((await api("PUT", "/api/v1/admin/plugins/dsh/config", { sources: ["ftp://bad"] })).status, 400);
  assert.equal((await api("PUT", "/api/v1/admin/plugins/dsh/config", { npmRegistry: "ftp://bad" })).status, 400);
  const cfg = await api("PUT", "/api/v1/admin/plugins/dsh/config", {
    profile: "headless",
    sources: [`${catalog.base}/hub.json`, `${catalog.base}/index.json`],
    proxy: "",
    npmRegistry: `${catalog.base}/registry/`,
  });
  assert.equal(cfg.status, 200);
  assert.deepEqual(cfg.data.config.sources, [`${catalog.base}/hub.json`, `${catalog.base}/index.json`]);
  assert.equal(cfg.data.config.npmRegistry, `${catalog.base}/registry/`);

  // Hub catalog search: default compat filter returns only compatible plugins with markers.
  const search1 = await api("GET", `/api/v1/admin/plugins/dsh/market?source=${encodeURIComponent(catalog.base + "/hub.json")}&q=superpowers`);
  assert.equal(search1.status, 200);
  assert.equal(search1.data.format, "hub");
  assert.equal(search1.data.compatFilter, "compatible");
  assert.equal(search1.data.total, 1);
  assert.equal(search1.data.entries[0].name, "superpowers-dsh");
  assert.equal(search1.data.entries[0].installSpec, "superpowers-dsh@0.5.0");
  assert.equal(search1.data.entries[0].installed, false);
  assert.equal(search1.data.entries[0].compatibility.level, "compatible");
  assert.equal(search1.data.entries[0].compatibility.installable, true);

  // Interface category plugin is marked incompatible and filtered out by default.
  const catCompat = await api("GET", `/api/v1/admin/plugins/dsh/market?source=${encodeURIComponent(catalog.base + "/hub.json")}&category=interface`);
  assert.equal(catCompat.status, 200);
  assert.equal(catCompat.data.total, 1);
  assert.equal(catCompat.data.entries.length, 0);
  assert.equal(catCompat.data.scanned, 1);
  const catAll = await api("GET", `/api/v1/admin/plugins/dsh/market?source=${encodeURIComponent(catalog.base + "/hub.json")}&category=interface&compat=all`);
  assert.equal(catAll.status, 200);
  assert.equal(catAll.data.total, 1);
  assert.equal(catAll.data.entries[0].name, "dsh-better-sidebar");
  assert.equal(catAll.data.entries[0].compatibility.level, "incompatible");
  assert.equal(catAll.data.entries[0].compatibility.installable, false);
  assert.match(catAll.data.entries[0].compatibility.reasons.join(" "), /interface|Web/);

  // Engine mismatch is detected before install.
  const tooNew = await api("GET", `/api/v1/admin/plugins/dsh/market?source=${encodeURIComponent(catalog.base + "/hub.json")}&q=too-new&compat=all`);
  assert.equal(tooNew.status, 200);
  assert.equal(tooNew.data.entries[0].name, "too-new-plugin");
  assert.equal(tooNew.data.entries[0].compatibility.level, "incompatible");
  assert.match(tooNew.data.entries[0].compatibility.reasons.join(" "), /engines\.dsh/);
  const tooNewFiltered = await api("GET", `/api/v1/admin/plugins/dsh/market?source=${encodeURIComponent(catalog.base + "/hub.json")}&q=too-new`);
  assert.equal(tooNewFiltered.data.entries.length, 0);

  // Official format 1 index.
  const fmt1 = await api("GET", `/api/v1/admin/plugins/dsh/market?source=${encodeURIComponent(catalog.base + "/index.json")}&q=advisor`);
  assert.equal(fmt1.status, 200);
  assert.equal(fmt1.data.format, "format1");
  assert.equal(fmt1.data.entries[0].name, "@kangyishuai/dsh-advisor");
  assert.equal(fmt1.data.entries[0].title, "顾问");
  assert.equal(fmt1.data.entries[0].version, "0.6.9");
  assert.equal(fmt1.data.entries[0].installSpec, "@kangyishuai/dsh-advisor@0.6.9");
  assert.equal(fmt1.data.entries[0].compatibility.level, "compatible");

  // Unknown source rejected.
  assert.equal((await api("GET", `/api/v1/admin/plugins/dsh/market?source=${encodeURIComponent("https://example.invalid/index.json")}`)).status, 400);

  // Incompatible plugins are rejected before invoking dsh.
  const rejectedSidebar = await api("POST", "/api/v1/admin/plugins/dsh/install", {
    name: "dsh-better-sidebar", version: "0.35.1", spec: "dsh-better-sidebar@0.35.1", category: "interface", source: "hub",
  });
  assert.equal(rejectedSidebar.status, 400);
  assert.equal(rejectedSidebar.data.error.code, "DSH_PLUGIN_INCOMPATIBLE");
  const rejectedTooNew = await api("POST", "/api/v1/admin/plugins/dsh/install", {
    name: "too-new-plugin", version: "2.0.0", spec: "too-new-plugin@2.0.0", category: "tools", source: "hub",
  });
  assert.equal(rejectedTooNew.status, 400);
  assert.equal(rejectedTooNew.data.error.code, "DSH_PLUGIN_INCOMPATIBLE");
  let manifest = JSON.parse(await readFile(join(profileDir, "package.json"), "utf8"));
  assert.equal(manifest.dependencies["dsh-better-sidebar"], undefined);

  // Install into DSH profile after passing compatibility preflight.
  const inst = await api("POST", "/api/v1/admin/plugins/dsh/install", {
    name: "superpowers-dsh", version: "0.5.0", spec: "superpowers-dsh@0.5.0", category: "agent", source: "hub",
  });
  assert.equal(inst.status, 201);
  assert.equal(inst.data.ok, true);
  assert.equal(inst.data.compatibility.level, "compatible");
  assert.ok(inst.data.status.installed.some((p) => p.name === "superpowers-dsh" && p.enabled && p.hasBundle));
  manifest = JSON.parse(await readFile(join(profileDir, "package.json"), "utf8"));
  assert.equal(manifest.dependencies["superpowers-dsh"], "0.5.0");
  assert.ok(manifest.dsh.profile.bundles.includes("superpowers-dsh"));
  assert.ok(existsSync(join(profileDir, "node_modules", "superpowers-dsh", "package.json")));

  // Market marks installed.
  const searchAfter = await api("GET", `/api/v1/admin/plugins/dsh/market?source=${encodeURIComponent(catalog.base + "/hub.json")}&q=superpowers`);
  assert.equal(searchAfter.data.entries[0].installed, true);
  assert.equal(searchAfter.data.entries[0].installedVersion, "0.5.0");

  // Failed install returns clear error after compatibility passes.
  const failed = await api("POST", "/api/v1/admin/plugins/dsh/install", {
    name: "fail-plugin", version: "1.0.0", spec: "fail-plugin@1.0.0", category: "tools", source: "hub",
  });
  assert.equal(failed.status, 502);
  assert.equal(failed.data.error.code, "DSH_PLUGIN_INSTALL_FAILED");

  // Disable / enable bundle selection.
  const off = await api("POST", "/api/v1/admin/plugins/dsh/toggle", { name: "superpowers-dsh", enabled: false });
  assert.equal(off.status, 200);
  assert.equal(off.data.status.installed.find((p) => p.name === "superpowers-dsh").enabled, false);
  manifest = JSON.parse(await readFile(join(profileDir, "package.json"), "utf8"));
  assert.ok(!manifest.dsh.profile.bundles.includes("superpowers-dsh"));
  const on = await api("POST", "/api/v1/admin/plugins/dsh/toggle", { name: "superpowers-dsh", enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.data.status.installed.find((p) => p.name === "superpowers-dsh").enabled, true);
  const coreToggle = await api("POST", "/api/v1/admin/plugins/dsh/toggle", { name: "@deepseek-ai/dsh-base", enabled: false });
  assert.equal(coreToggle.status, 400);
  assert.equal(coreToggle.data.error.code, "DSH_CORE_PLUGIN");

  // Uninstall.
  const rmRes = await api("POST", "/api/v1/admin/plugins/dsh/uninstall", { name: "superpowers-dsh" });
  assert.equal(rmRes.status, 200);
  assert.ok(!rmRes.data.status.installed.some((p) => p.name === "superpowers-dsh"));
  manifest = JSON.parse(await readFile(join(profileDir, "package.json"), "utf8"));
  assert.equal(manifest.dependencies["superpowers-dsh"], undefined);
  assert.ok(!manifest.dsh.profile.bundles.includes("superpowers-dsh"));
  const missing = await api("POST", "/api/v1/admin/plugins/dsh/uninstall", { name: "superpowers-dsh" });
  assert.equal(missing.status, 404);

  // Audit records were written.
  const audit = await api("GET", "/api/v1/admin/audit");
  assert.equal(audit.status, 200);
  assert.ok(audit.data.logs.some((l) => l.action === "plugin.dsh.install" && l.targetId === "superpowers-dsh"));
});
