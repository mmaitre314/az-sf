"""Tests for factory/setup-github.sh, with stand-ins for the Azure and GitHub CLIs: it changes a repository's settings."""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "setup-github.sh"
WORKFLOWS = SCRIPT.parents[1] / ".github" / "workflows"
REPO = "octo/factory"
SUBJECT = "repo:octo@11/factory@22:ref:refs/heads/main"
OUTPUTS = {"agentIdentityName": "test-agents", "dashboardDeployerName": "test-deployer",
           "openAiBaseUrl": "https://models.test/openai/v1", "runsIngestionEndpoint": "https://ingest.test",
           "runsRuleId": "test-rule"}
OWNER = {"login": "octo", "permissions": {"push": True}}
PROTECT_MAIN = "POST /rulesets"
LIMIT_PULL_REQUESTS = "PATCH "
LIMIT_ISSUES = "POST graphql"
APPROVE_FORKS = "PUT /actions/permissions/fork-pr-contributor-approval"
LET_THE_WORKER_OPEN_THEM = "PUT /actions/permissions/workflow"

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
        assert option("--env") is None
        state["secrets"][args[2]] = sys.stdin.read()
        return {}
    url = next(a for a in args[1:] if a.startswith(("repos/", "graphql"))).removeprefix("repos/octo/factory").split("?")[0]
    fields = dict(args[i + 1].split("=", 1) for i, a in enumerate(args) if a in ("-f", "-F"))
    body = json.load(sys.stdin) if option("--input") == "-" else fields
    method = option("-X") or ("POST" if body else "GET")
    if f"{method} {url}" in state["refused"]:
        print(json.dumps({"message": "Forbidden", "status": "403"}))  # as gh does, whatever --jq asks for
        json.dump(state, open(path, "w"))
        sys.exit("gh: Forbidden (HTTP 403)")
    if url == "":
        if method == "PATCH" and not state["ignores_new_settings"]:
            state["repository"].update(body)
        return {"id": 22, "node_id": "R_22", "owner": {"id": 11}, **state["repository"]}
    if url == "graphql":
        assert body["id"] == "R_22" and "updateRepository(input: {repositoryId: $id," in body["query"]
        if not state["ignores_new_settings"]:
            state["issues_from"] = re.search("issueCreationPolicy: ([A-Z_]+)", body["query"])[1]
        return {"data": {"updateRepository": {"repository": {"issueCreationPolicy": state["issues_from"]}}}}
    if url.startswith("/actions/permissions/"):
        assert method == "PUT"
        state["permissions"][url.split("/")[-1]] = body
        return None  # 204: no content
    if url.startswith("/rulesets"):
        if method == "GET":
            return [{"id": int(id), "name": rule["name"]} for id, rule in state["rulesets"].items()]
        id = url.split("/")[-1] if method == "PUT" else str(100 + len(state["rulesets"]))
        assert (id in state["rulesets"]) == (method == "PUT")
        state["rulesets"][id] = body
        return {"id": int(id), **body, "current_user_can_bypass": state["bypass"]}
    if url in ("/collaborators", "/invitations", "/keys"):
        assert method == "GET"
        return state[url[1:]]
    if url.startswith("/labels"):
        name = fields.get("name") or url.split("/")[-1].replace("%3A", ":")
        if method == "POST" and name in state["labels"]:
            sys.exit("already_exists")
        state["labels"][name] = fields["color"]
        return {}
    raise SystemExit(f"unexpected call: {method} {url}")

answer = az() if os.path.basename(sys.argv[0]) == "az" else gh()
json.dump(state, open(path, "w"))
if answer is not None and wanted:
    # The Azure CLI's queries are JMESPath. The two forms the script uses are the same in jq, but for the leading dot.
    query = wanted if wanted.startswith((".", '"', "{")) else "." + wanted
    subprocess.run(["jq", "-rc", query], input=json.dumps(answer), text=True, check=True)
elif answer is not None:
    print(json.dumps(answer))
'''


@pytest.fixture
def run(tmp_path):
    """Runs the script against a repository in the state given, and returns the exit code, stderr and the new state."""
    for name in ("az", "gh"):
        (tmp_path / name).write_text(f"#!{sys.executable}\n{CLI}")
        (tmp_path / name).chmod(0o755)
    state = {"calls": [], "outputs": OUTPUTS, "subjects": {"test-agents": SUBJECT, "test-deployer": SUBJECT},
             "repository": {"pull_request_creation_policy": "all"}, "issues_from": "ALL", "permissions": {}, "rulesets": {},
             "bypass": "exempt",
             "collaborators": [OWNER], "invitations": [], "keys": [], "secrets": {}, "labels": {}, "refused": [],
             "ignores_new_settings": False}
    path = tmp_path / "state.json"

    def run(*args, **changes):
        path.write_text(json.dumps({**(json.loads(path.read_text()) if path.exists() else state), "calls": [], **changes}))
        env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "STATE": str(path), "AZURE_RESOURCE_GROUP": "rg"}
        done = subprocess.run(["bash", str(SCRIPT), *args], env=env, capture_output=True, text=True, timeout=60)
        return done.returncode, done.stderr, json.loads(path.read_text())
    return run


def test_only_the_owner_can_change_main(run):
    code, stderr, state = run()
    assert (code, stderr) == (0, "")
    [rule] = state["rulesets"].values()
    assert (rule["target"], rule["enforcement"]) == ("branch", "active")
    assert rule["conditions"] == {"ref_name": {"include": ["refs/heads/main"], "exclude": []}}
    assert rule["rules"] == [{"type": "update"}]
    assert rule["bypass_actors"] == [{"actor_type": "RepositoryRole", "actor_id": 5, "bypass_mode": "exempt"}]


def test_strangers_cant_start_workflows(run):
    state = run()[2]
    assert state["repository"]["pull_request_creation_policy"] == "collaborators_only"
    assert state["permissions"] == {
        "fork-pr-contributor-approval": {"approval_policy": "all_external_contributors"},
        "workflow": {"default_workflow_permissions": "read", "can_approve_pull_request_reviews": "true"}}


def test_strangers_cant_open_issues(run):
    assert run()[2]["issues_from"] == "COLLABORATORS_ONLY"


def test_stores_what_the_workflows_need(run):
    state = run()[2]
    assert state["secrets"] == {
        "AZURE_TENANT_ID": "test-tenant", "FACTORY_AGENTS_CLIENT_ID": "test-agents-client-id",
        "DASHBOARD_DEPLOYER_CLIENT_ID": "test-deployer-client-id",
        "FACTORY_OPENAI_BASE_URL": "https://models.test/openai/v1", "FACTORY_INGEST_ENDPOINT": "https://ingest.test",
        "FACTORY_RULE_ID": "test-rule"}
    used = {name for file in WORKFLOWS.glob("*.yml") for name in re.findall(r"secrets\.(\w+)", file.read_text())}
    assert used == set(state["secrets"])
    assert set(state["labels"]) == {"factory:ready", "factory:pr-open", "factory:needs-work"}
    assert not [call for call in state["calls"] if any(value in call for value in state["secrets"].values())]


def test_keeps_others_out_before_anything_can_run(run):
    calls = run()[2]["calls"]
    guards = [i for i, call in enumerate(calls) if any(
        part in call for part in ("/rulesets", "pull_request_creation_policy", "issueCreationPolicy", "/permissions"))]
    assert len(guards) == 6
    assert max(guards) < min(i for i, call in enumerate(calls) if call.startswith("gh secret") or "/labels" in call)


def test_running_it_again_changes_nothing(run):
    first = run()[2]
    code, stderr, second = run(REPO)
    assert (code, stderr) == (0, "")
    assert {**second, "calls": []} == {**first, "calls": []}


@pytest.mark.parametrize("refused, says", [
    (PROTECT_MAIN, "may not have set the rule on main"), ("GET /rulesets", "may not have set the rule on main"),
    (LIMIT_PULL_REQUESTS, "anyone may still be able to open pull requests"),
    (LIMIT_ISSUES, "anyone may still be able to open issues"),
    (APPROVE_FORKS, "may start without your approval"),
    (LET_THE_WORKER_OPEN_THEM, "the worker may not be able to open pull requests"),
    ("GET /collaborators", "couldn't list who else"),
    ("GET /invitations", "couldn't list who else"), ("GET /keys", "couldn't list who else")])
def test_says_what_github_refused_and_carries_on(run, refused, says):
    code, stderr, state = run(refused=[refused])
    assert code == 0
    assert [line for line in stderr.splitlines() if line.startswith("warning: ") and says in line]
    assert stderr.count("warning: ") == 1
    assert "FACTORY_RULE_ID" in state["secrets"] and "factory:ready" in state["labels"]


def test_warns_when_the_rule_would_keep_the_owner_out(run):
    code, stderr, _ = run(bypass="never")
    assert code == 0
    assert "may not have set the rule on main" in stderr


def test_warns_when_github_ignores_the_limits(run):
    # GitHub answers 200 to a request with a setting that it doesn't take, and changes nothing.
    code, stderr, state = run(ignores_new_settings=True)
    assert code == 0
    assert state["repository"]["pull_request_creation_policy"] == "all"
    assert "anyone may still be able to open pull requests" in stderr
    assert state["issues_from"] == "ALL"
    assert "anyone may still be able to open issues" in stderr


def test_names_everyone_else_with_write_access(run):
    reader = {"login": "reader", "permissions": {"push": False}}
    code, stderr, _ = run(
        collaborators=[OWNER, {"login": "friend", "permissions": {"push": True}}, reader],
        invitations=[{"invitee": {"login": "newcomer"}, "expired": False}, {"invitee": {"login": "late"}, "expired": True},
                     {"invitee": None}],
        keys=[{"title": "server", "read_only": False}, {"title": "mirror", "read_only": True}])
    assert code == 0
    assert ("start workflows: friend; newcomer, once they accept your invitation; "
            "someone, once they accept your invitation; the deploy key server\n") in stderr


def test_warns_when_azure_trusts_another_repository(run):
    code, stderr, _ = run(subjects={"test-agents": SUBJECT, "test-deployer": "repo:octo@11/other@33:ref:refs/heads/main"})
    assert code == 0
    assert f"test-deployer doesn't trust {SUBJECT} yet" in stderr
    assert "test-agents" not in stderr


def test_changes_nothing_on_github_without_the_deployments_outputs(run):
    code, _, state = run(outputs={**OUTPUTS, "dashboardDeployerName": None})
    assert code != 0
    assert (state["rulesets"], state["permissions"], state["secrets"], state["labels"]) == ({}, {}, {}, {})
    assert (state["repository"], state["issues_from"]) == ({"pull_request_creation_policy": "all"}, "ALL")
