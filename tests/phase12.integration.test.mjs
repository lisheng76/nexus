import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import net from "node:net";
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

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

test("System admin: check for updates, upgrade from Git repo, and restart system", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "nexus-phase12-"));
  const remoteDir = join(tmp, "remote.git");
  const seedDir = join(tmp, "seed");
  const devDir = join(tmp, "dev");
  const workDir = join(tmp, "work");
  const pnpmLog = join(tmp, "pnpm.log");
  mkdirSync(remoteDir, { recursive: true });
  execFileSync("git", ["init", "--bare", "-b", "main", remoteDir], { encoding: "utf8", windowsHide: true });
  const writeVersion = (root, version) => {
    mkdirSync(join(root, "packages", "core", "src"), { recursive: true });
    writeFileSync(join(root, "packages", "core", "src", "index.ts"), `export const NEXUS_VERSION = "${version}";\n`, "utf8");
  };
  for (const dir of [seedDir]) {
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-b", "main", dir], { encoding: "utf8", windowsHide: true });
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "user.name", "Nexus Test"]);
  }
  writeVersion(seedDir, "9.9.8");
  git(seedDir, ["add", "-A"]);
  git(seedDir, ["commit", "-m", "release 9.9.8"]);
  git(seedDir, ["tag", "-a", "v9.9.8", "-m", "v9.9.8"]);
  git(seedDir, ["remote", "add", "origin", remoteDir]);
  git(seedDir, ["push", "-u", "origin", "main"]);
  git(seedDir, ["push", "origin", "v9.9.8"]);

  execFileSync("git", ["clone", "-b", "main", remoteDir, workDir], { encoding: "utf8", windowsHide: true });
  execFileSync("git", ["clone", "-b", "main", remoteDir, devDir], { encoding: "utf8", windowsHide: true });
  git(devDir, ["remote", "set-url", "origin", remoteDir]);
  git(devDir, ["config", "user.email", "test@example.com"]);
  git(devDir, ["config", "user.name", "Nexus Test"]);
  writeVersion(devDir, "9.9.9");
  git(devDir, ["add", "-A"]);
  git(devDir, ["commit", "-m", "release 9.9.9"]);
  git(devDir, ["tag", "-a", "v9.9.9", "-m", "v9.9.9"]);
  git(devDir, ["push", "origin", "main"]);
  git(devDir, ["push", "origin", "v9.9.9"]);
  const latestCommit = git(devDir, ["rev-parse", "HEAD"]);

  // Fake pnpm for the build step (run through Node because NEXUS_PNPM points to an .mjs file).
  const fakePnpm = join(tmp, "fake-pnpm.mjs");
  writeFileSync(fakePnpm, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(pnpmLog)}, process.argv.slice(2).join(" ") + "\\n");\n`, "utf8");

  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase12-data-"));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--import", "tsx", "apps/gateway/src/main.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NEXUS_PORT: String(port),
      NEXUS_HOST: "127.0.0.1",
      NEXUS_DATA_DIR: dataDir,
      NEXUS_ADMIN_USER: "admin",
      NEXUS_ADMIN_PASSWORD: "admin12345",
      NEXUS_RELAY_URL: "",
      NEXUS_DISCOVERY_DISABLED: "1",
      NEXUS_UPDATE_ROOT: workDir,
      NEXUS_PNPM: fakePnpm,
      NEXUS_RESTART_DISABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  t.after(async () => {
    try { child.kill(); } catch { /* ignore */ }
    await sleep(300);
    await rm(tmp, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });
  await waitFor(`${base}/api/v1/health`);

  function client() {
    let cookie = "";
    return {
      async api(method, path, body) {
        const headers = { "content-type": "application/json" };
        if (cookie) headers.cookie = cookie;
        const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const sc = res.headers.get("set-cookie");
        if (sc) cookie = sc.split(";")[0];
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        return { status: res.status, data };
      },
    };
  }

  const admin = client(), bob = client();
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  assert.equal((await admin.api("POST", "/api/v1/users", { username: "bob", password: "bob123456", displayName: "Bob" })).status, 201);
  assert.equal((await bob.api("POST", "/api/v1/auth/login", { username: "bob", password: "bob123456" })).status, 200);

  // Regular users cannot check/upgrade/restart.
  assert.equal((await bob.api("GET", "/api/v1/admin/system/update")).status, 403);
  assert.equal((await bob.api("POST", "/api/v1/admin/system/upgrade")).status, 403);
  assert.equal((await bob.api("POST", "/api/v1/admin/system/restart")).status, 403);

  // Admin checks update: latest tag v9.9.9 is newer than the running version.
  const check = await admin.api("GET", "/api/v1/admin/system/update");
  assert.equal(check.status, 200, `${JSON.stringify(check.data)} ${stderr.slice(-300)}`);
  assert.equal(check.data.gitRepo, true);
  assert.equal(check.data.latestVersion, "9.9.9");
  assert.equal(check.data.latestTag, "v9.9.9");
  assert.equal(check.data.updateAvailable, true);
  assert.equal(check.data.dirty, false);
  assert.ok(check.data.changes.includes("release 9.9.9"));
  assert.match(check.data.latestCommit, new RegExp(`^${latestCommit.slice(0, 7)}`));

  // Dirty working tree blocks upgrade.
  writeFileSync(join(workDir, "packages", "core", "src", "index.ts"), `export const NEXUS_VERSION = "9.9.8"; // dirty\n`, "utf8");
  const dirtyUpgrade = await admin.api("POST", "/api/v1/admin/system/upgrade");
  assert.equal(dirtyUpgrade.status, 409);
  assert.equal(dirtyUpgrade.data.error.code, "WORKTREE_DIRTY");
  git(workDir, ["checkout", "--", "packages/core/src/index.ts"]);

  // Upgrade pulls the latest tag and runs the frontend build.
  const upgrade = await admin.api("POST", "/api/v1/admin/system/upgrade");
  assert.equal(upgrade.status, 200, `${JSON.stringify(upgrade.data)} ${stderr.slice(-500)}`);
  assert.equal(upgrade.data.ok, true);
  assert.equal(upgrade.data.updated, true);
  assert.equal(upgrade.data.toVersion, "9.9.9");
  assert.equal(upgrade.data.latestTag, "v9.9.9");
  assert.equal(upgrade.data.restarting, false);
  assert.equal(git(workDir, ["rev-parse", "HEAD"]), latestCommit);
  assert.match(readFileSync(join(workDir, "packages", "core", "src", "index.ts"), "utf8"), /9\.9\.9/);
  assert.ok(existsSync(pnpmLog), "fake pnpm should have been called");
  assert.ok(readFileSync(pnpmLog, "utf8").includes("--filter @nexus/web build"));

  // Restart endpoint responds (auto-restart disabled in test environment).
  const restart = await admin.api("POST", "/api/v1/admin/system/restart");
  assert.equal(restart.status, 200);
  assert.equal(restart.data.ok, true);
  assert.equal(restart.data.restarting, false);
});
