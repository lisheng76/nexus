#!/usr/bin/env python3
"""Nexus personal-WeChat bridge (Windows + WeChatFerry).

Runs on the Windows host that has WeChat 3.9.12.51 installed. The WeChat account logs in by
scanning the QR code shown in the Nexus channel settings page (the bridge captures the WeChat
login window and returns it as a PNG data URL).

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

WECHAT_EXE_DEFAULT = r"C:\Program Files (x86)\Tencent\WeChat\WeChat.exe"
PLACEHOLDER_TYPES = {3: "[图片]", 34: "[语音]", 43: "[视频]", 47: "[表情]", 49: "[文件或分享]", 37: "[好友申请]"}


class ApiError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class Bridge:
    def __init__(self, args):
        self.args = args
        self.port = args.port
        self.sdk_port = args.sdk_port
        self.capture_script = Path(args.capture_script)
        self.state_path = Path(args.state_file)
        self.log_path = Path(args.log_file) if args.log_file else None
        self.token = self._load_or_create_token(Path(args.token_file))
        self.state = self._load_state()
        self.lock = threading.RLock()
        self.wcf = None
        self.self_wxid = ""
        self.self_name = ""
        self.members_cache = {}
        self.init_error = ""
        self._recv_stop = threading.Event()
        threading.Thread(target=self._init_wcf, daemon=True).start()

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

    # ---------- WeChat / WeChatFerry ----------
    def _wechat_exe(self):
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Tencent\WeChat") as key:
                path, _ = winreg.QueryValueEx(key, "InstallPath")
                if path:
                    return str(Path(path) / "WeChat.exe")
        except Exception:
            pass
        return WECHAT_EXE_DEFAULT

    def _ensure_registry(self):
        try:
            import winreg
            exe = Path(WECHAT_EXE_DEFAULT)
            if not exe.exists():
                return
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\Tencent\WeChat") as key:
                try:
                    winreg.QueryValueEx(key, "InstallPath")
                except FileNotFoundError:
                    winreg.SetValueEx(key, "InstallPath", 0, winreg.REG_SZ, str(exe.parent))
        except Exception:
            pass

    def _wechat_running(self):
        try:
            out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq WeChat.exe", "/NH"], capture_output=True, text=True, timeout=10)
            return "WeChat.exe" in (out.stdout or "")
        except Exception:
            return False

    def _ensure_wechat_running(self):
        self._ensure_registry()
        if self._wechat_running():
            return
        exe = self._wechat_exe()
        if not Path(exe).exists():
            raise RuntimeError(f"WeChat.exe not found: {exe}")
        self._log(f"starting WeChat: {exe}")
        subprocess.Popen([exe], close_fds=True)
        for _ in range(40):
            time.sleep(0.5)
            if self._wechat_running():
                break
        time.sleep(5)  # let the login window come up before injecting

    def _init_wcf(self):
        try:
            self._ensure_wechat_running()
            from wcferry import Wcf  # imported lazily so /health works during startup
            self.wcf = Wcf(block=False, debug=False, port=self.sdk_port)
            self.init_error = ""
            self._log("wcferry initialized")
            try:
                self._start_receiver()
            except Exception as e:
                self._log(f"start receiver failed: {e!r}")
            self._refresh_self()
        except BaseException as e:  # noqa: BLE001 - keep the HTTP server alive and report the error
            self.init_error = repr(e)
            self._log(f"wcferry init failed: {e!r}")

    def _start_receiver(self):
        """Enable message delivery and read pushed messages ourselves.

        wcferry's enable_recv_msg dials the push port immediately, but the WeChat-side listener
        binds that port a moment later, so the dial can fail and the receive thread dies. Retry.
        """
        from wcferry import wcf_pb2
        req = wcf_pb2.Request()
        req.func = wcf_pb2.FUNC_ENABLE_RECV_TXT
        req.flag = False
        with self.lock:
            rsp = self.wcf._send_request(req)
        # status 0 = enabled now, 1 = already listening from an earlier session; both are fine.
        if rsp.status not in (0, 1):
            self._log(f"enable receive returned status {rsp.status}")
        stop_event = threading.Event()
        self._recv_stop = stop_event
        threading.Thread(target=self._recv_loop, args=(stop_event,), daemon=True).start()

    def _recv_loop(self, stop_event):
        import pynng
        from wcferry import wcf_pb2
        from wcferry.wxmsg import WxMsg
        url = f"tcp://127.0.0.1:{self.sdk_port + 1}"
        rsp = wcf_pb2.Response()
        while not stop_event.is_set():
            sock = pynng.Pair1()
            try:
                sock.send_timeout = 5000
                sock.dial(url, block=True)
                self._log("message receiver connected")
                while not stop_event.is_set():
                    data = sock.recv_msg().bytes
                    rsp.ParseFromString(data)
                    self._on_message(WxMsg(rsp.wxmsg))
            except Exception as e:
                if not stop_event.is_set():
                    self._log(f"receiver retry: {e!r}")
                    time.sleep(1)
            finally:
                try:
                    sock.close()
                except Exception:
                    pass

    def _rpc(self, fn, *args):
        with self.lock:
            if self.wcf is None:
                raise ApiError(503, "微信桥接尚未就绪" + (f"：{self.init_error}" if self.init_error else ""))
            return fn(*args)

    def _refresh_self(self):
        with self.lock:
            if self.wcf is None:
                return False
            try:
                if not self.wcf.is_login():
                    return False
                self.self_wxid = self.wcf.get_self_wxid() or ""
                info = self.wcf.get_user_info() or {}
                self.self_name = str(info.get("name") or self.self_name or "")
                return True
            except Exception as e:
                self.init_error = repr(e)
                return False

    def status(self):
        logged_in = False
        account = None
        try:
            if self.wcf is not None:
                logged_in = bool(self._rpc(self.wcf.is_login))
                if logged_in:
                    self._refresh_self()
                    account = {"wxid": self.self_wxid, "name": self.self_name}
        except Exception as e:
            self.init_error = repr(e)
        return {"loggedIn": logged_in, "account": account, "wechatRunning": self._wechat_running(), "bridgeError": self.init_error or None}

    def _capture_login_window(self):
        out = self.state_path.parent / "login-window.png"
        try:
            if out.exists():
                out.unlink()
        except Exception:
            pass
        try:
            subprocess.run(
                ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(self.capture_script), "-OutFile", str(out)],
                capture_output=True, text=True, timeout=25,
            )
        except Exception as e:
            self._log(f"capture login window failed: {e!r}")
            return ""
        if not out.exists():
            return ""
        try:
            data = base64.b64encode(out.read_bytes()).decode("ascii")
            return "data:image/png;base64," + data
        except Exception as e:
            self._log(f"encode login window failed: {e!r}")
            return ""

    def qrcode(self):
        st = self.status()
        if st["loggedIn"]:
            return {"loggedIn": True, "account": st["account"], "qrDataUrl": "", "capturedAt": None}
        if self.wcf is None:
            self._init_wcf()
        if not self._wechat_running():
            try:
                self._ensure_wechat_running()
            except Exception as e:
                self.init_error = repr(e)
        data_url = self._capture_login_window()
        if not data_url:
            time.sleep(2)
            data_url = self._capture_login_window()
        return {"loggedIn": False, "qrDataUrl": data_url, "capturedAt": int(time.time() * 1000) if data_url else None}

    def groups(self):
        if not self.status()["loggedIn"]:
            raise ApiError(409, "微信未登录")
        with self.lock:
            rows = None
            for sql in (
                "SELECT UserName, NickName, Remark FROM Contact WHERE UserName LIKE '%@chatroom'",
                "SELECT UserName, NickName FROM Contact WHERE UserName LIKE '%@chatroom'",
            ):
                try:
                    rows = self.wcf.query_sql("MicroMsg.db", sql)
                    break
                except Exception:
                    rows = None
            if rows is None:
                contacts = self.wcf.get_contacts() or []
                rows = [{"UserName": c.get("wxid", ""), "NickName": c.get("name", ""), "Remark": c.get("remark", "")} for c in contacts if str(c.get("wxid", "")).endswith("@chatroom")]
        out = []
        for r in rows or []:
            wid = str(r.get("UserName") or "")
            if not wid:
                continue
            name = str(r.get("Remark") or r.get("NickName") or wid)
            out.append({"id": wid, "name": name})
        out.sort(key=lambda g: g["name"])
        return out

    def send(self, group_id, text):
        if not group_id or not text:
            raise ApiError(400, "groupId and text are required")
        if not self.status()["loggedIn"]:
            raise ApiError(409, "微信未登录")
        ret = self._rpc(self.wcf.send_text, text, group_id)
        return ret == 0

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
    def _on_message(self, msg):
        try:
            if msg.from_self() or not msg.from_group():
                return
            threading.Thread(target=self._handle_message, args=(msg,), daemon=True).start()
        except Exception as e:
            self._log(f"on_message error: {e!r}")

    def _member_name(self, room, wxid):
        if not wxid:
            return ""
        now = time.time()
        cached = self.members_cache.get(room)
        if not cached or now - cached[0] > 60:
            try:
                members = self._rpc(self.wcf.get_chatroom_members, room) or {}
                cached = (now, members)
                self.members_cache[room] = cached
            except Exception as e:
                self._log(f"get_chatroom_members failed: {e!r}")
                cached = cached or (now, {})
        name = (cached[1] or {}).get(wxid) or ""
        if not name:
            try:
                safe = wxid.replace("'", "''")
                rows = self._rpc(self.wcf.query_sql, "MicroMsg.db", f"SELECT NickName, Remark FROM Contact WHERE UserName = '{safe}'")
                if rows:
                    name = str(rows[0].get("Remark") or rows[0].get("NickName") or "")
            except Exception:
                pass
        return name

    def _handle_message(self, msg):
        try:
            room = str(msg.roomid or "")
            with self.lock:
                targets = dict((self.state.get("bindings") or {}).get(room) or {})
            if not targets:
                return
            sender = str(msg.sender or "")
            name = self._member_name(room, sender) or sender
            mtype = int(msg.type or 0)
            if mtype != 1:
                payload = {
                    "externalId": sender, "senderName": name,
                    "content": PLACEHOLDER_TYPES.get(mtype, f"[消息类型{mtype}]"),
                    "externalGroupId": room, "atBot": False, "trigger": "never",
                }
            else:
                text = str(msg.content or "")
                prefix = re.match(r"^([^\s:]{2,64}):\n", text)
                if prefix and (prefix.group(1) == sender or prefix.group(1).endswith("@chatroom")):
                    text = text[prefix.end():]
                at_bot = False
                if self.self_wxid:
                    try:
                        at_bot = bool(msg.is_at(self.self_wxid))
                    except Exception:
                        at_bot = False
                if at_bot:
                    if self.self_name:
                        text = re.sub("@" + re.escape(self.self_name) + r"[\s\u2005]*", "", text, count=1)
                    else:
                        text = re.sub(r"^@\S+[\s\u2005]+", "", text, count=1)
                text = text.strip()
                if not text:
                    return
                payload = {
                    "externalId": sender, "senderName": name, "content": text,
                    "externalGroupId": room, "atBot": at_bot, "trigger": "auto" if at_bot else "mentioned",
                }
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

    # ---------- logout / restart ----------
    def logout(self):
        threading.Thread(target=self._do_logout, daemon=True).start()

    def _do_logout(self):
        time.sleep(0.3)
        self._recv_stop.set()
        with self.lock:
            self.wcf = None
            self.self_wxid = ""
            self.self_name = ""
            self.members_cache.clear()
        try:
            subprocess.run(["taskkill", "/IM", "WeChat.exe", "/F"], capture_output=True, timeout=10)
            subprocess.run(["taskkill", "/IM", "WeChatAppEx.exe", "/F"], capture_output=True, timeout=10)
        except Exception:
            pass
        # Forget the saved login so the next launch shows the QR login screen again.
        try:
            docs = Path(os.path.expanduser("~")) / "Documents" / "WeChat Files"
            cfg = docs / "All Users" / "config" / "config.data"
            if cfg.exists():
                cfg.unlink()
            if docs.exists():
                stamp = str(int(time.time()))
                for d in docs.iterdir():
                    if d.is_dir() and d.name.startswith("wxid_") and ".bak" not in d.name:
                        try:
                            d.rename(d.with_name(d.name + ".bak" + stamp))
                        except Exception:
                            pass
        except Exception as e:
            self._log(f"clear login data failed: {e!r}")
        time.sleep(1)
        self._log("logout: restarting WeChat for a fresh QR login")
        self._init_wcf()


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
            if n > 1024 * 1024:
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
                if method == "POST" and path == "/send":
                    b = self._body()
                    return self._send(200, {"ok": bridge.send(str(b.get("groupId") or ""), str(b.get("text") or ""))})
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
    ap.add_argument("--sdk-port", type=int, default=19086)
    ap.add_argument("--token-file", required=True)
    ap.add_argument("--state-file", required=True)
    ap.add_argument("--capture-script", required=True)
    ap.add_argument("--guard-script", default="")
    ap.add_argument("--log-file", default="")
    args = ap.parse_args()
    bridge = Bridge(args)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(bridge))
    bridge._log(f"listening on {args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
