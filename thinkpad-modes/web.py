#!/usr/bin/env python3
"""Read-only web view of the dashboard. Loopback only; publish with tailscale serve.

Serves GET/HEAD for / plus fixed icon files, nothing else: no actions, forms or
request-driven commands.
"""
import argparse
import html
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
from pathlib import Path
import threading
import time

spec = importlib.util.spec_from_file_location('dashboard', Path(__file__).with_name('dashboard.py'))
dashboard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dashboard)

PORT = 8787
REFRESH = 10
TONES = ('', 'good', 'warn', 'bad', 'head')
HEADERS = {
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
}
STYLE = '''body{margin:0;background:#111;color:#ddd;font:14px/1.45 ui-monospace,Menlo,Consolas,monospace}
main{padding:12px 16px;overflow-x:auto}pre{margin:0;white-space:pre}
.good{color:#6c6}.warn{color:#db4}.bad{color:#e66;font-weight:bold}.head{color:#6cd;font-weight:bold;margin-top:4px}'''

ICON_DIR = Path(__file__).with_name('icons')
# Fixed, static paths only. The last three are the ones browsers probe when bookmarking.
ICONS = {'/icons/status-32.png': 'status-32.png', '/icons/status-64.png': 'status-64.png',
         '/icons/status-180.png': 'status-180.png', '/favicon.ico': 'status-32.png',
         '/apple-touch-icon.png': 'status-180.png', '/apple-touch-icon-precomposed.png': 'status-180.png'}
ICON_TAGS = ('<link rel="icon" type="image/png" sizes="32x32" href="/icons/status-32.png">'
             '<link rel="icon" type="image/png" sizes="64x64" href="/icons/status-64.png">'
             '<link rel="apple-touch-icon" href="/icons/status-180.png">')

_cache = {'at': 0.0, 'page': b''}
_lock = threading.Lock()


def page(data):
    rows = ''.join(f'<pre class="{TONES[tone]}">{html.escape(text) or " "}</pre>'
                   for text, tone in dashboard.render(data, controls=False))
    return (f'<!doctype html><html lang="en"><head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<meta http-equiv="refresh" content="{REFRESH}">'
            f'<title>ThinkPad status</title>{ICON_TAGS}<style>{STYLE}</style></head>'
            f'<body><main>{rows}<pre> </pre><pre>Read-only view; refreshes every {REFRESH}s.</pre>'
            f'</main></body></html>').encode()


def current():
    # Collect at most once per few seconds however many viewers are open.
    with _lock:
        if time.monotonic() - _cache['at'] > 3:
            _cache['page'] = page(dashboard.collect())
            _cache['at'] = time.monotonic()
        return _cache['page']


def allowed_host(host, port):
    # Rejects DNS-rebinding requests from browsers on this machine.
    host = (host or '').lower()
    return host in (f'127.0.0.1:{port}', f'localhost:{port}') or (
        host.endswith('.ts.net') and ':' not in host)


class Handler(BaseHTTPRequestHandler):
    server_version = 'thinkpad-status'
    sys_version = ''

    def send(self, status, body=b'', kind='text/plain; charset=utf-8'):
        self.send_response(status)
        for key, value in {**HEADERS, 'Content-Type': kind, 'Content-Length': str(len(body))}.items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def do_GET(self):
        if not allowed_host(self.headers.get('Host'), self.server.server_address[1]):
            return self.send(421, b'Misdirected request\n')
        path = self.path.split('?', 1)[0]
        if path in ICONS:
            try:
                return self.send(200, (ICON_DIR / ICONS[path]).read_bytes(), 'image/png')
            except OSError:
                return self.send(404, b'Not found\n')
        if path != '/':
            return self.send(404, b'Not found\n')
        try:
            body = current()
        except Exception:
            return self.send(500, b'Status unavailable\n')
        self.send(200, body, 'text/html; charset=utf-8')

    do_HEAD = do_GET

    def log_message(self, *args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=PORT)
    args = parser.parse_args()
    ThreadingHTTPServer(('127.0.0.1', args.port), Handler).serve_forever()


if __name__ == '__main__':
    main()
