"""Start the local Slice Atlas workbench."""
from __future__ import annotations

import argparse
from collections import OrderedDict
from errno import EADDRINUSE
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import struct
import sys
from threading import Lock, Thread, Timer
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4
import webbrowser
import zlib

from figures import OCCLUSION_FILL_DEFAULTS, PALETTES, Options, browser_scene, bundle, draw, label_coordinates, palette_colors
from mesh import MAX_SLICES, Model


ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
MAX_UPLOAD = 128 * 1024 * 1024
MODEL_ERRORS = (ValueError, TypeError, AttributeError, IndexError, OverflowError, struct.error, zlib.error)
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/orbit.js": ("orbit.js", "text/javascript; charset=utf-8"),
    "/workbench.js": ("workbench.js", "text/javascript; charset=utf-8"),
}


class Workbench(ThreadingHTTPServer):
    def __init__(self, address, default):
        super().__init__(address, Handler)
        self.models = OrderedDict()
        self.lock = Lock()
        self.default = self.add_model(default) if default else None

    def add_model(self, model):
        key = uuid4().hex
        with self.lock:
            self.models[key] = model
            if len(self.models) > 4:
                discard = next(k for k in self.models if k != self.default)
                self.models.pop(discard)
        return key

    def get_model(self, key):
        with self.lock:
            model = self.models.get(key)
            if model:
                self.models.move_to_end(key)
            return model


class Handler(BaseHTTPRequestHandler):
    server: Workbench

    def send(self, status, content_type, body):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; "
                         "script-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def json(self, response, status=200):
        self.send(status, "application/json; charset=utf-8",
                  json.dumps(response, ensure_ascii=False, allow_nan=False).encode())

    def check_origin(self):
        port = self.server.server_port
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        origin = self.headers.get("Origin")
        return self.headers.get("Host") in hosts and (origin is None or origin in {f"http://{h}" for h in hosts})

    def source(self, model, key):
        if not model:
            return None
        colors = {name: palette_colors(name, len(model.meshes)) for name in PALETTES}
        return {"id": key, **model.metadata(), "palette_colors": colors}

    def do_GET(self):
        if not self.check_origin():
            self.json({"error": "请通过本机工作台地址打开。"}, 403)
            return
        url = urlsplit(self.path)
        path = url.path
        if path in ASSETS:
            filename, content_type = ASSETS[path]
            self.send(200, content_type, (WEB / filename).read_bytes())
        elif path == "/api/start":
            key = self.server.default
            self.json({"model": self.source(self.server.get_model(key), key),
                       "palettes": PALETTES, "max_slices": MAX_SLICES,
                       "occlusion_fill_defaults": OCCLUSION_FILL_DEFAULTS})
        elif path == "/api/preview-mesh":
            key = parse_qs(url.query).get("id", [""])[0]
            model = self.server.get_model(key)
            if not model:
                self.json({"error": "这个模型已离开当前会话，请重新导入。"}, 410)
                return
            self.send(200, "application/octet-stream", model.surface.browser_mesh())
        elif path == "/favicon.ico":
            self.send(204, "image/x-icon", b"")
        else:
            self.json({"error": "页面不存在。"}, 404)

    def payload(self, limit):
        size = int(self.headers.get("Content-Length", "0"))
        if not 0 < size <= limit:
            raise ValueError(f"请选择小于 {limit // (1024 * 1024)} MB 的文件。" if limit == MAX_UPLOAD else "请求大小无效。")
        data = self.rfile.read(size)
        if len(data) != size:
            raise ValueError("文件传输中断。")
        return data

    def do_POST(self):
        if not self.check_origin():
            self.json({"error": "请通过本机工作台地址打开。"}, 403)
            return
        url = urlsplit(self.path)
        try:
            if url.path == "/api/model":
                name = parse_qs(url.query).get("name", [""])[0]
                name = name.replace("\\", "/").rsplit("/", 1)[-1]
                model = Model(name, self.payload(MAX_UPLOAD))
                key = self.server.add_model(model)
                self.json(self.source(model, key))
            elif url.path in {"/api/figure", "/api/bundle", "/api/labels"}:
                request = json.loads(self.payload(2 * 1024 * 1024))
                key = request.get("id")
                model = self.server.get_model(key) if isinstance(key, str) else None
                if not model:
                    self.json({"error": "这个模型已离开当前会话，请重新导入。"}, 410)
                    return
                if url.path == "/api/labels":
                    self.send(200, "text/csv; charset=utf-8", label_coordinates(model))
                    return
                options = Options.parse(request, model)
                if url.path == "/api/bundle":
                    self.send(200, "application/zip", bundle(model, options))
                else:
                    cuts = [model.cut(options.axis, position) for position in options.positions]
                    svg, sections = draw(model, options, cuts)
                    result = {"svg": svg, "sections": sections}
                    if request.get("prepare_orbit") is True:
                        result["orbit"] = browser_scene(model, options, cuts)
                    self.json(result)
            else:
                self.json({"error": "接口不存在。"}, 404)
        except MODEL_ERRORS as error:
            self.json({"error": str(error) if isinstance(error, ValueError) else "无法读取该文件或设置。"}, 400)

    def log_message(self, format, *args):
        if len(args) >= 2 and str(args[1]).startswith(("4", "5")):
            super().log_message(format, *args)


def listen(port, model, desktop):
    try:
        return Workbench(("127.0.0.1", port), model)
    except OSError as error:
        if not desktop or error.errno != EADDRINUSE:
            raise
        return Workbench(("127.0.0.1", 0), model)


def wait_for_desktop(server):
    sys.stdin.buffer.read()
    server.shutdown()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", nargs="?", type=Path, help="打开指定 FBX/OBJ 文件，默认使用 A1.fbx")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--desktop", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    path = args.model or ROOT / "A1.fbx"
    default = None
    if path.exists() or args.model or args.desktop:
        try:
            if path.stat().st_size > MAX_UPLOAD:
                raise ValueError("默认模型超过 128 MB。")
            default = Model(path.name, path.read_bytes())
        except (OSError, *MODEL_ERRORS) as error:
            parser.exit(1, f"无法打开模型 {path.name}。{error}\n")
    try:
        server = listen(args.port, default, args.desktop)
    except OSError as error:
        parser.exit(1, f"无法启动本机服务。{error}\n可使用 --port 8766 更换端口。\n")
    with server:
        url = f"http://127.0.0.1:{server.server_port}/"
        if args.desktop:
            print(url, flush=True)
            Thread(target=wait_for_desktop, args=(server,), daemon=True).start()
        else:
            print(f"切片工作台 {url}  （Ctrl+C 停止）", flush=True)
            if not args.no_browser:
                opener = Timer(.4, webbrowser.open, args=(url,))
                opener.daemon = True
                opener.start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
