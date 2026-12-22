"""Who can start this repository's workflows: nobody but the people who can push. It's public, so anyone can open an issue
or comment on one, and a workflow that ran on those would run for strangers."""
import re
from pathlib import Path

import pytest
import yaml

FOLDER = Path(__file__).resolve().parents[2] / ".github" / "workflows"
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
