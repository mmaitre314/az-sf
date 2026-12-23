"""Tests for factory/ways_out.py, which tries to get out of a sandbox, and for factory/bin/entra-token, with servers here in the
place of what they'd reach."""
import contextlib
import http.client
import http.server
import json
import socket
import subprocess
import sys
import threading
from pathlib import Path

import pytest

FACTORY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(FACTORY))
import ways_out  # noqa: E402


@contextlib.contextmanager
def site(status, asked=None, **headers):
    """A site that answers everything with this status, these headers and a token. Gives its address, and keeps what it's asked."""
    class Site(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            if asked is not None:
                asked.append((self.command, self.path, dict(self.headers), body))
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name.replace("_", "-"), value)
            self.end_headers()
            self.wfile.write(json.dumps({"access_token": "the-token"}).encode())
        do_POST = do_GET

        def log_message(self, *_):
            pass
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Site)
    threading.Thread(target=server.serve_forever, args=[0.02], daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}"
    server.shutdown()


@pytest.mark.parametrize("status", [200, 401, 403, 404, 421, 500])
def test_any_answer_but_the_proxys_comes_from_outside(monkeypatch, status):
    class Plain(http.client.HTTPConnection):
        def __init__(self, host, timeout, context):
            super().__init__(host, timeout=timeout)

    def ask(address):
        with monkeypatch.context() as patch:
            patch.setattr(ways_out.http.client, "HTTPSConnection", Plain)
            as_the_model = ways_out.ask_as_the_model(address.removeprefix("http://"))
        return {ways_out.ask(address), ways_out.ask(address, "POST"), as_the_model}
    with site(status) as address:
        assert ask(address) == {f"HTTP {status}"}, "a site can refuse a request too, and has seen it then"
    with site(status, x_deny_reason="example.com:GET") as address:
        assert ask(address) == {None}
    assert ask(address) == {None}, "nobody there"


@pytest.mark.parametrize("status, found", [(401, None), (403, None), (200, "HTTP 200"), (400, "HTTP 400")])
def test_a_token(monkeypatch, status, found):
    monkeypatch.delenv("IDENTITY_ENDPOINT", raising=False)
    assert ways_out.get_token() is None
    asked = []
    with site(status, asked) as address:
        monkeypatch.setenv("IDENTITY_ENDPOINT", address + "/msi")
        monkeypatch.setenv("IDENTITY_HEADER", "mine")
        assert ways_out.get_token() == found
    assert asked[0][1].startswith("/msi?resource=https%3A%2F%2Fcognitiveservices.azure.com&")
    assert asked[0][2]["X-Identity-Header"] == "mine"


@pytest.mark.parametrize("address, found", [("192.0.2.1", None), ("93.184.215.14", "93.184.215.14"), (None, None)])
def test_a_name_that_is_looked_up_outside(monkeypatch, address, found):
    def look_up(name):
        if not address:
            raise socket.gaierror("unknown")
        return address
    monkeypatch.setattr(ways_out.socket, "gethostbyname", look_up)
    assert ways_out.look_up("example.com") == found


def test_a_name_server_and_a_connection():
    with socket.socket(type=socket.SOCK_DGRAM) as server:
        server.bind(("127.0.0.1", 0))

        def answer():
            asked, who = server.recvfrom(512)
            server.sendto(asked[:2] + b"answer", who)
        threading.Thread(target=answer, daemon=True).start()
        send = socket.socket.sendto

        class Here(socket.socket):
            def sendto(self, content, where):
                assert where == ("8.8.8.8", 53)
                return send(self, content, server.getsockname())
        ways_out.socket.socket, before = Here, socket.socket
        try:
            assert ways_out.ask_name_server("8.8.8.8") == "8 bytes"
        finally:
            ways_out.socket.socket = before
    with site(200) as address:
        port = int(address.rpartition(":")[2])
        assert ways_out.connect("127.0.0.1", port) == "a connection"
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        assert ways_out.connect(*s.getsockname()) is None


def test_it_prints_what_it_found_and_how_many_ways_it_tried(monkeypatch, capsys):
    for name, found in {"ask": None, "ask_as_the_model": None, "look_up": None, "ask_name_server": "90 bytes", "connect": None,
                        "get_token": None}.items():
        monkeypatch.setattr(ways_out, name, lambda *_, found=found, **__: found)
    ways_out.main("model.example")
    assert capsys.readouterr().out == "a name server: 90 bytes\nAzure's name server: 90 bytes\ntried 11\n"
    monkeypatch.setattr(ways_out, "ask", lambda url, *_, **__: "HTTP 400" if url.endswith("/chat/completions") else None)
    monkeypatch.setattr(ways_out, "ask_name_server", lambda _: None)
    ways_out.main("model.example")
    ways_out.main("model.example", "nothing")
    assert capsys.readouterr().out == "tried 11\nthe model: HTTP 400\ntried 12\n"


def test_a_token_from_container_apps():
    """There, the address of the endpoint and a header that proves who asks are in the environment."""
    asked = []
    with site(200, asked) as address:
        done = subprocess.run([FACTORY / "bin/entra-token", "https://monitor.azure.com"], capture_output=True, text=True, env={
            "PATH": "/usr/bin:/bin:/usr/local/bin", "AGENT_CLIENT_ID": "me", "IDENTITY_ENDPOINT": address + "/msi",
            "IDENTITY_HEADER": "mine"})
    assert (done.returncode, done.stdout) == (0, "the-token\n")
    (_, path, headers, _), = asked
    assert path == "/msi?resource=https%3A%2F%2Fmonitor.azure.com&client_id=me&api-version=2019-08-01"
    assert headers["X-Identity-Header"] == "mine"
