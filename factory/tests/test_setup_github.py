"""Tests for factory/setup-github.sh, with stand-ins for the Azure and GitHub CLIs: it changes a repository's settings."""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "setup-github.sh"
REPO = "octo/factory"
SUBJECT = "repo:octo@11/factory@22:environment:"
OUTPUTS = {"agentIdentityName": "test-agents", "dashboardDeployerName": "test-deployer",
           "openAiBaseUrl": "https://models.test/openai/v1", "runsIngestionEndpoint": "https://ingest.test",
           "runsRuleId": "test-rule"}

# Both stand-ins. They keep what they were asked to change in $STATE, a JSON file, and every command line in "calls".
CLI = '''
import json, os, re, subprocess, sys
path, args = os.environ["STATE"], sys.argv[1:]
state = json.load(open(path))
state["calls"].append(" ".join([os.path.basename(sys.argv[0]), *args]))
option = lambda *names: next((args[i + 1] for i, a in enumerate(args) if a in names), None)
answer, wanted = None, option("--jq", "-q", "--query")

def az():
    if args[:3] == ["deployment", "group", "show"]:
        return {"properties": {"outputs": {name: {"value": value} for name, value in state["outputs"].items()}}}
    if args[:2] == ["identity", "show"]:
        return {"clientId": option("-n") + "-client-id"}
    if args[:3] == ["identity", "federated-credential", "list"]:
        return [{"subject": state["subjects"].get(option("--identity-name"))}]
    if args[:2] == ["account", "show"]:
        return {"tenantId": "test-tenant"}

def gh():
    if args[:2] == ["repo", "view"]:
        return {"nameWithOwner": "octo/factory"}
    if args[:2] == ["secret", "set"]:
        state["secrets"].setdefault(option("--env"), {})[args[2]] = sys.stdin.read()
        return {}
    url = next(a for a in args[1:] if a == "user" or a.startswith("repos/")).removeprefix("repos/octo/factory")
    fields = dict(args[i + 1].split("=", 1) for i, a in enumerate(args) if a in ("-f", "-F"))
    method = option("-X") or ("POST" if fields else "GET")
    if (method, url) == ("GET", "user"):
        return {"id": 11, "login": "octo"}
    if (method, url) == ("GET", ""):
        return {"id": 22, "owner": {"id": 11}}
    if (method, url) == ("PUT", "/actions/permissions/workflow"):
        state["permissions"] = fields
        return {}
    if url.startswith("/labels"):
        name = fields.get("name") or url.split("/")[-1].replace("%3A", ":")
        if method == "POST" and name in state["labels"]:
            sys.exit("already_exists")
        state["labels"][name] = fields["color"]
        return {}
    name, rest = re.fullmatch(r"/environments/([^/]+)(/deployment-branch-policies)?", url).groups()
    environment = state["environments"].setdefault(name, {"branches": []})
    if rest:
        if method == "POST":
            environment["branches"].append(fields["name"])
        return {"branch_policies": [{"name": branch} for branch in environment["branches"]]}
    if method == "PUT":
        environment["rules"] = json.load(sys.stdin)
    rules = environment["rules"]
    return {"can_admins_bypass": state["bypass"] or rules.get("can_admins_bypass", True),
            "protection_rules": [{"type": "required_reviewers"}] if rules.get("reviewers") else []}

answer = az() if os.path.basename(sys.argv[0]) == "az" else gh()
json.dump(state, open(path, "w"))
if wanted:
    # The Azure CLI's queries are JMESPath. The two forms the script uses are the same in jq, but for the leading dot.
    query = wanted if wanted.startswith((".", '"', "{")) else "." + wanted
    subprocess.run(["jq", "-rc", query], input=json.dumps(answer), text=True, check=True)
else:
    print(json.dumps(answer))
'''


@pytest.fixture
def run(tmp_path):
    """Runs the script against a repository in the state given, and returns the exit code, stderr and the new state."""
    for name in ("az", "gh"):
        (tmp_path / name).write_text(f"#!{sys.executable}\n{CLI}")
        (tmp_path / name).chmod(0o755)
    state = {"calls": [], "outputs": OUTPUTS, "secrets": {}, "labels": {}, "environments": {}, "bypass": False,
             "subjects": {"test-agents": SUBJECT + "factory", "test-deployer": SUBJECT + "dashboard"}}
    path = tmp_path / "state.json"

    def run(*args, **changes):
        path.write_text(json.dumps({**(json.loads(path.read_text()) if path.exists() else state), "calls": [], **changes}))
        env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "STATE": str(path), "AZURE_RESOURCE_GROUP": "rg"}
        done = subprocess.run(["bash", str(SCRIPT), *args], env=env, capture_output=True, text=True, timeout=60)
        return done.returncode, done.stderr, json.loads(path.read_text())
    return run


def test_sets_up_both_environments(run):
    code, stderr, state = run()
    assert (code, stderr) == (0, "")
    main_only = {"deployment_branch_policy": {"protected_branches": False, "custom_branch_policies": True}}
    assert state["environments"] == {
        "factory": {"branches": ["main"], "rules": main_only},
        "dashboard": {"branches": ["main"], "rules": {**main_only, "reviewers": [{"type": "User", "id": 11}],
                                                      "prevent_self_review": False, "can_admins_bypass": False}}}
    assert state["secrets"] == {
        "factory": {"AZURE_CLIENT_ID": "test-agents-client-id", "AZURE_TENANT_ID": "test-tenant",
                    "FACTORY_OPENAI_BASE_URL": "https://models.test/openai/v1",
                    "FACTORY_INGEST_ENDPOINT": "https://ingest.test", "FACTORY_RULE_ID": "test-rule"},
        "dashboard": {"AZURE_CLIENT_ID": "test-deployer-client-id", "AZURE_TENANT_ID": "test-tenant"}}
    assert state["permissions"] == {"default_workflow_permissions": "read", "can_approve_pull_request_reviews": "true"}
    assert set(state["labels"]) == {"factory:ready", "factory:pr-open", "factory:needs-work"}
    values = [value for secrets in state["secrets"].values() for value in secrets.values()]
    assert not [call for call in state["calls"] if any(value in call for value in values)], "a value in a command line"


def test_protects_the_environment_before_it_holds_secrets(run):
    calls = run()[2]["calls"]
    protected = next(i for i, call in enumerate(calls) if call.startswith("gh api -X PUT") and "dashboard" in call)
    assert protected < min(i for i, call in enumerate(calls) if "--env dashboard" in call)


def test_running_it_again_changes_nothing(run):
    first = run()[2]
    code, stderr, second = run(REPO)
    assert (code, stderr) == (0, "")
    assert {**second, "calls": []} == {**first, "calls": []}


def test_warns_when_azure_trusts_another_repository(run):
    code, stderr, _ = run(subjects={"test-agents": SUBJECT + "factory", "test-deployer": "repo:octo@11/other@33:x"})
    assert code == 0
    assert f"test-deployer doesn't trust {SUBJECT}dashboard yet" in stderr
    assert "test-agents" not in stderr


def test_warns_when_a_deploy_may_not_wait_for_approval(run):
    code, stderr, _ = run(bypass=True)
    assert code == 0
    assert "may not wait for your approval" in stderr


def test_changes_nothing_on_github_without_the_deployments_outputs(run):
    code, _, state = run(outputs={**OUTPUTS, "dashboardDeployerName": None})
    assert code != 0
    assert (state["environments"], state["secrets"], state["labels"]) == ({}, {}, {})
