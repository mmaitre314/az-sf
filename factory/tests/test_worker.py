"""Tests for the worker's two scripts, factory/worker.sh and factory/publish.sh, up to where they need a real machine."""
import json
import os
import shutil
import socket
import subprocess
import sys
from pathlib import Path

import pytest

from test_telemetry import Ingestion, ingestion  # noqa: F401, a fixture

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

    def run(script, cwd=tmp_path, scripts=FACTORY, **env):
        env = {"HOME": str(tmp_path), "PATH": f"{bin}:{os.environ['PATH']}", "CALLS": str(calls), "ISSUE": "7",
               "GITHUB_REPOSITORY": "octo/factory", "GITHUB_RUN_ID": "99", "GH_TOKEN": "none", **env}
        done = subprocess.run(["bash", str(scripts / script)], cwd=cwd, env=env, capture_output=True, text=True, timeout=60)
        return done, [json.loads(line) for line in calls.read_text().splitlines()] if calls.exists() else []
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


def test_the_worker_stops_if_a_tool_doesnt_install(run, tmp_path):
    # apt-get runs through sudo, or directly for root: neither works here.
    (tmp_path / "bin" / "apt-get").write_text("#!/bin/sh\necho no network\nexit 100\n")
    (tmp_path / "bin" / "apt-get").chmod(0o755)
    issue = {"title": "Do it", "body": "Now.", "user": {"login": "octo"}}
    done, calls = run("worker.sh", OUT=str(tmp_path / "out"), FACTORY_OPENAI_BASE_URL="https://models.test/openai/v1",
                      ISSUE_JSON=json.dumps(issue))
    assert done.returncode == 1 and ["sudo", "useradd"] not in calls
    assert "couldn't install the lists of packages:" in done.stdout
    record = json.loads((tmp_path / "out" / "record.json").read_text())
    assert (record["Outcome"], record["Checks"]) == ("error", "didn't start: a tool didn't install, see the log")
    assert record["Title"] == "Do it", "it's the run's title from the start"


# Stands in for Codex. $HOME/adds says what it adds to work.txt in each round, if anything, and $HOME/rounds gets its
# arguments and what it finds staged. It runs one command, for as many seconds as $HOME/seconds says.
CODEX = '''
import datetime, json, os, subprocess, sys, time
if "--version" in sys.argv:
    sys.exit(print("codex-cli 0"))
home = os.environ["HOME"]
staged = subprocess.run(["git", "diff", "--cached", "--name-only"], capture_output=True, text=True).stdout
with open(home + "/rounds", "a") as rounds:
    rounds.write(json.dumps({"args": sys.argv[1:], "staged": staged}) + "\\n")
if adds := open(home + "/adds").read():
    open("work.txt", "a").write(adds)
said = f"Round {len(open(home + '/rounds').readlines())}."

def write(kind, payload):
    os.makedirs(home + "/.codex/sessions/2026/12/22", exist_ok=True)
    with open(home + "/.codex/sessions/2026/12/22/rollout-1.jsonl", "a") as session:
        at = datetime.datetime.now(datetime.timezone.utc).isoformat()
        session.write(json.dumps({"timestamp": at, "type": kind, "payload": payload}) + "\\n")

def item(**item):
    now = int(time.time() * 1000)
    write("event_msg", {"type": "item_completed", "started_at_ms": now, "completed_at_ms": now, "item": item})

write("session_meta", {"cwd": os.getcwd()})
item(id="1", type="CommandExecution", command=["bash", "-lc", "make"], aggregated_output="made", exit_code=0)
time.sleep(float(open(home + "/seconds").read()))
item(id="2", type="AgentMessage", content=[{"type": "Text", "text": said}])
print(json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": said}}))
'''


@pytest.fixture
def work(run, tmp_path):
    """Runs the worker with a stand-in for Codex, on a repository whose checks only want enough lines in a file."""
    def work(adds, passes_with, seconds=0, **env):
        repo, home = tmp_path / "repo", tmp_path / "agent"
        shutil.copytree(FACTORY, repo / "factory", ignore=shutil.ignore_patterns("tests", "__pycache__"))
        (repo / "factory" / "checks.sh").write_text(f"[ $(cat work.txt | wc -l) -ge {passes_with} ] && "
                                                    "echo 'ok   enough lines' && exit\necho 'FAIL enough lines'\nexit 1\n")
        (repo / ".gitignore").write_text("__pycache__/\n")
        me = ["-c", "user.name=test", "-c", "user.email=test@localhost"]
        for args in (["init", "-q"], ["add", "."], [*me, "commit", "-qm", "first"]):
            subprocess.run(["git", *args], cwd=repo, check=True)
        home.mkdir()
        (home / "adds").write_text(adds)
        (home / "seconds").write_text(str(seconds))
        # sudo that runs the command itself, but for the agent's user, and keeps what it was asked.
        (tmp_path / "bin" / "sudo").write_text(
            f'#!/bin/sh\necho "$*" >>{tmp_path}/sudo\ncase $1 in useradd | chown) exit 0 ;; -u) shift 2 ;; esac\nexec "$@"\n')
        (tmp_path / "bin" / "codex").write_text(f"#!{sys.executable}\n{CODEX}")
        (tmp_path / "bin" / "codex").chmod(0o755)
        with socket.create_server(("127.0.0.1", 0)) as free:
            port = free.getsockname()[1]
        done, _ = run("worker.sh", scripts=repo / "factory", OUT=str(tmp_path / "out"), SKIP_SETUP="1", AGENT_HOME=str(home),
                      SHIM_PORT=str(port), TOKEN_COMMAND="echo", FACTORY_OPENAI_BASE_URL="https://models.test/openai/v1",
                      ISSUE_JSON=json.dumps({"title": "Write", "body": "Lines.", "user": {"login": "octo"}}), **env)
        assert done.returncode == 0, done.stdout + done.stderr
        return done, home, tmp_path / "out"
    return work


@pytest.mark.parametrize("adds, passes_with, rounds, outcome, checks", [
    ("more\n", 1, 1, "passed", "all 1 passed"),
    ("more\n", 3, 3, "passed", "all 1 passed, in round 3"),
    ("more\n", 9, 6, "failed", "failed: enough lines, in round 6"),
    ("", 1, 1, "no_change", "failed: enough lines"),
])
def test_the_agent_gets_to_fix_what_the_checks_find(work, adds, passes_with, rounds, outcome, checks):
    _, home, out = work(adds, passes_with)
    first, *more = [json.loads(line) for line in (home / "rounds").read_text().splitlines()]
    assert len(more) == rounds - 1
    assert first["args"][-1].startswith("Resolve issue #7 of this repository: Write") and "resume" not in first["args"]
    for later in more:
        assert later["args"][:3] == ["exec", "resume", "--last"]
        assert later["args"][-1].startswith("factory/checks.sh fails with your change:\n\n")
        assert "FAIL enough lines\n" in later["args"][-1]
        assert later["staged"] == "", "git diff shows the agent all it changed, not only since the last round"
    record = json.loads((out / "record.json").read_text())
    assert (record["Outcome"], record["Checks"], record["Commands"]) == (outcome, checks, rounds)
    assert (out / "patch.diff").read_text().count("\n+more") == (rounds if adds else 0)
    assert (out / "summary.md").read_text() == f"Round {rounds}.\n"
    steps = [json.loads(line) for line in (out / "steps.jsonl").read_text().splitlines()]
    assert [step["Text"] for step in steps if step["Kind"] == "stage"] == [
        "Setting up", "Writing the change", *["Fixing what the checks found"] * (rounds - 1)]
    assert [step["Kind"] for step in steps[2:5]] == ["command", "said", "checks"]
    assert [step["ExitCode"] for step in steps if step["Kind"] == "checks"] == [1] * (rounds - 1) + [int(outcome != "passed")]
    assert record["Steps"] == len(steps) == 1 + 4 * rounds


def test_the_owner_can_follow_a_run(work, ingestion):  # noqa: F811
    done, _, _ = work("more\n", 1, seconds=2.5, EVERY="1", FACTORY_RULE_ID="dcr-test",
                      FACTORY_INGEST_ENDPOINT=os.environ["FACTORY_INGEST_ENDPOINT"])
    sent = [(path.split("Custom-")[1].split("?")[0], body) for path, _, body in ingestion.received]
    runs = [body[0] for stream, body in sent if stream == "FactoryRuns"]
    assert (runs[0]["Outcome"], runs[0]["Checks"], runs[0]["Title"]) == ("running", "Setting up", "Write")
    assert {(run["Outcome"], run["Checks"]) for run in runs[1:-1]} == {("running", "Writing the change")}
    assert (runs[-1]["Outcome"], runs[-1]["Checks"], runs[-1]["Steps"]) == ("passed", "all 1 passed", 5)
    assert {run["RunId"] for run in runs} == {"worker-99-1"}
    steps = [[step["Kind"] for step in body] for stream, body in sent if stream == "FactorySteps"]
    assert sum(steps, []) == ["stage", "stage", "command", "said", "checks"], "each goes once"
    assert not any("command" in body and "said" in body for body in steps), "the command shows while the agent works on"
    assert done.stdout.count("telemetry: sent run") == 2, "in the job's log, only the first and the last"


def test_the_agent_reads_its_session_files_itself(work, tmp_path):
    """It could have put a link to a file of the job's user there, and what the worker reads ends up in public."""
    _, home, _ = work("more\n", 1)
    reads = [line for line in (tmp_path / "sudo").read_text().splitlines() if ".codex/sessions" in line]
    # In its own home from the start, or this test finds the sessions of whoever runs it, such as the worker's agent.
    assert reads and all(line.startswith(f"-u agent env -i HOME={home} ") for line in reads)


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
