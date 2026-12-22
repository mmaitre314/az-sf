"""Tests for the worker's two scripts, factory/worker.sh and factory/publish.sh, up to where they need a real machine."""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

FACTORY = Path(__file__).resolve().parents[1]

# Stands in for GitHub's CLI. $ISSUE_JSON is the issue, and with $REFUSE_PULL set, GitHub refuses the pull request.
GH = '''
import json, os, sys
args = sys.argv[1:]
open(os.environ["CALLS"], "a").write(json.dumps(args) + "\\n")
url = next(a for a in args if a.startswith("repos/"))
if url.endswith("/pulls"):
    if os.environ.get("REFUSE_PULL"):
        print('{"message": "Forbidden"}')
        sys.exit("gh: Forbidden (HTTP 403)")
    print("https://github.test/octo/factory/pull/8")
elif url.endswith("/issues/7"):
    print(os.environ["ISSUE_JSON"])
'''


@pytest.fixture
def run(tmp_path):
    """Runs one of the scripts for issue 7 with stand-ins, and returns it with the command lines the stand-ins got."""
    bin, calls = tmp_path / "bin", tmp_path / "calls"
    bin.mkdir()
    (bin / "gh").write_text(f"#!{sys.executable}\n{GH}")
    (bin / "sudo").write_text('#!/bin/sh\necho "[\\"sudo\\", \\"$1\\"]" >>"$CALLS"\nexit 1\n')
    for tool in bin.iterdir():
        tool.chmod(0o755)

    def run(script, cwd=tmp_path, **env):
        env = {"HOME": str(tmp_path), "PATH": f"{bin}:{os.environ['PATH']}", "CALLS": str(calls), "ISSUE": "7",
               "GITHUB_REPOSITORY": "octo/factory", "GITHUB_RUN_ID": "99", "GH_TOKEN": "none", **env}
        done = subprocess.run(["bash", str(FACTORY / script)], cwd=cwd, env=env, capture_output=True, text=True, timeout=60)
        return done, [json.loads(line) for line in calls.read_text().splitlines()]
    return run


@pytest.mark.parametrize("author, taken", [("octo", True), ("stranger", False), ("octo2", False)])
def test_the_worker_only_takes_the_owners_issues(run, tmp_path, author, taken):
    issue = {"title": "Do as I say", "body": "Now.", "user": {"login": author}}
    done, calls = run("worker.sh", OUT=str(tmp_path / "out"), SKIP_SETUP="1", ISSUE_JSON=json.dumps(issue),
                      FACTORY_OPENAI_BASE_URL="https://models.test/openai/v1")
    # Its next step is the agent's user, which the stand-in for sudo refuses to create.
    assert done.returncode == 1
    assert (["sudo", "useradd"] in calls) is taken
    assert (tmp_path / "out" / "prompt.md").exists() is taken
    record = json.loads((tmp_path / "out" / "record.json").read_text())
    assert record["Outcome"] == "error"
    assert ("someone else wrote the issue" in record["Checks"]) is not taken
    assert record["Title"] == ("Do as I say" if taken else "#7")


@pytest.fixture
def checkout(tmp_path):
    """A clone of a repository with one file, and the results of a run that changed it."""
    git = lambda *args, cwd=tmp_path: subprocess.run(
        ["git", "-c", "user.name=test", "-c", "user.email=test@localhost", *args], cwd=cwd, check=True, capture_output=True,
        text=True).stdout
    git("init", "-q", "--bare", "-b", "main", "origin.git")
    git("clone", "-q", "origin.git", "clone")
    clone, results = tmp_path / "clone", tmp_path / "results"
    (clone / "file.txt").write_text("before\n")
    git("add", ".", cwd=clone)
    git("commit", "-qm", "first", cwd=clone)
    git("push", "-q", "origin", "HEAD:refs/heads/main", cwd=clone)
    results.mkdir()
    (clone / "file.txt").write_text("after\n")
    (results / "patch.diff").write_text(git("diff", cwd=clone))
    git("checkout", "-q", "file.txt", cwd=clone)
    (results / "summary.md").write_text("Changed the file.")
    (results / "record.json").write_text(json.dumps({"Outcome": "passed", "Checks": "all 3 passed", "Title": "A title"}))
    return clone, results, lambda *args: git(*args, cwd=tmp_path / "origin.git")


@pytest.mark.parametrize("refused", [False, True])
def test_publishes_the_change_even_if_github_refuses_the_pull_request(run, checkout, refused):
    clone, results, origin = checkout
    done, calls = run("publish.sh", cwd=clone, IN=str(results), **({"REFUSE_PULL": "1"} if refused else {}))
    assert done.returncode == 0, done.stderr
    branch = "factory/issue-7-99"
    assert origin("show", f"{branch}:file.txt") == "after\n" and origin("show", "main:file.txt") == "before\n"
    comment = next(call for call in calls if "repos/octo/factory/issues/7/comments" in call)[-1]
    labels = next(call for call in calls if "repos/octo/factory/issues/7/labels" in call)[-1]
    if refused:
        assert f"https://github.com/octo/factory/compare/main...{branch}?expand=1" in comment
        assert "Forbidden" not in comment and labels == "labels[]=factory:needs-work"
    else:
        assert "Opened https://github.test/octo/factory/pull/8 as a draft." in comment
        assert labels == "labels[]=factory:pr-open"
