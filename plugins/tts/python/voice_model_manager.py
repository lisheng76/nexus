#!/usr/bin/env python3
"""Download voice model snapshots from domestic mirrors (ModelScope / hf-mirror) with stdlib only."""
import argparse
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_MODELSCOPE_ENDPOINT = "https://www.modelscope.cn"
DEFAULT_HF_ENDPOINT = "https://hf-mirror.com"
CHUNK_SIZE = 256 * 1024


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def make_opener(proxy):
    handlers = []
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    return urllib.request.build_opener(*handlers)


def request_headers(extra=None):
    headers = {
        "User-Agent": "Nexus-VoiceModelDownloader/1.0",
        "Accept": "*/*",
    }
    if extra:
        headers.update(extra)
    return headers


def http_json(opener, url, timeout=30, retries=3):
    last_error = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=request_headers())
            with opener.open(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8", "replace"))
        except Exception as e:  # noqa: BLE001
            last_error = e
            if attempt + 1 < retries:
                time.sleep(1.5 * (attempt + 1))
    raise last_error or RuntimeError("request failed")


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def download_file(opener, url, dest, expected_size=0, expected_sha256="", provider="", rel_path="", verify=False):
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    try:
        if (os.path.isfile(dest) and expected_size and os.path.getsize(dest) == expected_size
                and (not verify or sha256_file(dest) == expected_sha256)):
            emit({"event": "progress", "provider": provider, "file": rel_path, "done": expected_size, "total": expected_size})
            return dest
    except OSError:
        pass
    part = dest + ".part"
    last_error = None
    for attempt in range(4):
        try:
            existing = os.path.getsize(part) if os.path.isfile(part) else 0
            if expected_size and existing > expected_size:
                existing = 0
                try:
                    os.remove(part)
                except OSError:
                    pass
            headers = request_headers()
            if existing > 0 and (not expected_size or existing < expected_size):
                headers["Range"] = f"bytes={existing}-"
            elif existing > 0:
                existing = 0
            req = urllib.request.Request(url, headers=headers)
            with opener.open(req, timeout=120) as resp:
                status = getattr(resp, "status", 200) or 200
                if existing > 0 and status != 206:
                    existing = 0
                total = expected_size
                if not total:
                    try:
                        total = int(resp.headers.get("Content-Length") or 0) + existing
                    except Exception:  # noqa: BLE001
                        total = 0
                mode = "ab" if existing > 0 else "wb"
                done = existing
                last_emit = 0.0
                with open(part, mode) as fh:
                    while True:
                        chunk = resp.read(CHUNK_SIZE)
                        if not chunk:
                            break
                        fh.write(chunk)
                        done += len(chunk)
                        now = time.time()
                        if now - last_emit >= 0.8:
                            emit({"event": "progress", "provider": provider, "file": rel_path, "done": done, "total": total})
                            last_emit = now
            actual = os.path.getsize(part) if os.path.isfile(part) else 0
            if expected_size and actual != expected_size:
                raise RuntimeError(f"incomplete download: {actual}/{expected_size} bytes")
            if expected_sha256 and (verify or actual <= 100 * 1024 * 1024):
                if sha256_file(part) != expected_sha256.lower():
                    raise RuntimeError("sha256 mismatch")
            os.replace(part, dest)
            emit({"event": "progress", "provider": provider, "file": rel_path, "done": actual, "total": expected_size or actual})
            return dest
        except Exception as e:  # noqa: BLE001
            last_error = e
            if attempt + 1 < 4:
                time.sleep(1.5 * (attempt + 1))
    raise last_error or RuntimeError("download failed")


def list_modelscope_files(opener, base, repo):
    url = (
        f"{base}/api/v1/models/{urllib.parse.quote(repo, safe='/')}/repo/files"
        "?Revision=master&Recursive=true"
    )
    data = http_json(opener, url)
    files = ((data or {}).get("Data") or {}).get("Files") or []
    out = []
    for item in files:
        path = str(item.get("Path") or item.get("Name") or "").strip()
        if not path or path.startswith("."):
            continue
        kind = str(item.get("Type") or "blob")
        if kind not in ("blob", "file"):
            continue
        out.append({
            "path": path,
            "size": int(item.get("Size") or 0),
            "sha256": str(item.get("Sha256") or ""),
        })
    return out


def download_modelscope(opener, base, repo, dest):
    files = list_modelscope_files(opener, base, repo)
    if not files:
        raise RuntimeError("no files returned by ModelScope")
    for item in files:
        path = item["path"]
        url = (
            f"{base}/api/v1/models/{urllib.parse.quote(repo, safe='/')}/repo"
            f"?Revision=master&FilePath={urllib.parse.quote(path, safe='')}"
        )
        download_file(opener, url, os.path.join(dest, path.replace("/", os.sep)), item["size"], item["sha256"], "modelscope", path)
    return dest


def list_hf_files(opener, base, repo):
    url = f"{base}/api/models/{urllib.parse.quote(repo, safe='/')}/tree/main?recursive=true"
    data = http_json(opener, url)
    items = data if isinstance(data, list) else ((data or {}).get("data") or [])
    out = []
    for item in items:
        if not isinstance(item, dict):
            continue
        if str(item.get("type") or "") != "file":
            continue
        path = str(item.get("path") or "").strip()
        if not path or path.startswith("."):
            continue
        out.append({"path": path, "size": int(item.get("size") or 0), "sha256": ""})
    return out


def download_hf_mirror(opener, base, repo, dest):
    files = list_hf_files(opener, base, repo)
    if not files:
        raise RuntimeError("no files returned by HuggingFace mirror")
    for item in files:
        path = item["path"]
        url = f"{base}/{urllib.parse.quote(repo, safe='/')}/resolve/main/{urllib.parse.quote(path, safe='/')}"
        download_file(opener, url, os.path.join(dest, path.replace("/", os.sep)), item["size"], item["sha256"], "hf-mirror", path)
    return dest


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("download", nargs="?")
    ap.add_argument("--primary-repo", required=True)
    ap.add_argument("--fallback-repo", default="")
    ap.add_argument("--dest", required=True)
    ap.add_argument("--proxy", default="")
    ap.add_argument("--only", choices=["modelscope", "huggingface"], default="")
    args = ap.parse_args()

    ms_endpoint = (os.environ.get("NEXUS_MODELSCOPE_ENDPOINT") or DEFAULT_MODELSCOPE_ENDPOINT).rstrip("/")
    hf_endpoint = (os.environ.get("NEXUS_HF_ENDPOINT") or os.environ.get("HF_ENDPOINT") or DEFAULT_HF_ENDPOINT).rstrip("/")
    opener = make_opener(args.proxy.strip())
    os.makedirs(args.dest, exist_ok=True)

    providers = ["modelscope", "huggingface"]
    if args.only:
        providers = [args.only]
    errors = []
    for provider in providers:
        if provider == "modelscope":
            repo = args.primary_repo
        else:
            repo = args.fallback_repo or args.primary_repo
        if not repo:
            continue
        emit({"event": "start", "provider": provider, "repo": repo, "dest": args.dest})
        try:
            if args.primary_repo == "iic/CosyVoice2-0.5B":
                # Nexus runs single-utterance inference with its bundled Qwen implementation.
                # Never download unused training, batch, JIT or duplicate base weights.
                with open(os.path.join(os.path.dirname(__file__), "cosyvoice2-files.json"), encoding="utf-8") as f:
                    files = json.load(f)
                if provider == "modelscope":
                    base = os.environ.get("NEXUS_MODELSCOPE_ENDPOINT", "").rstrip("/") or "https://modelscope.cn"
                    prefix = f"{base}/models/{repo}/resolve/master"
                else:
                    prefix = f"{hf_endpoint}/{repo}/resolve/main"
                for path, (size, digest) in files.items():
                    download_file(opener, f"{prefix}/{path}", os.path.join(args.dest, path), size, digest, provider, path, verify=True)
                result = args.dest
            elif provider == "modelscope":
                result = download_modelscope(opener, ms_endpoint, repo, args.dest)
            else:
                result = download_hf_mirror(opener, hf_endpoint, repo, args.dest)
            emit({"event": "done", "provider": provider, "repo": repo, "path": str(result or args.dest)})
            return 0
        except Exception as e:  # noqa: BLE001
            msg = str(e)
            errors.append(f"{provider}: {msg}")
            emit({"event": "provider_failed", "provider": provider, "error": msg[:500]})
            continue
    emit({"event": "error", "error": " | ".join(errors) or "no provider available"})
    return 1


if __name__ == "__main__":
    sys.exit(main())
