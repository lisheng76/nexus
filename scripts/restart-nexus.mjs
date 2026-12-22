// Detached helper used by the gateway self-restart / self-update endpoints.
// Waits for the old gateway process to exit, then runs the guard script to start a fresh one.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const pid = Number(process.argv[2] || 0);
const root = process.argv[3] || process.cwd();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(target) {
  if (!Number.isFinite(target) || target <= 0) return false;
  try {
    process.kill(target, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === "EPERM");
  }
}

for (let i = 0; i < 120 && isAlive(pid); i++) {
  await sleep(200);
}
await sleep(500);

const guard = join(root, "scripts", "run-nexus.ps1");
if (!existsSync(guard)) process.exit(1);
const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", guard], {
  cwd: root,
  detached: true,
  stdio: "ignore",
  windowsHide: true,
  env: process.env,
});
child.unref();
process.exit(0);
