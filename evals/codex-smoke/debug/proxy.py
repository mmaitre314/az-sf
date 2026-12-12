# Forwards http://127.0.0.1:<port>/... to an HTTPS upstream and logs request and response bodies (not headers) as JSON lines.
import http.client, http.server, json, ssl, sys, threading, urllib.parse
port, upstream, log = int(sys.argv[1]), urllib.parse.urlparse(sys.argv[2]), sys.argv[3]
lock = threading.Lock()
class Proxy(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def forward(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else None
        headers = {k: v for k, v in self.headers.items() if k.lower() not in ("host", "content-length", "accept-encoding", "connection")}
        conn = http.client.HTTPSConnection(upstream.hostname, 443, context=ssl.create_default_context(), timeout=900)
        conn.request(self.command, self.path, body=body, headers=headers)
        r = conn.getresponse()
        self.send_response(r.status)
        for k, v in r.getheaders():
            if k.lower() not in ("transfer-encoding", "content-length", "connection"):
                self.send_header(k, v)
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        chunks = []
        while True:
            c = r.read1(65536)
            if not c:
                break
            chunks.append(c)
            self.wfile.write(b"%x\r\n%s\r\n" % (len(c), c))
            self.wfile.flush()
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()
        try:
            req = json.loads(body) if body else None
        except ValueError:
            req = {"undecoded_bytes": len(body), "encoding": self.headers.get("Content-Encoding")}
        with lock, open(log, "a") as f:
            f.write(json.dumps({"method": self.command, "path": self.path, "status": r.status, "request": req,
                                "response": b"".join(chunks).decode("utf-8", "replace")}) + "\n")
    do_GET = do_POST = forward
    def log_message(self, *a):
        pass
http.server.ThreadingHTTPServer(("127.0.0.1", port), Proxy).serve_forever()
