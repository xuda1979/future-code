"""Optional stdlib HTTP server so projects can use the library over a socket
(no shared filesystem / no Python import coupling required).

Endpoints:
  GET  /health                 -> {status, docs, ...}
  GET  /search?q=...&k=5       -> [{id,title,kind,score,...}]
  POST /context  {"query","k","max_chars"} -> {"context": "..."}
  GET  /coverage?min_rate=...  -> coverage report

Stdlib only (http.server); runs anywhere Python runs.
"""
from __future__ import annotations

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

from .library import get_library


class _Handler(BaseHTTPRequestHandler):
    library = None  # set by serve()

    def _send(self, code: int, obj) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):  # quiet
        pass

    def do_GET(self) -> None:
        u = urlparse(self.path)
        q = parse_qs(u.query)
        lib = self.library
        if u.path == "/health":
            self._send(200, {"status": "ok", **lib.stats()})
        elif u.path == "/search":
            query = (q.get("q") or [""])[0]
            k = int((q.get("k") or ["5"])[0])
            self._send(200, [h.to_dict() for h in lib.search(query, k=k)])
        elif u.path == "/coverage":
            self._send(200, lib.coverage())
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self) -> None:
        u = urlparse(self.path)
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(body or b"{}")
        except json.JSONDecodeError:
            return self._send(400, {"error": "bad json"})
        lib = self.library
        if u.path == "/context":
            ctx = lib.context(
                payload.get("query", ""),
                k=int(payload.get("k", 5)),
                max_chars=int(payload.get("max_chars", 4000)),
            )
            self._send(200, {"context": ctx})
        elif u.path == "/search":
            hits = lib.search(payload.get("query", ""), k=int(payload.get("k", 5)))
            self._send(200, [h.to_dict() for h in hits])
        else:
            self._send(404, {"error": "not found"})


def make_server(host: str, port: int, knowledge=None) -> ThreadingHTTPServer:
    _Handler.library = get_library(knowledge)
    return ThreadingHTTPServer((host, port), _Handler)


def serve(host: str = "127.0.0.1", port: int = 8770, knowledge=None) -> None:
    lib = get_library(knowledge)
    print(f"[qrag] serving {lib.stats()['docs']} docs at http://{host}:{port}", flush=True)
    make_server(host, port, knowledge).serve_forever()
