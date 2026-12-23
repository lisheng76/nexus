#!/usr/bin/env python3
"""Download voice model snapshots from ModelScope (preferred) or HuggingFace with proxy support."""
import argparse
import json
import os
import sys


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def apply_proxy(proxy):
    if not proxy:
        return
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        os.environ[key] = proxy


def download_modelscope(repo, dest):
    from modelscope import snapshot_download
    return snapshot_download(repo, local_dir=dest)


def download_hf(repo, dest):
    from huggingface_hub import snapshot_download
    return snapshot_download(repo_id=repo, local_dir=dest)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("download", nargs="?")
    ap.add_argument("--primary-repo", required=True)
    ap.add_argument("--fallback-repo", default="")
    ap.add_argument("--dest", required=True)
    ap.add_argument("--proxy", default="")
    ap.add_argument("--only", choices=["modelscope", "huggingface"], default="")
    args = ap.parse_args()
    apply_proxy(args.proxy)
    os.makedirs(args.dest, exist_ok=True)
    errors = []
    providers = ["modelscope", "huggingface"]
    if args.only:
        providers = [args.only]
    for provider in providers:
        repo = args.primary_repo if provider == "modelscope" or not args.only else args.fallback_repo
        if provider == "huggingface" and args.fallback_repo:
            repo = args.fallback_repo
        if not repo:
            continue
        emit({"event": "start", "provider": provider, "repo": repo, "dest": args.dest})
        try:
            if provider == "modelscope":
                result = download_modelscope(repo, args.dest)
            else:
                result = download_hf(repo, args.dest)
            emit({"event": "done", "provider": provider, "repo": repo, "path": str(result or args.dest)})
            return 0
        except Exception as e:
            msg = str(e)
            errors.append(f"{provider}: {msg}")
            emit({"event": "provider_failed", "provider": provider, "error": msg[:500]})
            continue
    emit({"event": "error", "error": " | ".join(errors) or "no provider available"})
    return 1


if __name__ == "__main__":
    sys.exit(main())
