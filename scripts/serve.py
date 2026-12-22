#!/usr/bin/env python3
"""Web server for the CloudPets uploader.

Serves the web app (Web Bluetooth needs a secure context, so either this server
terminates TLS itself or it runs behind a TLS-terminating proxy/ingress) and
provides a small API:

  GET    /healthz                 -> "ok"
  POST   /encode                  -> body = recorded audio (any ffmpeg-readable
                                     format), response = CloudPets .au bytes
  GET    /api/files               -> JSON list of stored messages
  POST   /api/files?name=NAME     -> store a message; the body is either a
                                     CloudPets .au (stored as is) or any audio
                                     ffmpeg can read (encoded first);
                                     a taken name gets a suffix, or with
                                     &replace=1 its message is replaced
  GET    /api/files/NAME          -> the .au bytes (?download=1 to save it)
  GET    /api/files/NAME?format=wav  -> decoded WAV for playback in a browser
  PATCH  /api/files/NAME?name=NEW -> rename a stored message (JSON info back)
  GET    /api/slots               -> JSON {"1".."5": {label, seconds, time} | null}:
                                     what was last uploaded to each toy slot
  PUT    /api/slots/N?label=TEXT  -> remember slot N; the body is the .au data
  GET    /api/slots/N             -> the .au data last uploaded to slot N
  DELETE /api/slots/N             -> forget slot N
  DELETE /api/files/NAME          -> delete a stored message
  POST   /api/log                 -> body = log lines of the page, printed
                                     to the server log (for debugging)

Configuration via environment variables:
  CP_PORT        listen port              (default 1234, or argv[1])
  CP_WEB_DIR     static web root          (default <repo>/web)
  CP_DATA_DIR    stored messages          (default <repo>/data)
  CP_ENC         cp_g7221 binary          (default <repo>/out/cp_g7221)
  CP_TLS         serve HTTPS (1) or plain (default 1); set to 0 behind a
                 HTTP (0)                 TLS-terminating proxy or ingress
  CP_CERT_DIR    TLS cert directory       (default <repo>/.certs)
  CP_CERT_SAN    subjectAltName for the   (default DNS:localhost)
                 self-signed cert, e.g. "IP:192.168.1.10,DNS:teddy.local";
                 the cert is regenerated when this changes
  CP_MAX_SEC     max message length (s)   (default 40)
  CP_MAX_UPLOAD  max request body (MiB)   (default 20)
"""

import http.server
import json
import os
import re
import shutil
import signal
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)


def env_bool(name, default):
    value = os.environ.get(name)
    if value is None or value == "":
        return default
    return value.strip().lower() not in ("0", "false", "no", "off")


PORT = int(os.environ.get("CP_PORT", sys.argv[1] if len(sys.argv) > 1 else "1234"))
WEB = os.environ.get("CP_WEB_DIR", os.path.join(REPO, "web"))
DATA = os.environ.get("CP_DATA_DIR", os.path.join(REPO, "data"))
ENC = os.environ.get("CP_ENC", os.path.join(REPO, "out", "cp_g7221"))
TLS = env_bool("CP_TLS", True)
CERT_DIR = os.environ.get("CP_CERT_DIR", os.path.join(REPO, ".certs"))
CERT_SAN = os.environ.get("CP_CERT_SAN", "DNS:localhost")
MAX_SEC = int(os.environ.get("CP_MAX_SEC", "40"))
MAX_UPLOAD = int(os.environ.get("CP_MAX_UPLOAD", "20")) * 1024 * 1024
# Log lines the page sends to POST /api/log (printed to the server log).
CLIENT_LOG_MAX = 64 * 1024
CLIENT_LOG_LINES = 200
CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")
CERT = os.path.join(CERT_DIR, "cert.pem")
KEY = os.path.join(CERT_DIR, "key.pem")
SAN_FILE = os.path.join(CERT_DIR, "san.txt")

AU_HEADER = 32
AU_BYTES_PER_SEC = 2000  # 16 kbit/s G.722.1
TOOL_TIMEOUT = 120  # seconds for ffmpeg / cp_g7221
NAME_BAD_CHARS = re.compile(r"[^A-Za-z0-9._-]+")


class HttpError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def ensure_cert():
    """Create a self-signed cert, or recreate it when CP_CERT_SAN changed."""
    try:
        with open(SAN_FILE) as f:
            current_san = f.read().strip()
    except OSError:
        current_san = None
    if os.path.exists(CERT) and os.path.exists(KEY) and current_san in (None, CERT_SAN):
        return
    os.makedirs(CERT_DIR, exist_ok=True)
    print(f"Generating self-signed cert (SAN: {CERT_SAN})", flush=True)
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "3650",
            "-keyout",
            KEY,
            "-out",
            CERT,
            "-subj",
            "/CN=cloudpets-uploader",
            "-addext",
            f"subjectAltName={CERT_SAN}",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    os.chmod(KEY, 0o600)
    with open(SAN_FILE, "w") as f:
        f.write(CERT_SAN + "\n")


def run_tool(cmd):
    try:
        subprocess.run(cmd, check=True, capture_output=True, timeout=TOOL_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise HttpError(500, f"{os.path.basename(cmd[0])} timed out")
    except subprocess.CalledProcessError as e:
        detail = e.stderr.decode(errors="replace").strip().splitlines()
        raise HttpError(
            422,
            "could not convert audio: " + (detail[-1] if detail else "unknown error"),
        )


def encode_audio(raw: bytes) -> bytes:
    """Recorded audio -> 16 kHz mono 16-bit WAV -> CloudPets .au bytes."""
    tmp = tempfile.mkdtemp(prefix="cpenc_")
    try:
        src = os.path.join(tmp, "in.bin")
        wav = os.path.join(tmp, "m.wav")
        au = os.path.join(tmp, "out.au")
        with open(src, "wb") as f:
            f.write(raw)
        run_tool(
            [
                "ffmpeg",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                src,
                "-t",
                str(MAX_SEC),
                "-ac",
                "1",
                "-ar",
                "16000",
                "-sample_fmt",
                "s16",
                "-af",
                "loudnorm=I=-16:TP=-1.5:LRA=11",
                wav,
            ]
        )
        run_tool([ENC, "encode", wav, au, "16000", "--bitrev"])
        with open(au, "rb") as f:
            return f.read()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def decode_to_wav(path: str) -> bytes:
    tmp = tempfile.mkdtemp(prefix="cpdec_")
    try:
        wav = os.path.join(tmp, "out.wav")
        run_tool([ENC, "decode", path, wav, "16000", "--bitrev"])
        with open(wav, "rb") as f:
            return f.read()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def is_au(data: bytes) -> bool:
    return len(data) > AU_HEADER and data[:2] == b"AU"


def clean_name(raw: str):
    """User-supplied name -> safe "<name>.au", or None if nothing is left."""
    base = os.path.basename((raw or "").strip())
    if base.lower().endswith(".au"):
        base = base[:-3]
    base = NAME_BAD_CHARS.sub("-", base).strip(".-_")[:64]
    return base + ".au" if base else None


def stored_path(name: str) -> str:
    """Path of an existing stored message; rejects anything but plain names."""
    if not name or clean_name(name) != name:
        raise HttpError(404, "no such file")
    path = os.path.join(DATA, name)
    if not os.path.isfile(path):
        raise HttpError(404, "no such file")
    return path


def unique_name(name: str) -> str:
    stem = name[:-3]
    candidate, n = name, 2
    while os.path.exists(os.path.join(DATA, candidate)):
        candidate = f"{stem}-{n}.au"
        n += 1
    return candidate


def file_info(name: str) -> dict:
    st = os.stat(os.path.join(DATA, name))
    return {
        "name": name,
        "size": st.st_size,
        "seconds": round(max(st.st_size - AU_HEADER, 0) / AU_BYTES_PER_SEC, 1),
        "mtime": int(st.st_mtime),
    }


# ---- slot map: a copy of what was last uploaded to each toy slot, so the
# page knows how long each slot plays and can put messages back after a game.
SLOTS = range(1, 6)
SLOT_DIR = os.path.join(DATA, ".slots")
SLOT_META = os.path.join(SLOT_DIR, "slots.json")
slot_lock = threading.Lock()


def slot_number(raw: str) -> int:
    if raw.isdigit() and int(raw) in SLOTS:
        return int(raw)
    raise HttpError(404, "no such slot")


def read_slots() -> dict:
    try:
        with open(SLOT_META) as f:
            meta = json.load(f)
    except (OSError, ValueError):
        meta = {}
    return {str(n): meta.get(str(n)) for n in SLOTS}


def write_slots(meta: dict) -> None:
    os.makedirs(SLOT_DIR, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=SLOT_DIR, prefix=".meta-")
    with os.fdopen(fd, "w") as f:
        json.dump(meta, f)
    os.replace(tmp, SLOT_META)


def remember_slot(n: int, label: str, data: bytes) -> dict:
    if not is_au(data):
        raise HttpError(400, "not a CloudPets .au file")
    entry = {
        "label": CONTROL_CHARS.sub("", label)[:80] or f"slot {n}",
        "seconds": round(max(len(data) - AU_HEADER, 0) / AU_BYTES_PER_SEC, 1),
        "time": int(time.time()),
    }
    with slot_lock:
        os.makedirs(SLOT_DIR, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=SLOT_DIR, prefix=".upload-")
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, os.path.join(SLOT_DIR, f"{n}.au"))
        meta = read_slots()
        meta[str(n)] = entry
        write_slots(meta)
    return entry


def forget_slot(n: int) -> None:
    with slot_lock:
        meta = read_slots()
        meta[str(n)] = None
        write_slots(meta)
        path = os.path.join(SLOT_DIR, f"{n}.au")
        if os.path.exists(path):
            os.unlink(path)


def list_files() -> list:
    names = [f for f in os.listdir(DATA) if f.endswith(".au") and clean_name(f) == f]
    return sorted((file_info(n) for n in names), key=lambda i: i["mtime"], reverse=True)


def rename_file(old: str, raw_new: str) -> dict:
    """Rename a stored message; a taken name gets a numeric suffix."""
    src = stored_path(old)
    new = clean_name(raw_new)
    if not new:
        raise HttpError(400, "invalid name")
    if new == old:
        return file_info(old)
    while True:
        target = unique_name(new)
        try:
            os.link(src, os.path.join(DATA, target))  # fails if it exists: no overwrite
            break
        except FileExistsError:
            continue
    os.unlink(src)
    return file_info(target)


def store_file(name: str, data: bytes, replace: bool = False) -> dict:
    if not replace:
        name = unique_name(name)
    fd, tmp = tempfile.mkstemp(dir=DATA, prefix=".upload-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.chmod(tmp, 0o644)
        os.replace(tmp, os.path.join(DATA, name))
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    return file_info(name)


class Handler(http.server.SimpleHTTPRequestHandler):
    timeout = 120  # drop idle or stuck connections

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=WEB, **kw)

    # ---- helpers ----
    def _send(self, code, body=b"", ctype="text/plain; charset=utf-8", headers=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj).encode(), "application/json")

    def _body(self) -> bytes:
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            raise HttpError(411, "Content-Length required")
        if length > MAX_UPLOAD:
            self.close_connection = True
            raise HttpError(413, f"body larger than {MAX_UPLOAD // (1024 * 1024)} MiB")
        if length <= 0:
            raise HttpError(400, "empty body")
        return self.rfile.read(length)

    def _route(self):
        url = urllib.parse.urlsplit(self.path)
        return url.path, urllib.parse.parse_qs(url.query)

    def _dispatch(self, fn):
        try:
            fn()
        except HttpError as e:
            self._send(e.code, e.message.encode())

    @staticmethod
    def _api_file_name(path):
        return urllib.parse.unquote(path[len("/api/files/") :])

    # ---- methods ----
    def do_GET(self):
        self._dispatch(self._get)

    def do_HEAD(self):
        self._dispatch(self._get)

    def do_POST(self):
        self._dispatch(self._post)

    def do_DELETE(self):
        self._dispatch(self._delete)

    def do_PATCH(self):
        self._dispatch(self._patch)

    def do_PUT(self):
        self._dispatch(self._put)

    def _put(self):
        path, query = self._route()
        if not path.startswith("/api/slots/"):
            raise HttpError(404, "not found")
        n = slot_number(path[len("/api/slots/") :])
        self._json(200, remember_slot(n, query.get("label", [""])[0], self._body()))

    def _get(self):
        path, query = self._route()
        if path == "/healthz":
            self._send(200, b"ok")
        elif path == "/api/files":
            self._json(200, list_files())
        elif path == "/api/slots":
            self._json(200, read_slots())
        elif path.startswith("/api/slots/"):
            fpath = os.path.join(
                SLOT_DIR, f"{slot_number(path[len('/api/slots/') :])}.au"
            )
            if not os.path.exists(fpath):
                raise HttpError(404, "nothing remembered for this slot")
            with open(fpath, "rb") as f:
                self._send(200, f.read(), "application/octet-stream")
        elif path.startswith("/api/files/"):
            name = self._api_file_name(path)
            fpath = stored_path(name)
            if query.get("format") == ["wav"]:
                self._send(200, decode_to_wav(fpath), "audio/wav")
                return
            with open(fpath, "rb") as f:
                data = f.read()
            headers = {}
            if query.get("download") == ["1"]:
                headers["Content-Disposition"] = f'attachment; filename="{name}"'
            self._send(200, data, "application/octet-stream", headers)
        elif any(part.startswith(".") for part in path.split("/") if part):
            raise HttpError(404, "not found")  # never serve dotfiles
        elif self.command == "HEAD":
            super().do_HEAD()
        else:
            super().do_GET()

    def _post(self):
        path, query = self._route()
        if path == "/encode":
            self._send(200, encode_audio(self._body()), "application/octet-stream")
        elif path == "/api/files":
            raw = self._body()
            name = clean_name(query.get("name", [""])[0]) or time.strftime(
                "recording-%Y%m%d-%H%M%S.au"
            )
            data = raw if is_au(raw) else encode_audio(raw)
            replace = query.get("replace", [""])[0] == "1"
            self._json(201, store_file(name, data, replace))
        elif path == "/api/log":
            self._client_log()
        else:
            raise HttpError(404, "not found")

    def _client_log(self):
        """Print the page's log lines so they show up in the server log."""
        raw = self._body()
        if len(raw) > CLIENT_LOG_MAX:
            raise HttpError(413, "log batch too large")
        for line in raw.decode("utf-8", "replace").splitlines()[:CLIENT_LOG_LINES]:
            line = CONTROL_CHARS.sub("", line)[:500]
            if line:
                sys.stderr.write(f"{self.address_string()} [page] {line}\n")
        self._send(204)

    def _patch(self):
        path, query = self._route()
        if not path.startswith("/api/files/"):
            raise HttpError(404, "not found")
        self._json(
            200, rename_file(self._api_file_name(path), query.get("name", [""])[0])
        )

    def _delete(self):
        path, _ = self._route()
        if path.startswith("/api/slots/"):
            forget_slot(slot_number(path[len("/api/slots/") :]))
            self._send(204)
            return
        if not path.startswith("/api/files/"):
            raise HttpError(404, "not found")
        os.unlink(stored_path(self._api_file_name(path)))
        self._send(204)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def log_message(self, fmt, *args):
        if self.path in ("/healthz", "/api/log"):
            return
        sys.stderr.write(f"{self.address_string()} - {fmt % args}\n")


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    ssl_ctx = None

    def get_request(self):
        sock, addr = super().get_request()
        sock.settimeout(30)
        if self.ssl_ctx:
            # Handshake later, in the worker thread, so a slow or stuck client
            # cannot block the accept loop.
            sock = self.ssl_ctx.wrap_socket(
                sock, server_side=True, do_handshake_on_connect=False
            )
        return sock, addr

    def finish_request(self, request, client_address):
        if self.ssl_ctx:
            try:
                request.do_handshake()
            except (ssl.SSLError, OSError):
                return  # e.g. the browser rejected the self-signed cert
        super().finish_request(request, client_address)


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    os.makedirs(DATA, exist_ok=True)
    httpd = Server(("0.0.0.0", PORT), Handler)
    scheme = "http"
    if TLS:
        ensure_cert()
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(CERT, KEY)
        httpd.ssl_ctx = ctx
        scheme = "https"
    print(
        f"Serving {WEB} (messages in {DATA}) on {scheme}://0.0.0.0:{PORT}", flush=True
    )
    try:
        httpd.serve_forever()
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
