#!/usr/bin/env python3
"""Renew the Let's Encrypt IP certificate for the public Nexus endpoint and deploy it locally.

The public endpoint https://82.157.11.229:8090 is forwarded by server 1 (10.144.144.1) to the
local Nexus gateway. Let's Encrypt issues a short-lived (~160h) IP certificate via HTTP-01 on
port 80 of server 1. This script runs certbot renew on server 1 over SSH (key auth), downloads
the renewed certificate/key into <repo>/data/tls, and restarts the local gateway only when the
certificate actually changed.
"""
import argparse
import io
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import paramiko

HOST = "10.144.144.1"
USER = "ubuntu"
REMOTE_HOME = "/home/ubuntu"
LE_DIR = f"{REMOTE_HOME}/letsencrypt"
CERT_REMOTE = f"{LE_DIR}/config/live/82.157.11.229/fullchain.pem"
KEY_REMOTE = f"{LE_DIR}/config/live/82.157.11.229/privkey.pem"
CERTBOT = f"{REMOTE_HOME}/.local/bin/certbot"
PYTHONPATH = f"{REMOTE_HOME}/.local/lib/python3.12/site-packages"
RENEW_CMD = (
    f"sudo -n env HOME={REMOTE_HOME} PYTHONPATH={PYTHONPATH} {CERTBOT} renew "
    "--non-interactive --no-random-sleep-on-renew "
    f"--config-dir {LE_DIR}/config --work-dir {LE_DIR}/work --logs-dir {LE_DIR}/logs"
)


def log(root: Path, message: str) -> None:
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}"
    print(line, flush=True)
    try:
        with io.open(root / "data" / "tls" / "renew.log", "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except Exception:
        pass


def restart_gateway(root: Path, log_fn) -> bool:
    ps = (
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'apps/gateway/src/main.ts' } | "
        "ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }"
    )
    subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, timeout=30)
    time.sleep(2)
    subprocess.run(["schtasks", "/Run", "/TN", "NexusGatewayWatch"], capture_output=True, timeout=30)
    for _ in range(40):
        time.sleep(1)
        try:
            with urllib.request.urlopen("http://127.0.0.1:8091/api/v1/health", timeout=3) as resp:
                if resp.status == 200:
                    log_fn("gateway restarted with renewed certificate")
                    return True
        except Exception:
            pass
    log_fn("gateway restart health check timed out")
    return False


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser()
    ap.add_argument("--key", default=str(root / "data" / "tls" / "renew_key"))
    ap.add_argument("--no-restart", action="store_true")
    ap.add_argument("--dry-run", action="store_true", help="run certbot renew --dry-run and do not deploy")
    args = ap.parse_args()
    log_fn = lambda m: log(root, m)

    key_path = Path(args.key)
    if not key_path.exists():
        log_fn(f"SSH key missing: {key_path}")
        return 2
    try:
        c = paramiko.SSHClient()
        c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        c.connect(HOST, 22, username=USER, key_filename=str(key_path), look_for_keys=False, allow_agent=False, timeout=20)
    except Exception as e:
        log_fn(f"SSH connect failed: {e!r}")
        return 1

    try:
        cmd = RENEW_CMD + (" --dry-run" if args.dry_run else "")
        si, so, se = c.exec_command(cmd, timeout=180)
        out = so.read().decode("utf-8", "replace")
        err = se.read().decode("utf-8", "replace")
        rc = so.channel.recv_exit_status()
        if rc != 0:
            log_fn(f"certbot renew failed rc={rc}: {(out + err).strip()[-500:]}")
            return 1
        if "not yet due for renewal" in out or "not due for renewal" in out:
            log_fn("certificate not due for renewal")
        elif args.dry_run:
            log_fn("renewal dry-run succeeded")
            return 0
        else:
            log_fn("certbot renewal succeeded")
        # Ensure renewed files remain readable/downloadable by ubuntu.
        c.exec_command(f"sudo -n chown -R ubuntu:ubuntu {LE_DIR}", timeout=30)[1].read()

        if args.dry_run:
            return 0

        sftp = c.open_sftp()
        try:
            cert_bytes = sftp.open(CERT_REMOTE, "r").read()
            key_bytes = sftp.open(KEY_REMOTE, "r").read()
        finally:
            sftp.close()
    finally:
        c.close()

    tls_dir = root / "data" / "tls"
    tls_dir.mkdir(parents=True, exist_ok=True)
    cert_path = tls_dir / "le-fullchain.pem"
    key_path_local = tls_dir / "le-privkey.pem"
    old_cert = cert_path.read_bytes() if cert_path.exists() else b""
    old_key = key_path_local.read_bytes() if key_path_local.exists() else b""
    if cert_bytes == old_cert and key_bytes == old_key:
        log_fn("certificate unchanged")
        return 0

    tmp_cert = tls_dir / ".le-fullchain.pem.tmp"
    tmp_key = tls_dir / ".le-privkey.pem.tmp"
    tmp_cert.write_bytes(cert_bytes)
    tmp_key.write_bytes(key_bytes)
    os.replace(tmp_cert, cert_path)
    os.replace(tmp_key, key_path_local)
    log_fn(f"deployed renewed certificate ({len(cert_bytes)} bytes)")
    if args.no_restart:
        return 0
    return 0 if restart_gateway(root, log_fn) else 1


if __name__ == "__main__":
    sys.exit(main())
