"""Tests for the worker's two scripts, factory/worker.sh and factory/publish.sh, up to where they need a real machine."""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
from pathlib import Path

import pytest

from test_shim import free_port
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


# Stands in for Codex. $HOME/adds says what it adds to work.txt in each round, if anything, besides a new file of that name.
# $HOME/rounds gets its arguments, what it finds staged and in the last commit, and the shim's answer to a model call. It
# runs one command, for as many seconds as $HOME/seconds says. $HOME/fixes has a list of [what it adds, what it says at the
# end, seconds if any] for the agents that settle a problem with the change, one after the other. One that adds "given up"
# commits it, and then fails, "too long" runs out of time, and "undo" takes back the change. One that adds "bend" also
# rewrites an older test in two places.
CODEX = '''
import datetime, json, os, re, subprocess, sys, time, urllib.error, urllib.request
if "--version" in sys.argv:
    sys.exit(print("codex-cli 0"))
home = os.environ["HOME"]
git = lambda *args: subprocess.run(["git", *args], capture_output=True, text=True).stdout
if "# The problem\\n" in sys.argv[-1]:
    (adds, says, *seconds), *fixes = json.load(open(home + "/fixes"))
    for name, text in (("fixes", json.dumps(fixes)), ("adds", adds), ("says", says), ("seconds", str(sum(seconds)))):
        open(home + "/" + name, "w").write(text)
shim = re.search('base_url = "(.+)"', open(home + "/.codex/config.toml").read())[1]
try:
    said = [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Hi"}]}]
    asked = {"model": "gpt-oss-120b", "input": said, "tools": [{"name": "exec_command"}]}
    answer = urllib.request.urlopen(shim + "/responses", json.dumps(asked).encode()).status
except urllib.error.HTTPError as e:
    answer = e.read().decode()
with open(home + "/rounds", "a") as rounds:
    rounds.write(json.dumps({"args": sys.argv[1:], "staged": git("diff", "--cached", "--name-only"), "answer": answer,
                             "last": git("show", "--format=%s"), "before": git("show", "HEAD~:old.txt")}) + "\\n")
if adds := open(home + "/adds").read():
    open("work.txt", "a").write(adds)
    open("old.txt", "a").write("new\\n")
    open(adds[:9].strip() + ".txt", "w").write("new")
if adds == "bend\\n":
    test = open("test/old.txt").read()
    open("test/old.txt", "w").write(test.replace("line 2\\n", "line two\\n").replace("line 18\\n", "line eighteen\\n"))
os.makedirs("node_modules/a-package", exist_ok=True)
if adds == "undo\\n":
    git("reset", "--hard", "HEAD~")
    git("clean", "-fdq")
said = f"Round {len(open(home + '/rounds').readlines())}."
if os.path.exists(home + "/says"):
    said = open(home + "/says").read()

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
if said:
    item(id="2", type="AgentMessage", content=[{"type": "Text", "text": said}])
    print(json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": said}}))
if adds == "given up\\n":
    git("-c", "user.name=codex", "-c", "user.email=codex@localhost", "commit", "-qam", "Give up")
    sys.exit(1)
if adds == "too long\\n":
    sys.exit(124)
'''


@pytest.fixture
def work(run, tmp_path):
    """Runs the worker with a stand-in for Codex, on a repository whose checks want enough lines in a file, none of them bad,
    and nothing that an agent installed. There's no such file on main, unless `on_main` says what's in it: too little. If a
    test `stalls`, they fail the first time. They also fail if an agent that bends an older test leaves its line 18."""
    def work(adds, passes_with, seconds=0, fixes=(), on_main=None, stalls=False, **env):
        repo, home = tmp_path / "repo", tmp_path / "agent"
        shutil.copytree(FACTORY, repo / "factory", ignore=shutil.ignore_patterns("tests", "__pycache__"))
        (repo / "factory" / "checks.sh").write_text(
            "enough() { [ ! -e work.txt ] || { [ $(cat work.txt | wc -l) -ge " + str(passes_with) + " ] && ! grep -q bad work.txt &&\n"
            "  { ! grep -q bend work.txt || ! grep -qx 'line 18' test/old.txt; }; }; }\n"
            "! rm ~/stalls 2>/dev/null && enough && ! ls node_modules && [ $NO_SKIP = 1 ] && echo 'ok   enough lines' && exit\n"
            "echo 'FAIL enough lines'\ncat work.txt\nexit 1\n")
        if on_main:
            (repo / "work.txt").write_text(on_main)
        (repo / ".gitignore").write_text("node_modules/\n__pycache__/\n")
        (repo / "AGENTS.md").write_text("Be brief.\n")
        (repo / "test").mkdir()
        for old in ("old.txt", "test/old.txt"):
            (repo / old).write_text("".join(f"line {n}\n" for n in range(1, 20)))
        me = ["-c", "user.name=test", "-c", "user.email=test@localhost"]
        for args in (["init", "-q"], ["add", "."], [*me, "commit", "-qm", "first"]):
            subprocess.run(["git", *args], cwd=repo, check=True)
        home.mkdir()
        if stalls:
            (home / "stalls").touch()
        (home / "adds").write_text(adds)
        (home / "fixes").write_text(json.dumps(fixes))
        (home / "seconds").write_text(str(seconds))
        # sudo that runs the command itself, but for those about the agent's user, and keeps what it was asked.
        (tmp_path / "bin" / "sudo").write_text(
            f'#!/bin/sh\necho "$*" >>{tmp_path}/sudo\ncase $1 in useradd | chown | pkill) exit 0 ;; -u) shift 2 ;; esac\nexec "$@"\n')
        (tmp_path / "bin" / "codex").write_text(f"#!{sys.executable}\n{CODEX}")
        (tmp_path / "bin" / "codex").chmod(0o755)
        within = "30" if "FACTORY_OPENAI_BASE_URL" in env else "1"  # seconds to try for, if there are no models to answer
        done, _ = run("worker.sh", scripts=repo / "factory", AGENT_HOME=str(home), **{
            "OUT": str(tmp_path / "out"), "SKIP_SETUP": "1", "SHIM_PORT": str(free_port()), "TOKEN_COMMAND": "echo", "REVIEW_WITHIN": within,
            "SHIM_BUSY_WAIT": "0", "FACTORY_OPENAI_BASE_URL": "https://models.test/openai/v1",
            "ISSUE_JSON": json.dumps({"title": "Write", "body": "Lines.", "user": {"login": "octo"}}), **env})
        assert done.returncode == bool(on_main), done.stdout + done.stderr
        return done, home, tmp_path / "out"
    return work


def rounds_of(home):
    return [json.loads(line) for line in (home / "rounds").read_text().splitlines()]


def stages_of(out):
    steps = [json.loads(line) for line in (out / "steps.jsonl").read_text().splitlines()]
    return [step["Text"] for step in steps if step["Kind"] == "stage"]


def progress(out):
    """The state of the worker's own stages in the run's last record, and what came of each. The rest is the same for all runs."""
    stages = json.loads((out / "record.json").read_text())["Stages"]
    assert [stage["Name"] for stage in stages] == ["Set up", "Write the change", "Review it", "Settle the findings",
                                                   "Open a pull request", "Merge it"]
    assert [{**stage, "Name": ""} for stage in stages[4:]] == [
        {"Name": "", "State": "todo", "Branch": "factory/issue-7-99", "Until": until} for until in ("opened", "merged")]
    times = [stage[at] for stage in stages for at in ("Start", "End") if at in stage]
    assert times == sorted(times) and all(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", time) for time in times)
    assert all((("Start" in stage), ("End" in stage)) == ((stage["State"] != "todo",) * 2) for stage in stages)
    return [(stage["State"], stage.get("Result")) for stage in stages[:4]]


@pytest.mark.parametrize("adds, passes_with, rounds, outcome, checks", [
    ("more\n", 1, 1, "passed", "all 1 passed"),
    ("more\n", 3, 3, "passed", "all 1 passed, in round 3"),
    ("", 1, 1, "no_change", "all 1 passed"),
])
def test_the_agent_gets_to_fix_what_the_checks_find(work, adds, passes_with, rounds, outcome, checks):
    _, home, out = work(adds, passes_with)
    first, *more = rounds_of(home)
    assert len(more) == rounds - 1
    assert first["args"][-1].startswith("Resolve issue #7 of this repository: Write") and "resume" not in first["args"]
    for later in more:
        assert later["args"][:3] == ["exec", "resume", "--last"]
        assert later["args"][-1].startswith("factory/checks.sh fails with your change:\n\n")
        assert "FAIL enough lines\n" in later["args"][-1]
        assert later["staged"] == "", "git diff shows the agent all it changed, not only since the last round"
    record = json.loads((out / "record.json").read_text())
    # The models can't be reached, and that's no reason to lose the change.
    assert (record["Outcome"], record["Commands"]) == (outcome, rounds)
    assert record["Checks"] == checks + ("; 0 reviews, 0 findings" if adds else "")
    assert (out / "patch.diff").read_text().count("\n+more") == (rounds if adds else 0)
    assert (out / "summary.md").read_text() == f"Round {rounds}.\n"
    steps = [json.loads(line) for line in (out / "steps.jsonl").read_text().splitlines()]
    assert stages_of(out) == ["Setting up", "Checking main as it is", "Writing the change",
                              *["Fixing what the checks found"] * (rounds - 1),
                              *["Reviewing the change", "Looking at the older tests once more"] * bool(adds)]
    assert [step["Kind"] for step in steps[4:7]] == ["command", "said", "checks"][:3 if adds else 2]
    ended = [step["ExitCode"] for step in steps if step["Kind"] == "checks"]
    assert ended == ([0] + [1] * (rounds - 1) + [0] if adds else [0]), "not again if the agent changed nothing"
    assert record["Steps"] == len(steps) == (3 + 4 * rounds + 7 if adds else 6)
    assert progress(out) == [("done", "main's checks pass"), *(
        [("done", checks), ("failed", "0 reviews, 0 findings"), ("done", "nothing to settle")] if adds else
        [("failed", "the agent changed nothing"), ("todo", None), ("todo", None)])]


def test_the_worker_doesnt_start_if_the_checks_fail_on_main(work):
    """An agent once "repaired" a part of the factory for that, which had nothing to do with its issue."""
    _, home, out = work("more\n", 2, on_main="half\n")
    assert not (home / "rounds").exists() and not (out / "patch.diff").exists()
    record = json.loads((out / "record.json").read_text())
    assert (record["Outcome"], record["Checks"], record["Tries"]) == ("error", "didn't start: main's own checks failed: enough lines", 0)
    assert stages_of(out) == ["Setting up", "Checking main as it is"]
    assert progress(out) == [("failed", record["Checks"]), *[("todo", None)] * 3]


def test_a_test_that_stalls_once_doesnt_stop_a_run(work):
    _, home, out = work("more\n", 1, stalls=True)
    assert len(rounds_of(home)) == 1
    steps = [json.loads(line) for line in (out / "steps.jsonl").read_text().splitlines()]
    assert [step["ExitCode"] for step in steps if step["Kind"] == "checks"] == [1, 0, 0]
    assert json.loads((out / "record.json").read_text())["Outcome"] == "passed"


def test_the_owner_can_follow_a_run(work, ingestion):  # noqa: F811
    done, _, _ = work("more\n", 1, seconds=2.5, EVERY="1", FACTORY_RULE_ID="dcr-test",
                      FACTORY_INGEST_ENDPOINT=os.environ["FACTORY_INGEST_ENDPOINT"])
    sent = [(path.split("Custom-")[1].split("?")[0], body) for path, _, body in ingestion.received]
    runs = [body[0] for stream, body in sent if stream == "FactoryRuns"]
    assert (runs[0]["Outcome"], runs[0]["Checks"], runs[0]["Title"]) == ("running", "Setting up", "Write")
    assert {(run["Outcome"], run["Checks"]) for run in runs[1:-1]} >= {("running", "Writing the change")}
    assert (runs[-1]["Outcome"], runs[-1]["Checks"], runs[-1]["Steps"]) == ("passed", "all 1 passed; 0 reviews, 0 findings", 14)
    assert {run["RunId"] for run in runs} == {"worker-99-1"}
    states = [[stage["State"] for stage in run["Stages"]] for run in runs]
    assert states[0] == ["running", *["todo"] * 5] and ["done", "running", *["todo"] * 4] in states
    assert not any("End" in stage for run in runs for stage in run["Stages"] if stage["State"] == "running")
    steps = [[step["Kind"] for step in body] for stream, body in sent if stream == "FactorySteps"]
    assert sum(steps, []) == ["stage", "stage", "checks", "stage", "command", "said", "checks", "stage", *["review"] * 4, "stage",
                              "review"], "each goes once"
    assert not any("command" in body and "said" in body for body in steps), "the command shows while the agent works on"
    assert done.stdout.count("telemetry: sent run") == 2, "in the job's log, only the first and the last"


def test_the_agent_reads_its_session_files_itself(work, tmp_path):
    """It could have put a link to a file of the job's user there, and what the worker reads ends up in public."""
    _, home, _ = work("more\n", 1)
    reads = [line for line in (tmp_path / "sudo").read_text().splitlines() if ".codex/sessions" in line]
    # In its own home from the start, or this test finds the sessions of whoever runs it, such as the worker's agent.
    assert reads and all(line.startswith(f"-u agent env -i HOME={home} ") for line in reads)


@pytest.mark.parametrize("env, says", [({}, "skip dashboard test: needs"), ({"NO_SKIP": "1"}, "FAIL dashboard test")])
def test_a_browser_test_without_its_browser_is_only_skipped_where_that_may_be(tmp_path, env, says):
    """An agent once installed another version of Playwright in the repository, and the checks passed without the test."""
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    (tmp_path / "node_modules" / "playwright").mkdir(parents=True)
    (tmp_path / "node_modules" / "playwright" / "index.js").write_text("exports.chromium = {executablePath: () => '/nowhere'}")
    done = subprocess.run(["bash", str(FACTORY / "checks.sh")], cwd=tmp_path, env={"PATH": os.environ["PATH"], **env},
                          capture_output=True, text=True)
    assert f"\n{says}" in done.stdout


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


@pytest.mark.parametrize("refused, came_of_it, label", [
    (False, ["Fixed", "No problem"], "factory:pr-open"), (False, ["Fixed", "Open"], "factory:needs-work"), (True, [], "factory:needs-work")])
def test_publishes_the_change_even_if_github_refuses_the_pull_request(run, checkout, refused, came_of_it, label):
    clone, results, origin = checkout
    (results / "settled.jsonl").write_text("".join('{"stage":"Finding","what":"%s"}\n' % what for what in came_of_it))
    done, calls = run("publish.sh", cwd=clone, IN=str(results), **({"REFUSE_PULL": "1"} if refused else {}))
    assert done.returncode == 0, done.stderr
    branch = "factory/issue-7-99"
    assert origin("show", f"{branch}:file.txt") == "after\n" and origin("show", "main:file.txt") == "before\n"
    pull = next(call for call in calls if "repos/octo/factory/pulls" in call)
    body = next(argument for argument in pull if argument.startswith("body="))
    assert body.startswith("body=Closes #7.\n\nChanged the file.\n\n---\n\n| | |\n|---|---|\n| Outcome | passed |\n| Checks | all 3 passed |")
    comment = next(call for call in calls if "repos/octo/factory/issues/7/comments" in call)[-1]
    labels = next(call for call in calls if "repos/octo/factory/issues/7/labels" in call)[-1]
    if refused:
        assert f"https://github.com/octo/factory/compare/main...{branch}?expand=1" in comment
        assert "Forbidden" not in comment
    else:
        assert "Opened https://github.test/octo/factory/pull/8 as a draft." in comment
    assert labels == f"labels[]={label}"


def test_what_a_model_writes_doesnt_notify_anyone_or_close_other_issues(run, checkout):
    clone, results, _ = checkout
    (results / "summary.md").write_text("Fixed #3 for @media, and `@media #4`.\n\n```css\n@media #5\n```\n\n## Reviews\n1. fixes #6")
    done, calls = run("publish.sh", cwd=clone, IN=str(results))
    assert done.returncode == 0, done.stderr
    body = next(argument for call in calls if "repos/octo/factory/pulls" in call for argument in call if argument.startswith("body="))
    assert body.startswith("body=Closes #7.\n\nFixed #<!-- -->3 for @<!-- -->media, and `@media #4`.\n\n```css\n@media #5\n```\n\n"
                           "## Reviews\n1. fixes #<!-- -->6\n\n---\n")
