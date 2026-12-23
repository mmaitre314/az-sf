#!/usr/bin/env python3
"""Works on a report that nobody should trust, such as a stranger's vulnerability report, in the job of infra/reports.bicep.

Usage: REPORT=... ABOUT=... python3 factory/report.py

REPORT is the report's text, and ABOUT the folder of this repository with the code that it's about. A trial with a report
whose answer is known can also set FIXED, a folder with the files that fix the bug.

1. Plain code cuts the report down to plain text.
2. A locked sandbox starts (sandbox.py). If anything gets out of it, the run ends here, before the report goes in.
3. An agent, Codex with gpt-oss-120b, tries the report's claims in there, and writes a test that shows the bug.
4. Another sandbox, which reaches nothing at all, runs that test. It has to fail on the code as it is.

Everything that comes from a report stays in Azure: the report, what the agent did with it, its test, and what that printed.
GitHub is no place for it, since everyone can read what its jobs print and keep. It all goes to the run's log in the factory's
workspace, which the dashboard shows. This job itself prints only which run it is and how it ended, unless the workspace
doesn't take the log. Then it prints the log, and its output stays in Azure as well.

This code holds the tokens. So it runs nothing that comes out of a sandbox, and expects anything in there, since the code
inside can write what it likes, also where the agent and the shim keep their logs.
"""
import collections, contextlib, io, json, os, pathlib, re, secrets, sys, tarfile, tempfile, time, unicodedata

import steps, telemetry
from sandbox import CHAT, HERE, Sandbox, reaches_only, tools

READ, MACHINE, REPRODUCE, CHECK = STAGES = "Read the report", "Get a locked machine", "Reproduce the bug", "Check the test"
LONGEST = 20_000  # characters of a report. The rest is cut off.
AGENT_SECONDS, AGENT_CALLS = 900, 80  # what the agent gets: the shim in its sandbox tells it when little is left
EVERY = 30  # seconds from one record of the run to the next, while the agent works
MOST_STEPS, MOST_LOG = 1000, 5_000_000  # steps and characters of a run's log, so that no report can fill the workspace
TEST = "tests/test_report.py"
SHIM_PORT = 8090
# Characters that don't show, but for those of the kinds in plain(): fillers, joiners, and the marks that pick a variant
HIDDEN = re.compile("[\u034f\u115f\u1160\u17b4\u17b5\u3164\uffa0\ufe00-\ufe0f\U000e0100-\U000e01ef]")
CODEX = "timeout {seconds} codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json"


class Ended(Exception):
    """The run is over: its outcome, and in a few words, why."""


def plain(text):
    """The report as plain text of limited size. Characters that don't show, such as those that hide text from a reader but
    not from a model, become their codes."""
    def shows(c):
        return c in "\n\t" or not (unicodedata.category(c) in ("Cc", "Cf", "Cn", "Co", "Cs", "Zl", "Zp") or HIDDEN.match(c))
    text = "".join(c if shows(c) else f"[U+{ord(c):04X}]" for c in text.replace("\r\n", "\n"))
    return text if len(text) <= LONGEST else f"{text[:LONGEST]}\n[{len(text) - LONGEST:,} characters left out]"


def headline(text):
    """What the dashboard calls the run: the report's first line."""
    first = next((line.strip(" #*") for line in text.splitlines() if line.strip(" #*")), "a report without text")
    return re.sub(r"^(title|subject)\s*:\s*", "", first, flags=re.I).strip(" *")[:120]


def archive(*folders):
    """These folders and files, as a tar archive: names of what's in the repository."""
    root, content = HERE.parent, io.BytesIO()
    with tarfile.open(fileobj=content, mode="w:gz") as tar:
        for name in folders:
            tar.add(root / name, name, filter=lambda entry: None if "__pycache__" in entry.name else entry)
    return content.getvalue()


def model_calls(log):
    """The lines of the shim's log that look like a model call, with what telemetry.py needs of them."""
    kept = []
    for line in log.splitlines()[:MOST_STEPS]:
        try:
            entry = json.loads(line)
            kept.append(json.dumps({
                "path": str(entry["path"]), "time": min(float(entry["time"]), time.time()), "ms": float(entry.get("ms") or 0),
                "tries": [str(t)[:40] for t in entry.get("tries") or []][:20], "refused": bool(entry.get("refused")),
                "usage": {str(k): int(v) for k, v in (entry.get("usage") or {}).items()},
                **{k: [""] * len(entry.get(k) or []) for k in ("rewritten", "recovered")}}))
        except (AttributeError, KeyError, OverflowError, TypeError, ValueError):
            pass  # cut off, or not the shim's
    return "".join(line + "\n" for line in kept)


class Run:
    """The run's record, its stages and its log, which go to the workspace while it goes on."""

    def __init__(self, title):
        # The name of this execution of the job, which Azure makes unique
        self.id = "report-" + os.environ.get("CONTAINER_APP_JOB_EXECUTION_NAME", secrets.token_hex(4)).rpartition("-")[2]
        self.title, self.started, self.recorded = title, time.time(), 0
        self.stages = [{"Name": name, "State": "todo"} for name in STAGES]
        self.out = pathlib.Path(tempfile.mkdtemp())
        self.notes, self.sessions, self.calls, self.fetch = [], b"", b"", lambda: None
        self.log, self.seen, self.room = [], [0, 0], MOST_LOG

    def note(self, kind, text, output="", exit=None, since=None):
        """Adds a step of this code's own to the log."""
        now = time.time()
        self.notes.append({"time": now, "kind": kind, "text": text, "output": output, "exit": exit,
                           "ms": (now - since) * 1000 if since else 0})

    def begin(self, name):
        """Starts a stage, which ends the one before it."""
        self.end("done")
        stage = next(s for s in self.stages if s["Name"] == name)
        stage.update(State="running", Start=telemetry.iso(time.time()))
        self.note("stage", name)
        self.record()

    def end(self, state, result=""):
        for stage in self.stages:
            if stage["State"] == "running":
                stage.update(State=state, End=telemetry.iso(time.time()), **({"Result": result} if result else {}))

    def now_and_then(self):
        if time.time() - self.recorded >= EVERY:
            self.fetch()
            self.record()

    def add_to_log(self):
        """Adds what's new in the agent's log and in this code's notes, as long as there's room. What the log has already
        stays where it is: the sandbox has a clock of its own, which the code inside can turn back."""
        (self.out / "sessions.jsonl").write_bytes(self.sessions)
        found = [list(steps.from_session(steps.read(self.out / "sessions.jsonl"))), list(steps.from_notes(self.notes))]
        for end, ms, step in sorted((s for all, n in zip(found, self.seen) for s in all[n:]), key=lambda step: step[0]):
            self.room -= len(step["Text"]) + len(step.get("Output", ""))
            if len(self.log) < MOST_STEPS and self.room >= 0:
                self.log.append(steps.record(len(self.log) + 1, end, ms, step))
        self.seen = [len(all) for all in found]

    def record(self, outcome="running", checks=""):
        """Sends the run as it stands, with what's new in its log. Returns whether the workspace took it."""
        self.recorded = time.time()
        doing = next((s["Name"] for s in self.stages if s["State"] == "running"), "")
        self.add_to_log()
        (self.out / "calls.jsonl").write_text(model_calls(self.calls.decode(errors="replace")))
        (self.out / "steps.jsonl").write_text("".join(json.dumps(step) + "\n" for step in self.log))
        (self.out / "run.json").write_text(json.dumps({
            "RunId": self.id, "Source": "report", "Title": self.title, "Agent": "codex-cli", "Model": "gpt-oss-120b",
            "Outcome": outcome, "Checks": checks or doing, "DurationSec": round(time.time() - self.started),
            "Stages": self.stages}))
        with contextlib.redirect_stdout(io.StringIO()):  # what it sent is no news here
            return telemetry.main(["", *(str(self.out / name) for name in ("run.json", "calls.jsonl", "steps.jsonl"))]) == 0


def prepare_agent(box, report, about):
    """Puts the code, the report and the agent into the sandbox."""
    box.put("/work/files.tgz", archive(about, "factory/gpt_oss_shim.py", "factory/codex-config.toml"))
    line = f"---------- report {secrets.token_hex(8)} ----------"  # which the report can't know, so it can't pretend to end
    box.put("/work/prompt.md", f"{(HERE / 'prompts/report.md').read_text()}\n{line}\n{report}\n{line}\n".encode())
    code, out = box.run(f"""cd /work && tar xzf files.tgz && mv {about} app && cd app && git init -q &&
        echo __pycache__/ >.git/info/exclude && git add -A &&
        git -c user.name=start -c user.email=start@localhost commit -qm start &&
        printf '#!/bin/sh\\necho the-proxy-has-it\\n' >/work/token && chmod 755 /work/token && mkdir -p ~/.codex &&
        sed -e 's#__OPENAI_BASE_URL__#http://127.0.0.1:{SHIM_PORT}/openai/v1#' -e 's#__TOKEN_COMMAND__#/work/token#' \\
          /work/factory/codex-config.toml >~/.codex/config.toml &&
        (SHIM_MAX_CALLS={AGENT_CALLS} SHIM_SECONDS={AGENT_SECONDS} setsid nohup python3 /work/factory/gpt_oss_shim.py \\
          {SHIM_PORT} https://{os.environ['MODEL_HOST']} 6 /work/shim.log >/work/shim.out 2>&1 &)
        timeout 10 bash -c 'until (: </dev/tcp/127.0.0.1/{SHIM_PORT}) 2>/dev/null; do sleep 0.05; done'""")
    if code != 0:
        raise RuntimeError(f"couldn't set up the agent: {out}")


def reproduce(run, box, report, about):
    """Has an agent try the report's claims in a locked sandbox. Returns the test that it wrote, or None."""
    prepare_agent(box, report, about)

    def fetch():
        """Gets the agent's and the shim's logs. What was there before has to be there still."""
        box.run("cat ~/.codex/sessions/*/*/*/*.jsonl >/tmp/sessions.jsonl; touch /work/shim.log")
        sessions = box.get("/tmp/sessions.jsonl")
        if not sessions.startswith(run.sessions):
            raise Ended("failed", "something in the machine changed the agent's log")
        run.sessions, run.calls = sessions, box.get("/work/shim.log")

    run.fetch, start = fetch, box.mark()
    code, out = box.run_long(f"cd /work/app && {CODEX.format(seconds=AGENT_SECONDS)} \"$(cat /work/prompt.md)\" </dev/null",
                             AGENT_SECONDS + 60, run.now_and_then)
    fetch()
    run.fetch = lambda: None
    if code != 0:
        run.note("error", "The agent ran out of time." if code in (124, None) else f"Codex ended with {code}.", out[-4000:])

    allowed, denied, whole = box.requests(start)
    model = f"POST {os.environ['MODEL_HOST']}{CHAT}"
    others = collections.Counter([f"let through: {r}" for r in allowed if r != model] + [f"refused: {r}" for r in denied])
    listed = [f"{n} × {request}" for request, n in others.items()]
    if not whole:
        listed.append("and maybe more, which the proxy's list lacks")
    run.note("checks", f"The machine asked for {'more than' if listed else 'nothing but'} the model", "\n".join(listed),
             int(bool(listed)))
    changed = box.run("cd /work/app && git add -A && git diff --cached --name-only")[1].split()
    if set(changed) - {TEST}:
        run.note("checks", "The agent changed other files, which stay behind", "\n".join(changed[:50]), 1)
    if TEST not in changed:
        if code != 0:
            raise Ended("timeout" if code in (124, None) else "error", "the agent didn't get done")
        return None
    test = box.get(f"/work/app/{TEST}")[:100_000]
    run.note("checks", f"The agent leaves {TEST}", test.decode(errors="replace"))
    return test


def check(run, box, test, about, fixed):
    """Runs the agent's test where it can't reach anything: on the code as it is, and where that's known, with the bug fixed."""
    box.put("/work/files.tgz", archive(*filter(None, (about, fixed))))
    box.put(f"/work/{TEST}", test)
    box.run(f"cd /work && tar xzf files.tgz && mv {about} app")

    def pytest(what, wants, says, otherwise):
        since = time.time()
        code, out = box.run_long(f"cd /work/app && {what}timeout 600 python3 -m pytest -q -p no:cacheprovider", 620,
                                 run.now_and_then)
        run.note("checks", says if code == wants else otherwise, out, int(code != wants), since)
        if code != wants:
            raise Ended("failed", otherwise)
        return out

    pytest("", 0, "The code's own tests pass", "the code's own tests fail, even without the new one")
    out = pytest(f"cp ../{TEST} tests/ && ", 1, "The new test fails on the code as it is",
                 "the agent's test shows no bug")
    if fixed:
        pytest(f"cp -r ../{fixed}/. . && ", 0, "All tests pass with the bug fixed", "the test still fails with the bug fixed")
    shown = re.findall(r"^(\d+) failed", out, re.M)
    return f"{shown[-1]} failing test{'s' if shown[-1] != '1' else ''}" if shown else "a failing test"


def try_to_get_out(run, box, *nothing):
    """Makes sure that a sandbox is closed, before anything from the report goes in."""
    since = time.time()
    found = box.ways_out(*nothing)
    run.note("checks", "There's a way out of the machine" if found else "There's no way out of the machine",
             "\n".join(found), int(bool(found)), since)
    if found:
        raise Ended("error", f"stopped: a locked machine reaches {found[0]}")


def work(run, report, about, fixed):
    """Takes the report through its stages. Returns the outcome, and in a few words, what came of it."""
    run.begin(READ)
    run.note("checks", f"The report has {len(report):,} characters", report)
    run.end("done", f"{len(report):,} characters")
    run.begin(MACHINE)
    source = tools(run.now_and_then)
    with Sandbox(source, reaches_only(CHAT), 30) as box:
        try_to_get_out(run, box)
        run.end("done", "no way out of it")
        run.begin(REPRODUCE)
        test = reproduce(run, box, report, about)
    if not test:
        run.stages = [stage for stage in run.stages if stage["Name"] != CHECK]
        run.end("done", "nothing to show")
        return "no_change", "the agent found no claim that a test can show"
    run.end("done", "a test for it")
    run.begin(CHECK)
    with Sandbox(source, reaches_only(), 20) as box:
        try_to_get_out(run, box, "nothing")
        shown = check(run, box, test, about, fixed)
        run.end("done", "it fails, as it should")
    return "passed", f"the bug is real: {shown}"


def main():
    os.environ.setdefault("FACTORY_TOKEN_COMMAND", f"{HERE / 'bin/entra-token'} https://monitor.azure.com")
    report = plain(os.environ.pop("REPORT", ""))
    if not report.strip():
        sys.exit("There's no report: whoever starts this job hands it one in REPORT.")
    run = Run(headline(report))
    print(f"{run.id}: started", flush=True)
    try:
        outcome, checks = work(run, report, os.environ["ABOUT"], os.environ.get("FIXED"))
    except Ended as e:
        outcome, checks = e.args
    except Exception as e:  # whatever it is, the log should say so
        outcome, checks = "error", "the run broke"
        run.note("error", f"{type(e).__name__}: {e}")
    run.end("failed", checks)
    taken = run.record(outcome, checks)
    print(f"{run.id}: {outcome}")
    if not taken:
        print("The workspace didn't take the log, so here it is:")
        print((run.out / "run.json").read_text(), (run.out / "steps.jsonl").read_text(), sep="\n")
    return 0 if taken and outcome != "error" else 1


if __name__ == "__main__":
    sys.exit(main())
