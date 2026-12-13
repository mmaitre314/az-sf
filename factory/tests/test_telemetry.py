"""Tests for factory/telemetry.py, against a local stand-in for the Logs Ingestion API. Run: python3 -m pytest factory"""
import http.server, json, pathlib, subprocess, sys, threading

import pytest

FACTORY = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(FACTORY))
import telemetry  # noqa: E402

SHIM_LOG = [
    {"time": 1797130000.0, "path": "/openai/v1/responses", "model": "gpt-oss-120b", "tries": ["call"], "rewritten": [],
     "recovered": [], "ms": 2100, "usage": {"input": 10000, "cached": 2000, "output": 500, "reasoning": 300}},
    {"time": 1797130010.0, "path": "/openai/v1/responses", "model": "gpt-oss-120b", "tries": ["empty", "call"],
     "rewritten": ["repo_browser.open_file"], "recovered": [], "ms": 5400,
     "usage": {"input": 22000, "cached": 0, "output": 900, "reasoning": 700}},
    {"time": 1797130020.0, "path": "/openai/v1/responses", "model": "gpt-oss-120b", "tries": ["empty", "empty"],
     "rewritten": [], "recovered": ["apply_patch"], "ms": 8000, "usage": {"input": 24000, "cached": 0, "output": 600, "reasoning": 600}},
    {"time": 1797130021.0, "path": "/openai/v1/models", "tries": ["200"], "rewritten": [], "recovered": []},
]
RUN = {"RunId": "test-1", "Source": "smoke", "Task": "t1-durations", "Model": "gpt-oss-120b", "Outcome": "passed",
       "Checks": "23 passed", "DurationSec": 90.5, "Commands": 4}


@pytest.fixture
def files(tmp_path):
    log = tmp_path / "shim.log"
    log.write_text("".join(json.dumps(e) + "\n" for e in SHIM_LOG))
    run = tmp_path / "run.json"
    run.write_text(json.dumps(RUN))
    return run, log


def test_calls_skip_requests_other_than_responses(files):
    calls = telemetry.calls_from_log(files[1], "test-1", "gpt-oss-120b")
    assert [c["Status"] for c in calls] == ["call", "call", "empty"]
    assert calls[1] == {
        "TimeGenerated": "2026-12-13T02:46:50Z", "RunId": "test-1", "Model": "gpt-oss-120b", "Status": "call", "Tries": 2,
        "LatencyMs": 5400, "InputTokens": 22000, "CachedTokens": 0, "OutputTokens": 900, "ReasoningTokens": 700,
        "Rewritten": 1, "Recovered": 0}


def test_run_totals_come_from_the_calls(files):
    run = telemetry.run_record(RUN, telemetry.calls_from_log(files[1], "test-1", "gpt-oss-120b"))
    assert (run["ModelCalls"], run["Tries"], run["EmptyReplies"], run["Rewritten"], run["Recovered"]) == (3, 5, 1, 1, 1)
    assert (run["InputTokens"], run["CachedTokens"], run["OutputTokens"], run["ReasoningTokens"]) == (56000, 2000, 2000, 1600)
    assert run["CostUsd"] == pytest.approx((56000 * 0.15 + 2000 * 0.60) / 1e6)
    assert run["Repo"] == "" and run["Url"] == "" and run["Commands"] == 4


def test_run_without_calls_keeps_the_agents_token_counts():
    run = telemetry.run_record(dict(RUN, InputTokens=1_000_000, OutputTokens=100_000))
    assert run["ModelCalls"] == 0 and run["CostUsd"] == pytest.approx(0.15 + 0.06)


def test_run_needs_an_id_a_source_and_an_outcome():
    with pytest.raises(ValueError, match="Outcome"):
        telemetry.run_record({"RunId": "x", "Source": "smoke"})


def test_without_an_endpoint_the_records_are_printed(files, monkeypatch):
    monkeypatch.delenv("FACTORY_INGEST_ENDPOINT", raising=False)
    out = subprocess.run([sys.executable, str(FACTORY / "telemetry.py"), *map(str, files)], capture_output=True, text=True, check=True)
    records = [json.loads(line) for line in out.stdout.splitlines()]
    assert len(records) == 4 and records[0]["RunId"] == "test-1" and records[0]["ModelCalls"] == 3


class Ingestion(http.server.BaseHTTPRequestHandler):
    """Stands in for the Logs Ingestion API: records each request, and fails the first one with 403 if asked to."""
    received, fail_first = [], False

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        Ingestion.received.append((self.path, self.headers["Authorization"], body))
        if Ingestion.fail_first and len(Ingestion.received) == 1:
            self.send_response(403)
            self.end_headers()
            self.wfile.write(b'{"error":{"code":"OperationFailed"}}')
            return
        self.send_response(204)
        self.end_headers()

    def log_message(self, *args):
        pass


@pytest.fixture
def ingestion(monkeypatch):
    Ingestion.received, Ingestion.fail_first = [], False
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Ingestion)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("FACTORY_INGEST_ENDPOINT", f"http://127.0.0.1:{server.server_port}/")
    monkeypatch.setenv("FACTORY_RULE_ID", "dcr-test")
    monkeypatch.setenv("FACTORY_TOKEN_COMMAND", "echo test-token")
    yield Ingestion
    server.shutdown()


def test_sends_the_run_then_its_calls(files, ingestion):
    assert telemetry.main(["telemetry.py", *map(str, files)]) == 0
    (path1, auth, runs), (path2, _, calls) = ingestion.received
    assert path1 == "/dataCollectionRules/dcr-test/streams/Custom-FactoryRuns?api-version=2023-01-01"
    assert path2 == "/dataCollectionRules/dcr-test/streams/Custom-FactoryCalls?api-version=2023-01-01"
    assert auth == "Bearer test-token"
    assert runs[0]["RunId"] == "test-1" and len(calls) == 3


def test_retries_while_the_role_assignment_propagates(files, ingestion, monkeypatch):
    ingestion.fail_first = True
    monkeypatch.setattr(telemetry.time, "sleep", lambda s: None)
    assert telemetry.main(["telemetry.py", str(files[0])]) == 0
    assert len(ingestion.received) == 2


def test_a_missing_token_fails_without_sending(files, ingestion, monkeypatch):
    monkeypatch.setenv("FACTORY_TOKEN_COMMAND", "false")
    assert telemetry.main(["telemetry.py", *map(str, files)]) == 1
    assert ingestion.received == []
