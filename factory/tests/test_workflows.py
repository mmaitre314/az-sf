"""Who can start this repository's workflows: nobody but the people who can push. It's public, so anyone can open an issue
or comment on one, and a workflow that ran on those would run for strangers.

And what the workflows give away: what a job prints and keeps is as public. So the workers on strangers' reports, whose
findings nobody should read before they're fixed, run in Azure only (infra/reports.bicep), and no workflow has a part in it."""
import re
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
FOLDER = ROOT / ".github" / "workflows"
FILES = sorted([*FOLDER.glob("*.yml"), *FOLDER.glob("*.yaml")])


def load(path):
    workflow = yaml.safe_load(path.read_text())
    on = workflow.pop(True, None) or workflow.pop("on")  # YAML 1.1 reads the key "on" as true
    return workflow, on if isinstance(on, dict) else dict.fromkeys([on] if isinstance(on, str) else on)


# What each trigger may be limited to. Everything here takes write access. Triggers that strangers set off aren't here on
# purpose: pull_request, pull_request_target, issue_comment, discussion, fork, watch and the rest, and workflow_run,
# which follows other workflows. If you need one, first work out what a stranger could make it do.
ALLOWED = {
    "push": lambda rules: rules.get("branches") == ["main"] and "tags" not in rules,
    "workflow_dispatch": lambda rules: True,
    "issues": lambda rules: rules.get("types") == ["labeled"],
}


@pytest.mark.parametrize("path", FILES, ids=lambda path: path.name)
def test_strangers_cant_start_it(path):
    workflow, on = load(path)
    for trigger, rules in on.items():
        assert trigger in ALLOWED and ALLOWED[trigger](rules or {}), f"{trigger}: {rules}"
    assert workflow["permissions"] == {}, "a job should ask for the permissions it needs"


@pytest.mark.parametrize("path", FILES, ids=lambda path: path.name)
def test_actions_are_pinned_to_a_commit(path):
    used = re.findall(r"^\s*(?:- )?uses:\s*(\S+)", path.read_text(), re.M)
    assert used and all(re.fullmatch(r"[\w.-]+/[\w./-]+@[0-9a-f]{40}", action) for action in used), used


def evaluate(condition, github):
    """What GitHub makes of a job's condition, for the parts of its expression language that the worker's uses."""
    def look_up(match):
        value = github
        for name in match[0].split(".")[1:]:
            value = value.get(name) if isinstance(value, dict) else None
        return repr(value or "")
    assert re.fullmatch(r"(github(\.\w+)+|'[^']*'|==|&&|\|\||[()\s])+", condition), "teach this test the new syntax"
    parts = re.split(r"('[^']*')", condition)  # strings at the odd places, which stay as they are
    parts[::2] = [re.sub(r"github(\.\w+)+", look_up, part).replace("&&", " and ").replace("||", " or ") for part in parts[::2]]
    return bool(eval("(" + " ".join(parts).replace("\n", " ") + ")", {"__builtins__": {}}))


def label(name="factory:ready", by="owner", author="owner"):
    return {"repository_owner": "owner", "event_name": "issues",
            "event": {"label": {"name": name}, "sender": {"login": by}, "issue": {"user": {"login": author}}}}


def by_hand(by):
    return {"repository_owner": "owner", "event_name": "workflow_dispatch", "event": {"sender": {"login": by}}}


@pytest.mark.parametrize("starts, github", [
    (True, label()), (True, by_hand("owner")),
    (False, label(author="stranger")), (False, label(by="stranger")), (False, label(by="stranger", author="stranger")),
    (False, label(name="dashboard")), (False, by_hand("someone-else"))])
def test_the_worker_starts_only_for_the_owner_on_their_own_issue(starts, github):
    jobs = load(FOLDER / "factory-worker.yml")[0]["jobs"]
    assert evaluate(jobs["work"]["if"], github) is starts
    # The other jobs run after it, and only if it ran.
    for name, job in jobs.items():
        assert name == "work" or (job["needs"] == "work" and "needs.work.result ==" in job["if"])


# What the workflows keep where others can read it: the run of the worker on the owner's own issues, which are public too.
UPLOADS = {("factory-worker.yml", "work", "factory-run")}
# Every way that a job has to keep or show something but for its log, whether by an action or by a command
KEEPS = re.compile(r"upload|cache|artifact|release|gist|pages|GITHUB_STEP_SUMMARY|GITHUB_OUTPUT|packages: write", re.I)
# What works on reports, or holds what comes from them
REPORTS = re.compile(r"factory-reports|\breport\.(py|md)\b|\bsandbox\.py\b|sandboxGroups|untrusted-report|Microsoft\.App/jobs|\bREPORT\b")


def test_the_workflows_keep_nothing_but_the_run_of_the_worker_on_the_owners_issues():
    found = set()
    for path in FILES:
        for job, content in load(path)[0]["jobs"].items():
            for step in content["steps"]:
                if step.get("uses", "").startswith("actions/upload-artifact@"):
                    found.add((path.name, job, step["with"]["name"]))
                elif not step.get("uses", "").startswith("actions/download-artifact@"):
                    assert not KEEPS.search(str({**step, "name": ""})), f"{path.name} {job}: is it fine for everyone to read this?"
            assert not KEEPS.search(str({k: v for k, v in content.items() if k != "steps"})), f"{path.name} {job}"
    assert found == UPLOADS, "is it fine for everyone to read this? What comes from a stranger's report isn't"


def test_no_workflow_works_on_reports():
    """Neither does a script that one runs. If a workflow is to start that worker one day, its log may say which run it was
    and how it ended, and no more."""
    used = {ROOT / name for path in FILES for name in re.findall(r"\b(?:factory|dashboard|evals|infra)/[\w./-]+\.\w+", path.read_text())}
    assert {path.name for path in used} >= {"worker.sh", "publish.sh", "deploy.py"}
    for path in [*FILES, *used]:
        code = "\n".join(line for line in path.read_text().splitlines() if not line.lstrip().startswith("#"))
        assert not (found := REPORTS.search(code)), f"{path.name}: {found[0]}"


def test_github_and_the_workers_on_reports_have_no_way_to_each_other():
    """In Azure, the jobs on GitHub can't sign in as the identities of those workers, and theirs have no rights there. The
    workers themselves may make sandboxes, call their own model, and add to the logs, which they can't read."""
    reports = (ROOT / "infra/reports.bicep").read_text()
    main = (ROOT / "infra/main.bicep").read_text()
    assert "federatedIdentityCredentials" not in reports
    assert re.findall(r"^\s*principalId: (.*)", reports, re.M) == [
        "modelCaller.properties.principalId", "runner.properties.principalId", "runner.properties.principalId"]
    assert re.findall(r"^var \w+RoleId = \S+ // \"([^\"]+)\"", reports, re.M) == [
        "Cognitive Services OpenAI User", "Container Apps SandboxGroup Data Owner", "Monitoring Metrics Publisher"]
    assert re.findall(r"^resource \w+ '(?:.*/roleAssignments)@.*\n  scope: (\w+)$", reports, re.M) == ["account", "sandboxes", "rule"]
    module = re.search(r"^module reports .*?^}$", main, re.M | re.S)[0]
    assert not re.search("principal|identity|agents", module, re.I), "it gets no identity of the others"
    for path in (ROOT / "infra").glob("*.bicep"):
        for scope in re.findall(r"^resource \w+ '(?:.*/roleAssignments)@.*\n(?:  (\w+): )", path.read_text(), re.M):
            assert scope == "scope", f"{path.name}: a role on the whole resource group reaches the reports' half too"
