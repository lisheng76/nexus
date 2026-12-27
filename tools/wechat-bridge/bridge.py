#!/usr/bin/env python3
"""Nexus personal-WeChat bridge (wechat-cli native tablet protocol).

Backend: kevmo314/wechat-cli (Go) with the `tablet` profile: a personal WeChat account logs in by
scanning a QR code (Android tablet / iPad protocol, no PC WeChat client or hook required).

HTTP API (token via Authorization: Bearer <token> or X-Bridge-Token):
  GET  /health
  GET  /status
  GET  /qrcode
  POST /logout
  GET  /groups
  POST /send        {groupId, text}
  POST /bindings    {externalGroupId, channelId, webhookUrl}
  POST /unbind      {externalGroupId, channelId}
  GET  /bindings

Inbound WeChat group messages are POSTed to the registered Nexus channel webhook.
"""
import argparse
import base64
import json
import mimetypes
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PLACEHOLDER_TYPES = {3: "[图片]", 34: "[语音]", 43: "[视频]", 47: "[表情]", 49: "[文件或分享]", 10000: "[系统消息]", 10002: "[撤回消息]"}
CREATE_NO_WINDOW = 0x08000000


class ApiError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class Bridge:
    def __init__(self, args):
        self.args = args
        self.port = args.port
        self.cli = Path(args.wechat_cli)
        self.config_dir = Path(args.config_dir)
        self.profile = args.profile
        self.state_path = Path(args.state_file)
        self.render_dir = Path(args.render_dir) if getattr(args, "render_dir", "") else self.state_path.parent / "render"
        self.node = getattr(args, "node", "") or "node"
        self.ffmpeg = getattr(args, "ffmpeg", "") or "ffmpeg"
        self.log_path = Path(args.log_file) if args.log_file else None
        self.token = self._load_or_create_token(Path(args.token_file))
        self.state = self._load_state()
        self.lock = threading.RLock()
        self.qr_path = self.state_path.parent / "login-qr.png"
        self.login_proc = None
        self.login_started = 0.0
        self.reader_proc = None
        self.reader_lock = threading.Lock()
        self.directory = {"self": "", "contacts": []}
        self.directory_at = 0.0
        self.contacts_by_id = {}
        self.self_username = ""
        self.self_name = ""
        self.last_error = ""
        self.recent_sends = []
        self.recent_files = []
        self.recent_announcements = []
        self._stop = threading.Event()
        threading.Thread(target=self._monitor, daemon=True).start()

    # ---------- persistence ----------
    def _log(self, message):
        line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}"
        try:
            print(line, flush=True)
        except Exception:
            pass
        if self.log_path:
            try:
                with open(self.log_path, "a", encoding="utf-8") as fh:
                    fh.write(line + "\n")
            except Exception:
                pass

    def _load_or_create_token(self, path):
        try:
            if path.exists():
                token = path.read_text(encoding="utf-8").strip()
                if token:
                    return token
        except Exception:
            pass
        token = secrets.token_urlsafe(24)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(token, encoding="utf-8")
        return token

    def _load_state(self):
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("bindings"), dict):
                return data
        except Exception:
            pass
        return {"bindings": {}}

    def _save_state(self):
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.state_path)

    # ---------- wechat-cli helpers ----------
    def _cli(self, args, timeout=30, input_text=None):
        cmd = [str(self.cli), "--config-dir", str(self.config_dir), "--backend", "native", "--profile", self.profile, *args]
        return subprocess.run(cmd, input=input_text, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, creationflags=CREATE_NO_WINDOW)

    def _status_raw(self):
        try:
            r = self._cli(["status"], timeout=10)
        except Exception as e:
            self.last_error = repr(e)
            return {"logged_in": False}
        for line in (r.stdout or "").splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    return json.loads(line)
                except Exception:
                    pass
        if r.returncode != 0:
            self.last_error = (r.stderr or r.stdout or "").strip()[:300]
        return {"logged_in": False}

    def _load_directory(self, force=False):
        if not force and time.time() - self.directory_at < 60 and self.contacts_by_id:
            return
        try:
            r = self._cli(["directory"], timeout=40)
            data = None
            for line in (r.stdout or "").splitlines():
                line = line.strip()
                if line.startswith("{"):
                    try:
                        data = json.loads(line)
                        break
                    except Exception:
                        pass
            if not isinstance(data, dict):
                self.last_error = (r.stderr or "").strip()[:300]
                return
            contacts = data.get("contacts") if isinstance(data.get("contacts"), list) else []
            by_id = {}
            for c in contacts:
                if isinstance(c, dict) and c.get("username"):
                    by_id[str(c["username"])] = c
            self.directory = {"self": str(data.get("self") or ""), "contacts": contacts}
            self.contacts_by_id = by_id
            self.directory_at = time.time()
            self.self_username = str(data.get("self") or "")
            me = by_id.get(self.self_username) or {}
            self.self_name = str(me.get("remark") or me.get("nickname") or self.self_name or "")
        except Exception as e:
            self.last_error = repr(e)
            self._log(f"directory load failed: {e!r}")

    # ---------- login / QR ----------
    def _kill_login(self):
        proc = self.login_proc
        self.login_proc = None
        if proc and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass

    def _start_login(self):
        self._kill_login()
        try:
            if self.qr_path.exists():
                self.qr_path.unlink()
        except Exception:
            pass
        cmd = [str(self.cli), "--config-dir", str(self.config_dir), "--backend", "native", "--profile", self.profile,
               "login", "--qr", str(self.qr_path), "--timeout", "8m"]
        self.login_proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW)
        self.login_started = time.time()
        self._log("login started, waiting for QR image")
        for _ in range(100):
            if self.qr_path.exists() and self.qr_path.stat().st_size > 0:
                return True
            if self.login_proc.poll() is not None:
                return False
            time.sleep(0.2)
        return self.qr_path.exists()

    def qrcode(self):
        st = self.status()
        if st["loggedIn"]:
            return {"loggedIn": True, "account": st["account"], "qrDataUrl": "", "capturedAt": None}
        with self.lock:
            proc_alive = self.login_proc is not None and self.login_proc.poll() is None
            qr_ok = self.qr_path.exists() and self.qr_path.stat().st_size > 0
            qr_age = time.time() - self.qr_path.stat().st_mtime if qr_ok else 1e9
            if (not proc_alive) or (not qr_ok) or qr_age > 110:
                self._start_login()
        data_url = ""
        captured = None
        try:
            if self.qr_path.exists() and self.qr_path.stat().st_size > 0:
                data_url = "data:image/png;base64," + base64.b64encode(self.qr_path.read_bytes()).decode("ascii")
                captured = int(self.qr_path.stat().st_mtime * 1000)
        except Exception as e:
            self._log(f"read QR image failed: {e!r}")
        return {"loggedIn": False, "qrDataUrl": data_url, "capturedAt": captured}

    def logout(self):
        with self.lock:
            self._kill_login()
        self._stop_reader()
        try:
            r = self._cli(["logout"], timeout=20)
            self._log(f"logout rc={r.returncode} {(r.stdout or '').strip()[:120]}")
        except Exception as e:
            self._log(f"logout failed: {e!r}")
        try:
            if self.qr_path.exists():
                self.qr_path.unlink()
        except Exception:
            pass
        self.directory = {"self": "", "contacts": []}
        self.contacts_by_id = {}
        self.directory_at = 0
        self.self_name = ""
        self.self_username = ""
        self.last_error = ""

    def status(self):
        raw = self._status_raw()
        logged_in = bool(raw.get("logged_in"))
        account = None
        if logged_in:
            if not self.contacts_by_id:
                self._load_directory()
            username = str(raw.get("username") or self.self_username or "")
            account = {"wxid": username, "name": self.self_name or username}
        with self.lock:
            login_running = self.login_proc is not None and self.login_proc.poll() is None
        return {"loggedIn": logged_in, "account": account, "wechatRunning": logged_in or login_running, "bridgeError": self.last_error or None}

    # ---------- groups ----------
    def groups(self):
        if not self.status()["loggedIn"]:
            raise ApiError(409, "微信未登录")
        rooms = []
        try:
            r = self._cli(["rooms"], timeout=90)
            for line in (r.stdout or "").splitlines():
                line = line.strip()
                if line.startswith("{"):
                    try:
                        data = json.loads(line)
                        for x in (data.get("rooms") or []):
                            if isinstance(x, dict) and x.get("id"):
                                rooms.append({"id": str(x["id"]), "name": str(x.get("name") or x["id"])})
                        break
                    except Exception:
                        pass
        except Exception as e:
            self._log(f"rooms command failed: {e!r}")
        if not rooms:
            self._load_directory(force=True)
            for c in self.directory.get("contacts") or []:
                wid = str(c.get("username") or "")
                if wid.endswith("@chatroom"):
                    rooms.append({"id": wid, "name": str(c.get("remark") or c.get("nickname") or wid)})
        seen = {}
        for r in rooms:
            seen.setdefault(r["id"], r)
        return sorted(seen.values(), key=lambda g: g["name"])

    def create_group(self, name):
        name = str(name or "").strip()
        if not name:
            raise ApiError(400, "name is required")
        if not self.status()["loggedIn"]:
            raise ApiError(409, "微信未登录")
        last_err = ""
        for _ in range(6):
            try:
                r = self._cli(["creategroup", "--name", name], timeout=60)
            except Exception as e:
                raise ApiError(502, f"创建微信群失败：{e!r}")
            data = None
            for line in (r.stdout or "").splitlines():
                line = line.strip()
                if line.startswith("{"):
                    try:
                        data = json.loads(line)
                        break
                    except Exception:
                        pass
            if r.returncode == 0 and isinstance(data, dict) and data.get("id"):
                return {"id": str(data["id"]), "name": str(data.get("name") or name)}
            last_err = (r.stderr or r.stdout or "").strip()[:200]
            if "busy" in last_err:
                time.sleep(1.0)
                continue
            break
        raise ApiError(502, f"创建微信群失败：{last_err}")

    def send(self, group_id, text, channel_id=""):
        if not group_id or not text:
            raise ApiError(400, "groupId and text are required")
        if not self.status()["loggedIn"]:
            raise ApiError(409, "微信未登录")
        target = group_id
        if not group_id.endswith("@chatroom"):
            # "direct" binding: reply to the WeChat private conversation (filehelper / friend) that last wrote.
            with self.lock:
                peers = self.state.get("direct_peer") or {}
                if channel_id and peers.get(channel_id):
                    target = str(peers[channel_id])
                elif peers:
                    target = str(list(peers.values())[-1])
                else:
                    raise ApiError(409, "还没有微信私聊会话：请先在微信里（如文件传输助手）发一条消息")
        with self.lock:
            self.recent_sends.append({"peer": target, "text": text, "ts": time.time()})
            self.recent_sends = [r for r in self.recent_sends if time.time() - r["ts"] < 120]
        try:
            r = self._cli(["send", "--to", target, "--stdin"], timeout=30, input_text=text)
        except Exception as e:
            raise ApiError(502, f"发送失败：{e!r}")
        if r.returncode != 0:
            raise ApiError(502, f"发送失败：{(r.stderr or r.stdout or '').strip()[:200]}")
        return True

    def _resolve_target(self, group_id, channel_id=""):
        if group_id.endswith("@chatroom"):
            return group_id
        with self.lock:
            peers = self.state.get("direct_peer") or {}
            if channel_id and peers.get(channel_id):
                return str(peers[channel_id])
            if peers:
                return str(list(peers.values())[-1])
        raise ApiError(409, "还没有微信私聊会话：请先在微信里（如文件传输助手）发一条消息")

    def _run_ffmpeg(self, args, timeout=120):
        try:
            return subprocess.run([self.ffmpeg, *args], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, creationflags=CREATE_NO_WINDOW)
        except Exception as e:
            self._log(f"ffmpeg failed: {e!r}")
            return None

    def _media_duration(self, path):
        try:
            r = subprocess.run([self.ffmpeg, "-i", str(path)], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30, creationflags=CREATE_NO_WINDOW)
            m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", r.stderr or "")
            if m:
                return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
        except Exception:
            pass
        return 0.0

    def _send_voice(self, target, audio_path):
        pcm = audio_path.with_suffix(".pcm")
        silk = audio_path.with_suffix(".silk")
        try:
            r = self._run_ffmpeg(["-y", "-i", str(audio_path), "-f", "s16le", "-ar", "16000", "-ac", "1", str(pcm)])
            if r is None or r.returncode != 0 or not pcm.exists():
                return None
            script = self.render_dir / "encode_silk.mjs"
            r2 = subprocess.run([self.node, str(script), "--input", str(pcm), "--out", str(silk), "--sample-rate", "16000"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120, creationflags=CREATE_NO_WINDOW)
            data = None
            for line in (r2.stdout or "").splitlines():
                if line.strip().startswith("{"):
                    try:
                        data = json.loads(line)
                        break
                    except Exception:
                        pass
            if r2.returncode != 0 or not isinstance(data, dict) or not data.get("ok") or not silk.exists():
                self._log(f"encode silk failed: {(r2.stderr or r2.stdout or '').strip()[:200]}")
                return None
            ms = int(data.get("durationMs") or 0)
            if ms <= 0 or ms > 60000:
                self._log(f"audio length {ms} ms is outside voice-message range, sending as file")
                return None
            return self._cli(["sendvoice", "--to", target, "--file", str(silk), "--ms", str(ms)], timeout=90)
        except Exception as e:
            self._log(f"send voice failed: {e!r}")
            return None
        finally:
            for p in (pcm, silk):
                try:
                    p.unlink()
                except Exception:
                    pass

    def send_rich(self, group_id, text, header="", channel_id=""):
        """Render Markdown / math / chemistry to PNG pages and send them as WeChat images."""
        text = str(text or "")
        if not text.strip():
            raise ApiError(400, "text is required")
        if not self.status()["loggedIn"]:
            raise ApiError(409, "微信未登录")
        target = self._resolve_target(group_id, channel_id)
        script = self.render_dir / "render_markdown.mjs"
        tmp_dir = self.state_path.parent / "outbox" / f"rich-{int(time.time() * 1000)}-{secrets.token_hex(3)}"
        pages = []
        try:
            tmp_dir.mkdir(parents=True, exist_ok=True)
            cmd = [self.node, str(script), "--out-dir", str(tmp_dir)]
            if header:
                cmd += ["--header", str(header)]
            r = subprocess.run(cmd, input=text.encode("utf-8"), capture_output=True, timeout=180, creationflags=CREATE_NO_WINDOW)
            out = (r.stdout or b"").decode("utf-8", "replace") if isinstance(r.stdout, (bytes, bytearray)) else str(r.stdout or "")
            data = None
            for line in out.splitlines():
                if line.strip().startswith("{"):
                    try:
                        data = json.loads(line)
                        break
                    except Exception:
                        pass
            files = (data or {}).get("files") if isinstance(data, dict) else None
            if isinstance(files, list) and files:
                for f in files:
                    p = Path(f)
                    if not p.exists():
                        continue
                    with self.lock:
                        self.recent_files.append({"peer": target, "ts": time.time()})
                        self.recent_files = [x for x in self.recent_files if time.time() - x["ts"] < 120]
                    rr = self._cli(["sendimage", "--to", target, "--file", str(p)], timeout=90)
                    if rr.returncode != 0:
                        self._log(f"send rendered page failed: {(rr.stderr or rr.stdout or '').strip()[:200]}")
                        break
                    pages.append(p.name)
        except Exception as e:
            self._log(f"render markdown failed: {e!r}")
        finally:
            try:
                import shutil
                shutil.rmtree(tmp_dir, ignore_errors=True)
            except Exception:
                pass
        if not pages:
            return self.send(group_id, ((f"[{header}] " if header else "") + text), channel_id)
        return True

    def set_announcement(self, group_id, text):
        if not group_id or not group_id.endswith("@chatroom"):
            return False
        if not self.status()["loggedIn"]:
            raise ApiError(409, "微信未登录")
        try:
            r = self._cli(["setannouncement", "--room", group_id, "--stdin"], timeout=30, input_text=str(text or ""))
            if r.returncode != 0:
                self._log(f"setannouncement failed: {(r.stderr or r.stdout or '').strip()[:200]}")
                return False
            with self.lock:
                self.recent_announcements.append({"text": str(text or ""), "ts": time.time()})
                self.recent_announcements = [a for a in self.recent_announcements if time.time() - a["ts"] < 180]
            return True
        except Exception as e:
            self._log(f"setannouncement error: {e!r}")
            return False

    def send_file(self, group_id, name, mime, data_b64, channel_id=""):
        if not group_id or not data_b64:
            raise ApiError(400, "groupId and dataBase64 are required")
        if not self.status()["loggedIn"]:
            raise ApiError(409, "微信未登录")
        try:
            raw = base64.b64decode(data_b64)
        except Exception:
            raise ApiError(400, "invalid base64")
        if not raw or len(raw) > 20 * 1024 * 1024:
            raise ApiError(400, "file size must be 1 byte - 20 MB")
        target = self._resolve_target(group_id, channel_id)
        safe_name = re.sub(r"[^\w.\-]+", "_", str(name or "file.bin")).strip("._") or "file.bin"
        outbox = self.state_path.parent / "outbox"
        outbox.mkdir(parents=True, exist_ok=True)
        tmp = outbox / f"{int(time.time() * 1000)}-{secrets.token_hex(3)}-{safe_name}"
        try:
            tmp.write_bytes(raw)
            ext = tmp.suffix.lower().lstrip(".")
            mime_l = str(mime or "").lower()
            is_image = mime_l.startswith("image/") or ext in ("png", "jpg", "jpeg", "gif", "webp", "bmp")
            is_video = mime_l.startswith("video/") or ext in ("mp4", "mov", "m4v", "3gp")
            is_audio = mime_l.startswith("audio/") or ext in ("mp3", "wav", "m4a", "aac", "ogg", "opus", "amr", "flac")
            with self.lock:
                self.recent_files.append({"peer": target, "ts": time.time()})
                self.recent_files = [r for r in self.recent_files if time.time() - r["ts"] < 120]
            r = None
            if is_image:
                r = self._cli(["sendimage", "--to", target, "--file", str(tmp)], timeout=90)
                if r.returncode != 0:
                    self._log(f"sendimage failed, falling back to file: {(r.stderr or r.stdout or '').strip()[:200]}")
                    r = None
            elif is_video:
                thumb = tmp.with_suffix(".thumb.jpg")
                try:
                    dur = self._media_duration(tmp)
                    self._run_ffmpeg(["-y", "-ss", "00:00:00.5", "-i", str(tmp), "-vframes", "1", "-vf", "scale=320:-2", str(thumb)])
                    if not thumb.exists() or thumb.stat().st_size == 0:
                        self._run_ffmpeg(["-y", "-i", str(tmp), "-vframes", "1", "-vf", "scale=320:-2", str(thumb)])
                    if thumb.exists() and thumb.stat().st_size > 0:
                        r = self._cli(["sendvideo", "--to", target, "--file", str(tmp), "--thumb", str(thumb), "--seconds", str(int(round(dur)))], timeout=240)
                        if r.returncode != 0:
                            self._log(f"sendvideo failed, falling back to file: {(r.stderr or r.stdout or '').strip()[:200]}")
                            r = None
                finally:
                    try:
                        thumb.unlink()
                    except Exception:
                        pass
            elif is_audio:
                r = self._send_voice(target, tmp)
                if r is not None and r.returncode != 0:
                    self._log(f"sendvoice failed, falling back to file: {(r.stderr or r.stdout or '').strip()[:200]}")
                    r = None
            if r is None:
                r = self._cli(["send", "--to", target, "--file", str(tmp)], timeout=90)
            if r.returncode != 0:
                raise ApiError(502, f"发送文件失败：{(r.stderr or r.stdout or '').strip()[:200]}")
            return True
        except ApiError:
            raise
        except Exception as e:
            raise ApiError(502, f"发送文件失败：{e!r}")
        finally:
            try:
                tmp.unlink()
            except Exception:
                pass

    def _is_announcement_echo(self, text):
        """WeChat posts the new group announcement as a self message; don't feed it back as user input."""
        now = time.time()
        t = str(text or "").strip()
        if not t:
            return False
        with self.lock:
            for a in self.recent_announcements:
                if now - a["ts"] >= 180:
                    continue
                at = a["text"].strip()
                if at and (t == at or t in at or at in t):
                    return True
        return False

    def _is_file_echo(self, peer):
        now = time.time()
        with self.lock:
            for i, r in enumerate(self.recent_files):
                if r["peer"] == peer and now - r["ts"] < 120:
                    self.recent_files.pop(i)
                    return True
        return False

    def _is_echo(self, peer, text):
        now = time.time()
        with self.lock:
            for i, r in enumerate(self.recent_sends):
                if r["peer"] == peer and r["text"] == text and now - r["ts"] < 120:
                    self.recent_sends.pop(i)
                    return True
        return False

    # ---------- bindings ----------
    def add_binding(self, external_group_id, channel_id, webhook_url):
        if not external_group_id or not channel_id or not webhook_url:
            raise ApiError(400, "externalGroupId, channelId and webhookUrl are required")
        if not webhook_url.startswith("http://") and not webhook_url.startswith("https://"):
            raise ApiError(400, "webhookUrl must be http(s)")
        with self.lock:
            bindings = self.state.setdefault("bindings", {})
            bindings.setdefault(external_group_id, {})[channel_id] = webhook_url
            self._save_state()

    def remove_binding(self, external_group_id, channel_id):
        with self.lock:
            bindings = self.state.get("bindings") or {}
            entry = bindings.get(external_group_id)
            if isinstance(entry, dict):
                entry.pop(channel_id, None)
                if not entry:
                    bindings.pop(external_group_id, None)
                self._save_state()

    # ---------- inbound ----------
    def _stop_reader(self):
        proc = self.reader_proc
        self.reader_proc = None
        if proc and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass

    def _start_reader(self):
        with self.reader_lock:
            if self.reader_proc is not None and self.reader_proc.poll() is None:
                return
            # Drain anything already pending (e.g. messages from before login) so only new messages are forwarded.
            try:
                self._cli(["read"], timeout=90)
            except Exception as e:
                self._log(f"baseline read failed: {e!r}")
            cmd = [str(self.cli), "--config-dir", str(self.config_dir), "--backend", "native", "--profile", self.profile, "read", "--follow", "--json"]
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", creationflags=CREATE_NO_WINDOW)
            self.reader_proc = proc
            self._log(f"reader started pid={proc.pid}")
            threading.Thread(target=self._reader_stdout, args=(proc,), daemon=True).start()
            threading.Thread(target=self._reader_stderr, args=(proc,), daemon=True).start()

    def _reader_stderr(self, proc):
        try:
            for line in proc.stderr or []:
                line = line.strip()
                if line:
                    self._log(f"reader stderr: {line[:200]}")
        except Exception:
            pass

    def _reader_stdout(self, proc):
        try:
            for line in proc.stdout or []:
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    continue
                threading.Thread(target=self._handle_message, args=(msg,), daemon=True).start()
        except Exception as e:
            self._log(f"reader stdout error: {e!r}")
        finally:
            rc = proc.poll()
            self._log(f"reader exited rc={rc}")

    def _download_attachment(self, m):
        """Download an inbound WeChat image/file message so Nexus agents can read it."""
        mtype = int(m.get("type") or 0)
        if mtype not in (3, 49):
            return None
        mid = str(m.get("id") or "").strip()
        if not mid:
            return None
        raw_text = str(m.get("text") or "")
        if mtype == 49:
            # Only real file messages (appmsg type 6 with appattach); links/cards stay placeholders.
            if "<type>6</type>" not in raw_text and "<appattach" not in raw_text:
                return None
            title = ""
            mt = re.search(r"<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</title>", raw_text, re.S)
            if mt:
                title = mt.group(1).strip()
            name = title or f"wechat-file-{mid}.bin"
            if "." not in Path(name).name:
                mext = re.search(r"<fileext>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</fileext>", raw_text, re.S)
                if mext and mext.group(1).strip():
                    name = f"{name}.{mext.group(1).strip()}"
        else:
            name = f"wechat-image-{mid}.jpg"
        name = Path(name.replace("\\", "/")).name
        name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip() or f"wechat-{mid}.bin"
        inbox = self.state_path.parent / "inbox"
        inbox.mkdir(parents=True, exist_ok=True)
        out = inbox / f"{secrets.token_hex(4)}-{name}"
        try:
            r = self._cli(["attachment", "--id", mid, "--output", str(out)], timeout=90)
            if r.returncode != 0 or not out.exists() or out.stat().st_size == 0:
                self._log(f"attachment download failed id={mid}: {(r.stderr or r.stdout or '').strip()[:160]}")
                return None
            data = out.read_bytes()
            if not data or len(data) > 32 * 1024 * 1024:
                return None
            mime = mimetypes.guess_type(name)[0] or ("image/jpeg" if mtype == 3 else "application/octet-stream")
            return {"name": name, "mime": mime, "size": len(data), "dataBase64": base64.b64encode(data).decode("ascii")}
        except Exception as e:
            self._log(f"attachment download error id={mid}: {e!r}")
            return None
        finally:
            try:
                out.unlink()
            except Exception:
                pass

    def _is_official_account(self, wxid):
        """Official/service accounts (公众号/服务号) push broadcasts; they are not chat participants."""
        if not wxid:
            return False
        wxid = str(wxid)
        if wxid.startswith("gh_"):
            return True
        if wxid == "filehelper" or wxid == self.self_username:
            return False
        c = self.contacts_by_id.get(wxid) or {}
        try:
            vf = int(c.get("verify_flag") or 0)
        except Exception:
            vf = 0
        return bool(vf & 8)

    def _sender_name(self, room, wxid):
        if not wxid:
            return ""
        room_contact = self.contacts_by_id.get(room) or {}
        members = room_contact.get("members") if isinstance(room_contact.get("members"), dict) else {}
        if members.get(wxid):
            return str(members[wxid])
        c = self.contacts_by_id.get(wxid) or {}
        return str(c.get("remark") or c.get("nickname") or "")

    def _handle_message(self, m):
        try:
            peer = str(m.get("peer") or "")
            outgoing = bool(m.get("outgoing"))
            is_group = peer.endswith("@chatroom")
            with self.lock:
                bindings = self.state.get("bindings") or {}
                targets = dict(bindings.get(peer) or {}) if is_group else dict(bindings.get("direct") or {})
            if not targets:
                return
            if not self.contacts_by_id:
                self._load_directory()
            mtype = int(m.get("type") or 0)
            if outgoing and mtype != 1 and self._is_file_echo(peer):
                return
            if is_group:
                external_group = peer
                if outgoing:
                    # Messages the user sends from their phone in a bound WeChat group (same account).
                    text = str(m.get("text") or "")
                    if self._is_echo(peer, text) or self._is_announcement_echo(text):
                        return
                    sender = self.self_username
                    name = self.self_name or "我"
                else:
                    sender = str(m.get("sender") or m.get("from") or "")
                    if self._is_official_account(sender):
                        return
                    name = self._sender_name(peer, sender) or sender
                if mtype != 1:
                    att = self._download_attachment(m)
                    if att:
                        auto = outgoing
                        payload = {
                            "externalId": sender, "senderName": name,
                            "content": f"[{'图片' if mtype == 3 else '文件'}] {att['name']}",
                            "externalGroupId": external_group, "atBot": auto, "trigger": "auto" if auto else "mentioned",
                            "files": [att],
                        }
                    else:
                        payload = {
                            "externalId": sender, "senderName": name,
                            "content": PLACEHOLDER_TYPES.get(mtype, f"[消息类型{mtype}]"),
                            "externalGroupId": external_group, "atBot": False, "trigger": "never",
                        }
                else:
                    text = str(m.get("text") or "")
                    at_bot = outgoing
                    if not outgoing and self.self_name and ("@" + self.self_name) in text:
                        at_bot = True
                        text = re.sub("@" + re.escape(self.self_name) + r"[\s\u2005]*", "", text, count=1)
                    text = text.strip()
                    if not text:
                        return
                    payload = {
                        "externalId": sender, "senderName": name, "content": text,
                        "externalGroupId": external_group, "atBot": at_bot, "trigger": "auto" if at_bot else "mentioned",
                    }
            else:
                # Private chat (filehelper or a friend) routed by the "direct" binding into the Nexus group.
                external_group = "direct"
                if outgoing:
                    text = str(m.get("text") or "")
                    if self._is_echo(peer, text):
                        return
                    sender = self.self_username
                    name = self.self_name or "我"
                else:
                    sender = str(m.get("sender") or m.get("from") or peer)
                    if self._is_official_account(peer) or self._is_official_account(sender):
                        return
                    name = self._sender_name(peer, sender) or sender
                if peer == "filehelper":
                    name = "文件传输助手"
                if mtype != 1:
                    att = self._download_attachment(m)
                    if att:
                        payload = {
                            "externalId": sender, "senderName": name,
                            "content": f"[{'图片' if mtype == 3 else '文件'}] {att['name']}",
                            "externalGroupId": external_group, "atBot": False,
                            "trigger": "never",
                            "files": [att],
                        }
                    else:
                        payload = {
                            "externalId": sender, "senderName": name,
                            "content": PLACEHOLDER_TYPES.get(mtype, f"[消息类型{mtype}]"),
                            "externalGroupId": external_group, "atBot": False, "trigger": "never",
                        }
                else:
                    text = str(m.get("text") or "").strip()
                    if not text:
                        return
                    payload = {
                        "externalId": sender, "senderName": name, "content": text,
                        "externalGroupId": external_group, "atBot": False,
                        "trigger": "never",
                    }
                if outgoing:
                    with self.lock:
                        dp = self.state.setdefault("direct_peer", {})
                        for cid in targets:
                            dp[str(cid)] = peer
                        self._save_state()
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            for channel_id, webhook_url in targets.items():
                try:
                    req = urllib.request.Request(str(webhook_url), data=body, headers={"content-type": "application/json"}, method="POST")
                    with urllib.request.urlopen(req, timeout=8) as resp:
                        resp.read()
                except Exception as e:
                    self._log(f"webhook post failed channel={channel_id}: {e!r}")
        except Exception as e:
            self._log(f"handle_message error: {e!r}")

    # ---------- background monitor ----------
    def _monitor(self):
        while not self._stop.is_set():
            try:
                raw = self._status_raw()
                logged_in = bool(raw.get("logged_in"))
                if logged_in:
                    if self.reader_proc is None or self.reader_proc.poll() is not None:
                        if not self.contacts_by_id:
                            self._load_directory()
                        self._start_reader()
                    elif time.time() - self.directory_at > 60:
                        self._load_directory()
                else:
                    if self.reader_proc is not None:
                        self._stop_reader()
                    with self.lock:
                        if self.login_proc is not None and self.login_proc.poll() is not None:
                            # login finished: if it succeeded the next loop sees logged_in; clear stale QR otherwise
                            if not (self.qr_path.exists() and time.time() - self.qr_path.stat().st_mtime < 110):
                                self.login_proc = None
            except Exception as e:
                self._log(f"monitor error: {e!r}")
            self._stop.wait(2)


def make_handler(bridge):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            return

        def _send(self, code, obj):
            data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.close_connection = True
            self.send_response(code)
            self.send_header("content-type", "application/json; charset=utf-8")
            self.send_header("content-length", str(len(data)))
            self.send_header("connection", "close")
            self.end_headers()
            self.wfile.write(data)

        def handle_one_request(self):
            try:
                super().handle_one_request()
            except (ConnectionResetError, BrokenPipeError, ConnectionAbortedError):
                self.close_connection = True

        def _auth(self):
            path = self.path.split("?", 1)[0]
            if path == "/health":
                return True
            token = self.headers.get("x-bridge-token") or ""
            auth = self.headers.get("authorization") or ""
            if not token and auth.lower().startswith("bearer "):
                token = auth[7:].strip()
            return secrets.compare_digest(token, bridge.token)

        def _body(self):
            try:
                n = int(self.headers.get("content-length") or 0)
            except ValueError:
                n = 0
            if n > 45 * 1024 * 1024:
                raise ApiError(413, "payload too large")
            raw = self.rfile.read(n) if n > 0 else b""
            if not raw:
                return {}
            try:
                return json.loads(raw.decode("utf-8"))
            except Exception:
                raise ApiError(400, "invalid json")

        def _dispatch(self, method):
            try:
                if not self._auth():
                    return self._send(401, {"error": "unauthorized"})
                path = self.path.split("?", 1)[0]
                if method == "GET" and path == "/health":
                    return self._send(200, {"ok": True, "name": "nexus-wechat-bridge"})
                if method == "GET" and path == "/status":
                    return self._send(200, bridge.status())
                if method == "GET" and path == "/qrcode":
                    return self._send(200, bridge.qrcode())
                if method == "POST" and path == "/logout":
                    bridge.logout()
                    return self._send(200, {"ok": True})
                if method == "GET" and path == "/groups":
                    return self._send(200, {"groups": bridge.groups()})
                if method == "POST" and path == "/create-group":
                    b = self._body()
                    return self._send(200, bridge.create_group(str(b.get("name") or "")))
                if method == "POST" and path == "/send-file":
                    b = self._body()
                    return self._send(200, {"ok": bridge.send_file(str(b.get("groupId") or ""), str(b.get("name") or ""), str(b.get("mime") or ""), str(b.get("dataBase64") or ""), str(b.get("channelId") or ""))})
                if method == "POST" and path == "/send":
                    b = self._body()
                    return self._send(200, {"ok": bridge.send(str(b.get("groupId") or ""), str(b.get("text") or ""), str(b.get("channelId") or ""))})
                if method == "POST" and path == "/send-rich":
                    b = self._body()
                    return self._send(200, {"ok": bridge.send_rich(str(b.get("groupId") or ""), str(b.get("text") or ""), str(b.get("header") or ""), str(b.get("channelId") or ""))})
                if method == "POST" and path == "/announcement":
                    b = self._body()
                    return self._send(200, {"ok": bridge.set_announcement(str(b.get("groupId") or ""), str(b.get("text") or ""))})
                if method == "POST" and path == "/bindings":
                    b = self._body()
                    bridge.add_binding(str(b.get("externalGroupId") or ""), str(b.get("channelId") or ""), str(b.get("webhookUrl") or ""))
                    return self._send(200, {"ok": True})
                if method == "POST" and path == "/unbind":
                    b = self._body()
                    bridge.remove_binding(str(b.get("externalGroupId") or ""), str(b.get("channelId") or ""))
                    return self._send(200, {"ok": True})
                if method == "GET" and path == "/bindings":
                    return self._send(200, {"bindings": bridge.state.get("bindings") or {}})
                return self._send(404, {"error": "not found"})
            except ApiError as e:
                return self._send(e.code, {"error": e.message})
            except Exception as e:
                bridge._log(f"http error {method} {self.path}: {e!r}")
                return self._send(500, {"error": str(e)})

        def do_GET(self):
            self._dispatch("GET")

        def do_POST(self):
            self._dispatch("POST")

    return Handler


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=18090)
    ap.add_argument("--token-file", required=True)
    ap.add_argument("--state-file", required=True)
    ap.add_argument("--wechat-cli", required=True)
    ap.add_argument("--config-dir", required=True)
    ap.add_argument("--profile", default="tablet")
    ap.add_argument("--log-file", default="")
    args = ap.parse_args()
    bridge = Bridge(args)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(bridge))
    bridge._log(f"listening on {args.host}:{args.port} (wechat-cli: {args.wechat_cli}, profile: {args.profile})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
