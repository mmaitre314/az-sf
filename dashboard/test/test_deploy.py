"""Tests for dashboard/deploy.py, against a local stand-in for all it calls: Azure Resource Graph, the server that takes
uploads, its storage, and the site. Run: python3 -m pytest dashboard"""
import http.server, io, json, pathlib, shutil, sys, threading, urllib.parse, urllib.request, zipfile

import pytest

DASHBOARD = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DASHBOARD))
import deploy  # noqa: E402

LABEL, TENANT, TOKEN, SECRET = "some-site-000000000", "the-tenant", "the-token", "the-signature"
HOSTNAME, SERVER = f"{LABEL}.3.azurestaticapps.net", "https://content.example.com"
UPLOAD = ["request", "app.zip", "api.zip", "updatestatus"]


def contents(folder):
    return {str(p.relative_to(folder)): p.read_bytes() for p in folder.rglob("*") if p.is_file()}


class Azure:
    """Answers as Azure was seen to. `trouble` has, by the last part of a call's path, what to answer before it works:
    a status, or None to hang up."""

    def __init__(self):
        self.calls, self.bodies, self.trouble, self.zips = [], {}, {}, {}
        self.version, self.live, self.headers, self.function_hash = 0, 0, {}, None
        self.checks = None  # how often the deployment was looked at since it started
        self.outcome, self.reads_config = "Succeeded", True

    def answer(self, host, path, query, headers, body):
        """Returns a status, headers and content."""
        name = path.rsplit("/", 1)[-1] or "site"
        self.calls.append(name)
        trouble = self.trouble.get(name)
        problem = trouble.pop(0) if trouble else 200
        if host == SERVER[8:]:
            assert headers["Authorization"] == f"bearer azureaccesstoken-{TOKEN}" and "apiVersion=v1" in query
            self.bodies[name] = json.loads(body)
            if problem not in (200, 401, 400, None):
                return problem, {}, b""
            result = self.upload_call(name, json.loads(body)) if problem == 200 else None
            why = {401: "Unable to authenticate access token.", 400: "No matching Static Web App was found."}.get(problem, "")
            return problem and 200, {}, json.dumps({"response": result, "statusCode": problem, "errorMessage": why}).encode()
        if problem != 200:
            return problem, {}, b""
        if host == "storage.example.com":
            assert headers["x-ms-blob-type"] == "BlockBlob" and query == f"sig={SECRET}"
            self.zips[name] = {i: z.read(i) for z in [zipfile.ZipFile(io.BytesIO(body))] for i in z.namelist()}
            return 201, {}, b""
        if host == HOSTNAME:
            return 200, {"ETag": f'"{self.live}"', **self.headers}, b"<html>"
        assert host == "management.azure.com" and headers["Authorization"] == f"Bearer {TOKEN}"
        assert "name =~ 'factory-dashboard'" in json.loads(body)["query"]
        site = {"defaultHostname": HOSTNAME, "contentDistributionEndpoint": SERVER + "/"}
        return 200, {}, json.dumps({"data": [{"properties": site}]}).encode()

    def upload_call(self, name, body):
        if name == "request":
            self.version += 1
            same = body["UploadInfo"]["ApiContentHash"] == self.function_hash
            self.function_hash = body["UploadInfo"]["ApiContentHash"]
            uris = {k: f"https://storage.example.com/{self.version}/{k}.zip?sig={SECRET}" for k in ("app", "api")}
            return {"pollingInfo": {"version": str(self.version), "defaultHostname": LABEL, "slice": None},
                    "packageUris": uris, "containsIdenticalFunctions": same, "warningMessages": ["Node 22 ends soon."]}
        assert body.get("PollingInfo", body)["version"] == str(self.version)
        if name == "updatestatus":
            assert body["UploadInfo"]["Status"] == "Succeeded"
            self.checks = 0
            return None
        self.checks += 1
        if self.checks == 3 and self.outcome == "Succeeded":  # a look after it says it's done, the site serves it
            self.live = self.version
            config = json.loads(self.zips["app.zip"]["staticwebapp.config.json"])
            self.headers = config["globalHeaders"] if self.reads_config else {}
        done = self.checks >= 2
        return {"deploymentStatus": self.outcome if done else "InProgress", "errorDetails": "Too big." if done else ""}


@pytest.fixture
def azure(monkeypatch, tmp_path):
    azure = Azure()

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            address = urllib.parse.urlsplit(self.path)
            host, _, path = address.path[1:].partition("/")
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            status, headers, content = azure.answer(host, path, address.query, self.headers, body)
            if status is None:
                return self.connection.close()
            self.send_response(status)
            for header in {**headers, "Content-Length": str(len(content))}.items():
                self.send_header(*header)
            self.end_headers()
            self.wfile.write(content)

        do_POST = do_PUT = do_GET

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
    real = urllib.request.urlopen

    def to_the_stand_in(request, **options):
        address = urllib.parse.urlsplit(request.full_url)
        assert address.scheme == "https"
        request.full_url = f"http://127.0.0.1:{server.server_port}/{address.hostname}{address.path}?{address.query}"
        return real(request, **options)

    monkeypatch.setattr(urllib.request, "urlopen", to_the_stand_in)
    sign_in = tmp_path / "github-token"
    sign_in.write_text(f'#!/bin/sh\n[ "$1" = https://management.core.windows.net/ ] && echo {TOKEN}\n')
    sign_in.chmod(0o755)
    for name, value in {"SIGN_IN": sign_in, "PAUSE": 0, "PATIENCE": 5}.items():
        monkeypatch.setattr(deploy, name, value)
    monkeypatch.setenv("AZURE_TENANT_ID", TENANT)
    yield azure
    server.shutdown()


@pytest.fixture
def run(azure, capsys):
    """Runs the script, or deploys other folders. Returns why it stopped, if it did, and what it printed. The workflow's log
    is public, so whatever happens, nothing private may show but in the lines that have GitHub mask it."""
    def run(**folders):
        stopped = None
        azure.calls.clear()
        try:
            deploy.deploy(TOKEN, TENANT, HOSTNAME, SERVER, **folders) if folders else deploy.main()
        except SystemExit as e:
            stopped = str(e)
        shown = capsys.readouterr().out.splitlines()
        lines = [line for line in shown if not line.startswith("::add-mask::")]
        if not folders:  # each is masked as soon as the script has it
            known = [private for private, call in ((TOKEN, "resources"), (LABEL, "request")) if call in azure.calls]
            assert [line for line in shown if line not in lines] == [f"::add-mask::{private}" for private in known]
        for private in (TOKEN, LABEL, TENANT, SECRET, "https://"):
            assert private not in "\n".join([*lines, stopped or ""])
        return stopped, lines
    return run


def test_uploads_the_page_and_its_function_and_waits_for_the_site(azure, run):
    stopped, lines = run()
    assert stopped is None and azure.live == 1
    site, api = contents(DASHBOARD / "site"), contents(DASHBOARD / "api")
    assert azure.zips == {"app.zip": site, "api.zip": api}
    assert [name for name in azure.calls if name not in ("site", "checkstatus")] == ["resources", *UPLOAD]
    assert azure.calls[-1] == "site" and azure.calls.count("checkstatus") == 3
    assert lines == ["Node 22 ends soon.", f"Uploaded {len(site)} files and the function.", "The site serves them after 0 s."]
    where = {"TenantId": TENANT, "DefaultHostname": LABEL, "Slice": 3}
    assert azure.bodies["request"]["EventInfo"].items() >= where.items()
    facts = {"AppFileCount": len(site), "TotalAppSizeInBytes": sum(map(len, site.values())), "FunctionLanguage": "node",
             "MaxSingleFileSizeInBytes": max(map(len, site.values())), "FunctionLanguageVersion": "22", **where}
    assert azure.bodies["request"]["UploadInfo"].items() >= facts.items()
    assert azure.bodies["checkstatus"]["slice"] == 3


@pytest.mark.parametrize("name", ["resources", *UPLOAD, "checkstatus", "site"])
def test_repeats_a_call_that_azure_refuses(azure, run, name):
    azure.trouble[name] = [401, 503, None]
    stopped, lines = run()
    assert stopped is None and azure.live >= 1
    assert [line.rsplit(" (", 1)[1] for line in lines if "again" in line] == ["trying again)"] * 3, lines
    again = azure.calls[azure.calls.index(name):][:4]
    assert again == [name] * 4


def test_masks_what_is_private_before_an_error_can_show(azure, monkeypatch):
    """Python holds back what it prints to a pipe, such as the workflow's log, but not its errors."""
    log = io.BytesIO()
    monkeypatch.setattr(sys, "stdout", io.TextIOWrapper(log))
    azure.trouble["request"] = [400]
    with pytest.raises(SystemExit):
        deploy.main()
    assert log.getvalue().decode().splitlines() == [f"::add-mask::{TOKEN}", f"::add-mask::{LABEL}"]


def test_stops_at_a_refusal_that_another_try_wouldnt_change(azure, run):
    azure.trouble["request"] = [400]
    assert run()[0] == "Asking to upload: 400 No matching Static Web App was found."
    assert azure.calls == ["resources", "request"]
    azure.trouble["app.zip"] = [403]
    assert run()[0] == "Uploading the page: 403 Forbidden"
    assert azure.calls == ["resources", "request", "app.zip"]


def test_gives_up_on_a_token_that_azure_never_takes(azure, run, monkeypatch):
    monkeypatch.setattr(deploy, "PATIENCE", 0.2)
    azure.trouble["request"] = [401] * 100_000
    assert run()[0] == "Asking to upload: 401 Unable to authenticate access token. (gave up after 0.2 s)"
    assert azure.calls.count("request") > 2


@pytest.mark.parametrize("folder, name", [("api", "config/index.js"), ("site", "staticwebapp.config.json")])
def test_uploads_the_function_only_when_its_code_or_its_settings_changed(azure, run, tmp_path, folder, name):
    run()
    stopped, lines = run()
    assert stopped is None and "api.zip" not in azure.calls and azure.live == 2
    assert lines[-2] == f"Uploaded {len(contents(DASHBOARD / 'site'))} files."
    changed = shutil.copytree(DASHBOARD / folder, tmp_path / folder)
    (changed / name).write_text((changed / name).read_text() + "\n")
    assert run(**{folder: changed})[0] is None and "api.zip" in azure.calls


def test_fails_when_azure_cant_deploy_the_files(azure, run):
    azure.outcome = "Failed"
    assert run()[0] == "Azure couldn't deploy it: Too big."


def test_fails_when_the_site_keeps_serving_another_version(azure, run, monkeypatch):
    monkeypatch.setattr(deploy, "PATIENCE", 0.2)
    azure.outcome = "InProgress"
    assert run()[0] == "After 0.2 s, Azure says InProgress, and the site serves another version."


def test_fails_when_azure_ignores_the_config_file(azure, run):
    azure.reads_config = False
    assert "ignores staticwebapp.config.json" in run()[0]


def test_uploads_nothing_without_the_headers_in_the_config_file(azure, run, tmp_path):
    site = shutil.copytree(DASHBOARD / "site", tmp_path / "site")
    config = site / "staticwebapp.config.json"
    config.write_text(config.read_text().replace("globalHeaders", "globalHeader"))
    with pytest.raises(KeyError, match="globalHeaders"):
        run(site=site)
    assert azure.calls == []


def test_stops_when_it_cant_sign_in(azure, run, monkeypatch):
    monkeypatch.setattr(deploy, "SIGN_IN", shutil.which("false"))
    assert run()[0] == "Couldn't sign in as the deployer identity."
    assert azure.calls == []
