# Runs the app from this folder for testing on the phone (through lan-gate,
# https://192.168.10.4:9767 — it only listens on this computer itself):
# the files with no caching (every reload gets the latest), and POST /__log —
# the app's diagnostics (js/DebugLog.js) appended to artist-log.txt.
#   python3 dev_server.py [port]      (default 8767; the phone reaches it through lan-gate, :9767)
# Not needed for the real site (GitHub Pages serves the files itself).

import http.server
import os
import sys
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
LOG_PATH = os.environ.get('ARTIST_LOG') or os.path.join(ROOT, 'artist-log.txt')


class DevHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        super().end_headers()

    # the app says it's the dev server (DebugLog only sends when this answers)
    def do_GET(self):
        if self.path.split('?')[0] == '/__log':
            self.send_response(204)
            self.end_headers()
            return
        super().do_GET()

    def do_POST(self):
        if self.path.split('?')[0] != '/__log':
            self.send_error(404)
            return
        length = min(int(self.headers.get('Content-Length') or 0), 1_000_000)
        body = self.rfile.read(length).decode('utf-8', 'replace')
        stamp = time.strftime('%H:%M:%S')
        with open(LOG_PATH, 'a', encoding='utf-8') as f:
            for line in body.splitlines():
                f.write(f'{stamp} {self.client_address[0]} {line}\n')
        self.send_response(204)
        self.end_headers()

    # the log's own requests would flood the terminal
    def log_request(self, code='-', size='-'):
        if self.command == 'POST' or self.path.startswith('/__log'):
            return
        super().log_request(code, size)


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8767
    http.server.ThreadingHTTPServer.allow_reuse_address = True
    with http.server.ThreadingHTTPServer(('127.0.0.1', port), DevHandler) as httpd:
        print(f'Artist: http://127.0.0.1:{port}/  (log: {LOG_PATH})', flush=True)
        httpd.serve_forever()
