"""Tests for dashboard/app.py, against local stand-ins for Azure. Run: python3 -m pytest dashboard"""
import http.server, json, pathlib, sys, threading, urllib.error, urllib.request
from datetime import datetime, timedelta, timezone

import pytest

DASHBOARD = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DASHBOARD))
import app  # noqa: E402

SAMPLE = DASHBOARD / "sample.json"
NOW = datetime(2026, 12, 13, 3, 0, tzinfo=timezone.utc)


def serve(handler):
    """Starts a server on a free port, and returns its base URL."""
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{server.server_address[1]}"


def get(url):
    try:
        with urllib.request.urlopen(url) as response:
            return response.status, dict(response.headers), response.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode()


def test_rows_reads_the_first_table():
    result = {"tables": [{"name": "PrimaryResult", "columns": [{"name": "A", "type": "long"}, {"name": "B", "type": "string"}],
                          "rows": [[1, "x"], [2, "y"]]}]}
    assert app.rows(result) == [{"A": 1, "B": "x"}, {"A": 2, "B": "y"}]


@pytest.mark.parametrize("n, text", [(None, "0"), (7, "7"), (1284, "1,284"), (12900, "12.9K"), (557720, "558K"),
                                     (4_200_000, "4.2M"), (10_000, "10K")])
def test_compact(n, text):
    assert app.compact(n) == text


@pytest.mark.parametrize("x, text", [(None, "$0"), (0.004, "<$0.01"), (0.080132, "$0.08"), (12.5, "$12.50"), (250, "$250")])
def test_money(x, text):
    assert app.money(x) == text


@pytest.mark.parametrize("seconds, text", [(46, "46 s"), (180, "3 min"), (1800, "30 min"), (7200, "2.0 h")])
def test_duration(seconds, text):
    assert app.duration(seconds) == text


def test_times():
    assert app.parse_time("2026-12-13T09:41:07.1234567Z") == datetime(2026, 12, 13, 9, 41, 7, 123456, tzinfo=timezone.utc)
    assert app.ago(NOW - timedelta(seconds=20), NOW) == "just now"
    assert app.ago(NOW - timedelta(minutes=18), NOW) == "18 min ago"
    assert app.ago(NOW - timedelta(hours=7), NOW) == "7 h ago"
    assert app.ago(NOW - timedelta(days=3), NOW) == "3 d ago"


def test_page_shows_totals_and_runs():
    html = app.page(json.loads(SAMPLE.read_text()), now=NOW)
    assert '<div class="value">5</div>' in html and "3 passed" in html
    assert "$0.30" in html and "$0.81" in html and "1.3M" in html
    assert html.count('<li class="run">') == 6
    assert '<a href="https://github.com/mmaitre314/az-sf/actions/runs/1001">Show the last 14 days' in html
    assert "18 min ago" in html and "58 calls" in html
    for words in ("passed", "checks failed", "no change", "timed out"):
        assert f"</span>{words}</span>" in html  # each outcome has words, not just a color


def test_page_escapes_what_issues_wrote():
    run = {"TimeGenerated": "2026-12-13T09:00:00Z", "Title": "<script>alert(1)</script>", "Outcome": "passed",
           "Checks": "<b>bold</b>", "Url": "javascript:alert(1)"}
    html = app.page({"totals": [{}], "runs": [run]}, now=NOW)
    assert "<script>" not in html and "&lt;script&gt;" in html and "<b>" not in html
    assert "javascript:" not in html  # not a GitHub link, so not a link at all


def test_page_without_runs_and_with_an_error():
    assert "No runs in the last 30 days." in app.page({"totals": [], "runs": []}, now=NOW)
    html = app.page({}, now=NOW, error="Log Analytics didn't answer: URLError.")
    assert "Couldn't read the runs" in html and "answer: URLError." in html


def test_server_serves_the_page(monkeypatch):
    monkeypatch.setenv("DASHBOARD_SAMPLE", str(SAMPLE))
    base = serve(app.Handler)
    status, headers, body = get(base + "/")
    assert status == 200 and headers["Content-Type"].startswith("text/html")
    assert "default-src 'none'" in headers["Content-Security-Policy"] and headers["Cache-Control"] == "no-store"
    assert "<script" not in body and "Recent runs" in body
    assert get(base + "/healthz")[:3:2] == (200, "ok")
    assert get(base + "/nope")[0] == 404


@pytest.fixture
def azure(monkeypatch):
    """Stand-ins for Container Apps' identity endpoint and the Log Analytics query API, which record each request."""
    seen = []

    class Azure(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # the identity endpoint
            seen.append(("token", self.path, self.headers.get("X-IDENTITY-HEADER")))
            self.answer({"access_token": "test-token", "expires_on": "4102444800"})

        def do_POST(self):  # the query API
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append(("query", self.path, self.headers.get("Authorization"), body))
            self.answer({"tables": [{"columns": [{"name": "Runs30d"}], "rows": [[14]]}]})

        def answer(self, data):
            raw = json.dumps(data).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *args):
            pass

    base = serve(Azure)
    monkeypatch.setenv("IDENTITY_ENDPOINT", base + "/msi/token")
    monkeypatch.setenv("IDENTITY_HEADER", "test-header")
    monkeypatch.setenv("WORKSPACE_ID", "test-workspace")
    monkeypatch.setattr(app, "LOGS_API", base)
    monkeypatch.setattr(app, "_token", {"value": None, "expires": 0.0})
    return seen


def test_query_signs_in_as_the_managed_identity(azure):
    assert app.query("FactoryRuns_CL | count") == [{"Runs30d": 14}]
    assert app.query("FactoryRuns_CL | count") == [{"Runs30d": 14}]
    tokens = [s for s in azure if s[0] == "token"]
    assert len(tokens) == 1  # the token is kept until it nears its expiry
    assert "resource=https%3A%2F%2Fapi.loganalytics.io" in tokens[0][1] and tokens[0][2] == "test-header"
    _, path, auth, body = azure[1]
    assert path == "/v1/workspaces/test-workspace/query" and auth == "Bearer test-token"
    assert body == {"query": "FactoryRuns_CL | count", "timespan": "P30D"}


def test_page_reports_a_failed_query(monkeypatch):
    monkeypatch.delenv("DASHBOARD_SAMPLE", raising=False)
    monkeypatch.setenv("IDENTITY_ENDPOINT", "http://127.0.0.1:9/msi/token")  # nothing listens there
    monkeypatch.setenv("IDENTITY_HEADER", "test-header")
    monkeypatch.setenv("WORKSPACE_ID", "test-workspace")
    monkeypatch.setattr(app, "_token", {"value": None, "expires": 0.0})
    status, _, body = get(serve(app.Handler) + "/")
    assert status == 200 and "Log Analytics didn&#x27;t answer: URLError." in body


def test_app_ships_through_bicep():
    """main.bicep ships app.py in an environment variable, with loadTextContent: keep it ASCII and under its cap."""
    text = (DASHBOARD / "app.py").read_text(encoding="utf-8")
    assert text.isascii(), "write other characters as escapes, such as \\u2013"
    assert len(text) < 131_072
